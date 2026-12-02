import { test, beforeEach, afterEach } from 'node:test'
import * as assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findConflicts, resolveBlock, sideLines } from '../src/conflict-markers'
import {
  abortOperation,
  continueOperation,
  getOperation,
  getWorkingChanges,
  markResolved,
  stageResolvedConflicts,
} from '../src/git'
import { ConflictSide, OperationState } from '../src/protocol'

let base: string
let repo: string
const inDir = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' })
const r = (...args: string[]) => inDir(repo, ...args)
/** Runs a command that is expected to stop on a conflict (exit code 1). */
const conflicting = (cwd: string, ...args: string[]) => assert.throws(() => inDir(cwd, ...args))
const write = (name: string, text: string) => writeFileSync(join(repo, name), text)
const sha = (rev: string) => r('rev-parse', rev).trim()
/** Line 2 of a conflicted file as stored in index stage 2 (ours) or 3 (theirs). */
const stageLine = (stage: 2 | 3, file = 'f.txt') => r('show', `:${stage}:${file}`).split('\n')[1]

function configure(dir: string) {
  inDir(dir, 'config', 'user.name', 'Test User')
  inDir(dir, 'config', 'user.email', 'test@example.com')
  inDir(dir, 'config', 'commit.gpgsign', 'false')
}

function commit(message: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    write(name, text)
  }
  r('add', '-A')
  r('commit', '-q', '-m', message)
}

async function operation(): Promise<OperationState> {
  const op = await getOperation(repo)
  assert.ok(op, 'an operation is in progress')
  return op
}

function side(s: ConflictSide | null): ConflictSide {
  assert.ok(s, 'the side is known')
  return s
}

/**
 * main:    base ── "Main change" (line 2 = MAIN)
 * feature: base ── "Feature 1" (FEAT) ── "Feature 2" (adds g.txt) ── "Feature 3" (FEAT 3)
 */
beforeEach(() => {
  base = mkdtempSync(join(process.env.TEST_TMPDIR ?? tmpdir(), 'dv-conflict-'))
  repo = join(base, 'repo')
  inDir(base, 'init', '-q', '-b', 'main', repo)
  configure(repo)
  commit('Base', { 'f.txt': 'a\nb\nc\n' })
  r('checkout', '-q', '-b', 'feature')
  commit('Feature 1', { 'f.txt': 'a\nFEAT\nc\n' })
  commit('Feature 2', { 'g.txt': 'g\n' })
  commit('Feature 3', { 'f.txt': 'a\nFEAT 3\nc\n' })
  r('checkout', '-q', 'main')
  commit('Main change', { 'f.txt': 'a\nMAIN\nc\n' })
  r('checkout', '-q', 'feature')
})

afterEach(() => rmSync(base, { recursive: true, force: true }))

test('no operation in progress', async () => {
  assert.equal(await getOperation(repo), null)
})

test('merge: your branch is HEAD (Current), the merged branch is Incoming', async () => {
  conflicting(repo, 'merge', 'main')
  const op = await operation()
  assert.equal(op.kind, 'merge')
  assert.equal(op.progress, undefined)

  const yours = side(op.yours)
  assert.equal(yours.ref, 'feature')
  assert.equal(yours.sha, sha('feature'))
  assert.equal(yours.summary, 'Feature 3')
  assert.equal(yours.stage, 2)
  assert.equal(stageLine(yours.stage), 'FEAT 3')

  const incoming = side(op.incoming)
  assert.equal(incoming.ref, 'main')
  assert.equal(incoming.sha, sha('main'))
  assert.equal(incoming.shortSha, r('rev-parse', '--short', 'main').trim())
  assert.equal(incoming.summary, 'Main change')
  assert.equal(incoming.stage, 3)
  assert.equal(stageLine(incoming.stage), 'MAIN')
})

test('rebase: the sides swap, your commit is Incoming and the branch rebased onto is Current', async () => {
  const feature1 = sha('feature~2')
  conflicting(repo, 'rebase', 'main')
  const op = await operation()
  assert.equal(op.kind, 'rebase')
  assert.deepEqual(op.progress, { current: 1, total: 3 })

  const yours = side(op.yours)
  assert.equal(yours.ref, 'feature')
  assert.equal(yours.sha, feature1)
  assert.equal(yours.summary, 'Feature 1')
  assert.equal(yours.stage, 3)
  assert.equal(stageLine(yours.stage), 'FEAT')

  const incoming = side(op.incoming)
  assert.equal(incoming.ref, 'main')
  assert.equal(incoming.sha, sha('main'))
  assert.equal(incoming.summary, 'Main change')
  assert.equal(incoming.stage, 2)
  assert.equal(incoming.replayed, 0)
  assert.equal(stageLine(incoming.stage), 'MAIN')
})

test('rebase: resolving and continuing moves to the next conflicting commit', async () => {
  conflicting(repo, 'rebase', 'main')

  await assert.rejects(markResolved(repo, 'f.txt'), /conflict markers/)
  assert.ok((await getWorkingChanges(repo)).some(f => f.status === 'conflicted'), 'still conflicted after the refusal')

  write('f.txt', 'a\nRESOLVED\nc\n')
  await markResolved(repo, 'f.txt')
  assert.ok(!(await getWorkingChanges(repo)).some(f => f.status === 'conflicted'))

  // Feature 2 applies cleanly; Feature 3 conflicts with the resolution.
  await assert.rejects(continueOperation(repo, 'rebase'))
  const op = await operation()
  assert.deepEqual(op.progress, { current: 3, total: 3 })
  assert.equal(side(op.yours).summary, 'Feature 3')
  assert.equal(stageLine(3), 'FEAT 3')
  const incoming = side(op.incoming)
  assert.equal(incoming.ref, 'main')
  assert.equal(incoming.replayed, 2)
  assert.equal(stageLine(2), 'RESOLVED')

  write('f.txt', 'a\nDONE\nc\n')
  await markResolved(repo, 'f.txt')
  await continueOperation(repo, 'rebase')
  assert.equal(await getOperation(repo), null)
  assert.equal(r('log', '-1', '--format=%s').trim(), 'Feature 3')
  assert.equal(readFileSync(join(repo, 'f.txt'), 'utf8'), 'a\nDONE\nc\n')
})

test('rebase with the apply backend', async () => {
  conflicting(repo, 'rebase', '--apply', 'main')
  const op = await operation()
  assert.equal(op.kind, 'rebase')
  assert.deepEqual(op.progress, { current: 1, total: 3 })
  assert.equal(side(op.yours).ref, 'feature')
  assert.equal(side(op.yours).summary, 'Feature 1')
  assert.equal(side(op.yours).stage, 3)
  assert.equal(side(op.incoming).ref, 'main')
  assert.equal(side(op.incoming).stage, 2)
})

test('abort puts the branch back', async () => {
  const before = sha('HEAD')
  conflicting(repo, 'rebase', 'main')
  await abortOperation(repo, (await operation()).kind)
  assert.equal(await getOperation(repo), null)
  assert.equal(sha('HEAD'), before)
  assert.equal(r('branch', '--show-current').trim(), 'feature')
})

test('a merge commit is created by continue, with both parents', async () => {
  conflicting(repo, 'merge', 'main')
  write('f.txt', 'a\nBOTH\nc\n')
  await markResolved(repo, 'f.txt')
  await continueOperation(repo, 'merge')
  assert.equal(await getOperation(repo), null)
  assert.equal(r('log', '-1', '--format=%P').trim().split(' ').length, 2)
})

test('cherry-pick: HEAD is yours, the picked commit is Incoming', async () => {
  r('checkout', '-q', 'main')
  conflicting(repo, 'cherry-pick', 'feature~2')
  const op = await operation()
  assert.equal(op.kind, 'cherry-pick')
  assert.equal(side(op.yours).ref, 'main')
  assert.equal(side(op.yours).stage, 2)
  assert.equal(side(op.incoming).summary, 'Feature 1')
  assert.equal(side(op.incoming).ref, 'feature~2')
  assert.equal(side(op.incoming).stage, 3)
  assert.equal(stageLine(3), 'FEAT')
})

test('revert', async () => {
  conflicting(repo, 'revert', '--no-edit', 'feature~2')
  const op = await operation()
  assert.equal(op.kind, 'revert')
  assert.equal(side(op.yours).ref, 'feature')
  assert.equal(side(op.incoming).summary, 'Feature 1')
})

test('works in a linked worktree, whose state files are not under .git/', async () => {
  const worktree = join(base, 'wt')
  r('worktree', 'add', '-q', '-b', 'other', worktree, 'feature')
  configure(worktree)
  conflicting(worktree, 'merge', 'main')
  assert.equal(await getOperation(repo), null, 'the main worktree has nothing in progress')
  const op = await getOperation(worktree)
  assert.ok(op)
  assert.equal(op.kind, 'merge')
  assert.equal(side(op.yours).ref, 'other')
  assert.equal(side(op.incoming).ref, 'main')
})

test('markResolved records a file deleted while resolving', async () => {
  conflicting(repo, 'merge', 'main')
  rmSync(join(repo, 'f.txt'))
  await markResolved(repo, 'f.txt')
  const changes = await getWorkingChanges(repo)
  assert.ok(!changes.some(f => f.status === 'conflicted'))
  assert.equal(changes.find(f => f.path === 'f.txt')?.status, 'deleted')
})

// ---------------------------------------------------------------------------
// Pulls: the other side is the remote branch, named as such.

function cloneWithDivergedMain() {
  const upstream = join(base, 'upstream')
  inDir(base, 'clone', '-q', '--branch', 'main', repo, upstream)
  configure(upstream)
  rmSync(repo, { recursive: true, force: true })
  // `repo` becomes a clone of `upstream`, with a local commit that conflicts with a remote one.
  inDir(base, 'clone', '-q', upstream, repo)
  configure(repo)
  writeFileSync(join(upstream, 'f.txt'), 'a\nREMOTE\nc\n')
  inDir(upstream, 'commit', '-q', '-am', 'Remote change')
  commit('Local change', { 'f.txt': 'a\nLOCAL\nc\n' })
}

test('pull (merge): your local branch is Current, origin/main is Incoming', async () => {
  cloneWithDivergedMain()
  conflicting(repo, 'pull', '--no-rebase')
  const op = await operation()
  assert.equal(op.kind, 'merge')
  assert.equal(side(op.yours).ref, 'main')
  assert.equal(side(op.yours).summary, 'Local change')
  assert.equal(side(op.yours).stage, 2)
  assert.equal(side(op.incoming).ref, 'origin/main')
  assert.equal(side(op.incoming).summary, 'Remote change')
  assert.equal(side(op.incoming).stage, 3)
  assert.equal(stageLine(2), 'LOCAL')
  assert.equal(stageLine(3), 'REMOTE')
})

test('pull --rebase: origin/main is Current, your local commit is Incoming', async () => {
  cloneWithDivergedMain()
  conflicting(repo, 'pull', '--rebase')
  const op = await operation()
  assert.equal(op.kind, 'rebase')
  assert.deepEqual(op.progress, { current: 1, total: 1 })
  assert.equal(side(op.yours).ref, 'main')
  assert.equal(side(op.yours).summary, 'Local change')
  assert.equal(side(op.yours).stage, 3)
  assert.equal(side(op.incoming).ref, 'origin/main')
  assert.equal(side(op.incoming).summary, 'Remote change')
  assert.equal(side(op.incoming).stage, 2)
  assert.equal(stageLine(2), 'REMOTE')
  assert.equal(stageLine(3), 'LOCAL')
})

// ---------------------------------------------------------------------------
// Conflict markers in the editor

test('the top half of a block is stage 2 and the bottom half stage 3, in a merge and in a rebase', async () => {
  for (const args of [['merge', 'main'], ['rebase', 'main']]) {
    conflicting(repo, ...args)
    const lines = readFileSync(join(repo, 'f.txt'), 'utf8').split('\n')
    const [block] = findConflicts(lines)
    assert.ok(block, `${args[0]} left a conflict block`)
    assert.deepEqual(sideLines(lines, block, 'top'), [stageLine(2)])
    assert.deepEqual(sideLines(lines, block, 'bottom'), [stageLine(3)])
    r(args[0], '--abort')
  }
})

test('finds blocks, with diff3 bases, and resolves each choice', () => {
  const lines = [
    'keep',
    '<<<<<<< HEAD',
    'mine 1',
    'mine 2',
    '||||||| base',
    'old',
    '=======',
    'theirs',
    '>>>>>>> f7db807 (Add recording skip buttons)',
    'middle',
    '<<<<<<< Updated upstream',
    '=======',
    'stashed',
    '>>>>>>> Stashed changes',
  ]
  const blocks = findConflicts(lines)
  assert.equal(blocks.length, 2)
  const [first, second] = blocks
  assert.deepEqual(first, { start: 1, base: 4, separator: 6, end: 8, topLabel: 'HEAD', bottomLabel: 'f7db807 (Add recording skip buttons)' })
  assert.deepEqual(sideLines(lines, first, 'base'), ['old'])
  assert.deepEqual(resolveBlock(lines, first, 'top'), ['mine 1', 'mine 2'])
  assert.deepEqual(resolveBlock(lines, first, 'bottom'), ['theirs'])
  assert.deepEqual(resolveBlock(lines, first, 'both'), ['mine 1', 'mine 2', 'theirs'])
  assert.equal(second.topLabel, 'Updated upstream')
  assert.deepEqual(resolveBlock(lines, second, 'top'), [])
  assert.deepEqual(resolveBlock(lines, second, 'both'), ['stashed'])
})

test('ignores marker-like lines outside a complete block', () => {
  assert.deepEqual(findConflicts(['=======', '>>>>>>> x', 'text']), [])
  assert.deepEqual(findConflicts(['<<<<<<< HEAD', 'a', '=======', 'b']), [])
  // A block that never ended is dropped when the next one starts.
  const blocks = findConflicts(['<<<<<<< HEAD', 'a', '<<<<<<< HEAD', 'b', '=======', 'c', '>>>>>>> x'])
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].start, 2)
})

// ---------------------------------------------------------------------------
// Resolved without clicking: the markers are gone

const conflictOf = async (file: string) => (await getWorkingChanges(repo)).find(f => f.path === file)?.conflict

test('a text conflict counts as resolved once its markers are gone, and Continue stages it', async () => {
  conflicting(repo, 'merge', 'main')
  assert.equal(await conflictOf('f.txt'), 'markers')
  write('f.txt', 'a\nBOTH\nc\n')
  assert.equal(await conflictOf('f.txt'), 'resolved')
  // Still unmerged in the index until Continue.
  assert.match(r('status', '--porcelain'), /^UU f\.txt/m)

  await stageResolvedConflicts(repo)
  assert.ok(!(await getWorkingChanges(repo)).some(f => f.status === 'conflicted'))
  await continueOperation(repo, 'merge')
  assert.equal(await getOperation(repo), null)
})

test('deleted on one side and binary conflicts need an explicit decision', async () => {
  r('checkout', '-q', 'main')
  commit('Delete f, change bin', { 'bin.dat': 'main\0' })
  r('rm', '-q', 'f.txt')
  r('commit', '-q', '-m', 'Delete f')
  r('checkout', '-q', 'feature')
  commit('Binary on feature', { 'bin.dat': 'feature\0' })
  conflicting(repo, 'merge', 'main')
  assert.equal(await conflictOf('f.txt'), 'manual')
  assert.equal(await conflictOf('bin.dat'), 'manual')
  await stageResolvedConflicts(repo)
  assert.equal((await getWorkingChanges(repo)).filter(f => f.status === 'conflicted').length, 2)
})
