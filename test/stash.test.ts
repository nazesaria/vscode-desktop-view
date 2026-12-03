import { test, before, after } from 'node:test'
import * as assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  dropPullStash,
  getStashDiff,
  getStashFiles,
  getSyncStatus,
  git,
  isBlockedByLocalChanges,
  parsePullStashes,
  restorePullStash,
  stashAllChanges,
  stashForPull,
} from '../src/git'

let base: string
let repo: string
let upstream: string
const inDir = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' })
const run = (...args: string[]) => inDir(repo, ...args)

function configure(dir: string) {
  inDir(dir, 'config', 'user.name', 'Test User')
  inDir(dir, 'config', 'user.email', 'test@example.com')
  inDir(dir, 'config', 'commit.gpgsign', 'false')
}

before(() => {
  base = mkdtempSync(join(process.env.TEST_TMPDIR ?? tmpdir(), 'dv-stash-'))
  upstream = join(base, 'upstream')
  repo = join(base, 'repo')
  inDir(base, 'init', '-q', '-b', 'main', upstream)
  configure(upstream)
  writeFileSync(join(upstream, 'a.txt'), 'one\ntwo\n')
  inDir(upstream, 'add', '.')
  inDir(upstream, 'commit', '-q', '-m', 'Initial')
  inDir(base, 'clone', '-q', upstream, repo)
  configure(repo)
})

after(() => rmSync(base, { recursive: true, force: true }))

test('recognises errors a stash can solve', () => {
  assert.ok(isBlockedByLocalChanges('error: Your local changes to the following files would be overwritten by merge:\n\ta.txt'))
  assert.ok(isBlockedByLocalChanges('error: The following untracked working tree files would be overwritten by merge:'))
  assert.ok(isBlockedByLocalChanges('error: cannot pull with rebase: You have unstaged changes.'))
  assert.ok(!isBlockedByLocalChanges('fatal: Could not read from remote repository.'))
  assert.ok(!isBlockedByLocalChanges('error: Pulling is not possible because you have unmerged files.'))
})

test('keeps the real stash position and ignores other stashes', () => {
  const output =
    'On main: my own\x1f100\x1faaa\nOn feature/x: Desktop View: stashed before pull\x1f200\x1fbbb\nWIP on main: abc\x1f300\x1fccc\n'
  assert.deepEqual(parsePullStashes(output), [{ index: 1, branch: 'feature/x', date: 200000, sha: 'bbb' }])
})

test('a blocked pull goes through after stashing, and restore brings the changes back', async () => {
  writeFileSync(join(upstream, 'a.txt'), 'one\nupstream\n')
  inDir(upstream, 'commit', '-q', '-am', 'Upstream change')
  writeFileSync(join(repo, 'a.txt'), 'one\nlocal\n')
  writeFileSync(join(repo, 'new.txt'), 'untracked\n')

  await assert.rejects(git(repo, ['pull', '--quiet']), (e: Error) => isBlockedByLocalChanges(e.message))
  assert.equal((await getSyncStatus(repo)).stash, null)

  await stashForPull(repo)
  assert.ok(!existsSync(join(repo, 'new.txt')))
  assert.ok((await getSyncStatus(repo)).stash)
  await git(repo, ['pull', '--quiet'])
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'one\nupstream\n')

  // Both sides changed the same line: git keeps the stash and reports the conflict.
  await assert.rejects(restorePullStash(repo))
  assert.ok((await getSyncStatus(repo)).stash)
  run('reset', '-q', '--hard')
  rmSync(join(repo, 'new.txt'), { force: true })

  await dropPullStash(repo)
  assert.equal((await getSyncStatus(repo)).stash, null)
})

test('restore without a conflict removes the stash', async () => {
  writeFileSync(join(repo, 'b.txt'), 'untracked\n')
  await stashForPull(repo)
  await restorePullStash(repo)
  assert.equal(readFileSync(join(repo, 'b.txt'), 'utf8'), 'untracked\n')
  assert.equal(run('stash', 'list'), '')
})

test('stashes of another branch are not offered here', async () => {
  writeFileSync(join(repo, 'c.txt'), 'untracked\n')
  await stashForPull(repo)
  run('checkout', '-q', '-b', 'other')
  assert.equal((await getSyncStatus(repo)).stash, null)
  await assert.rejects(restorePullStash(repo), /no stashed changes/)
  run('checkout', '-q', 'main')
  assert.ok((await getSyncStatus(repo)).stash)
})

test('Stash All Changes keeps one stash per branch, and restores like the pull stash', async () => {
  await assert.rejects(stashAllChanges(repo), /no changes to stash/)
  const committed = readFileSync(join(repo, 'a.txt'), 'utf8')
  // Someone else's stash stays put.
  writeFileSync(join(repo, 'mine.txt'), 'mine\n')
  run('stash', 'push', '-q', '--include-untracked', '-m', 'my own')

  writeFileSync(join(repo, 'a.txt'), 'first\n')
  await stashAllChanges(repo)
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), committed)
  assert.ok((await getSyncStatus(repo)).stash)

  writeFileSync(join(repo, 'd.txt'), 'second\n')
  await stashAllChanges(repo)
  const subjects = run('stash', 'list', '--format=%gs').trim().split('\n')
  assert.deepEqual(subjects, ['On main: Desktop View: stashed changes', 'On main: my own'])

  await restorePullStash(repo)
  assert.equal(readFileSync(join(repo, 'd.txt'), 'utf8'), 'second\n')
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), committed, 'the first stash was replaced')
  assert.deepEqual(run('stash', 'list', '--format=%gs').trim().split('\n'), ['On main: my own'])
  rmSync(join(repo, 'd.txt'))
  run('stash', 'drop', '-q')
})

test('lists and diffs the stashed files, untracked ones included', async () => {
  writeFileSync(join(repo, 'a.txt'), 'one\nstashed\n')
  writeFileSync(join(repo, 'e.txt'), 'brand new\n')
  await stashAllChanges(repo)
  const sha = (await getSyncStatus(repo)).stash?.sha
  assert.ok(sha)

  const files = await getStashFiles(repo, sha)
  assert.deepEqual(
    files.map(f => [f.path, f.status, f.additions, f.deletions]),
    [
      ['a.txt', 'modified', 1, 1],
      ['e.txt', 'untracked', 1, 0],
    ]
  )
  const tracked = await getStashDiff(repo, sha, files[0], 3, false)
  assert.match(tracked.text, /^\+stashed$/m)
  const untracked = await getStashDiff(repo, sha, files[1], 3, false)
  assert.match(untracked.text, /^new file mode/m)
  assert.match(untracked.text, /^\+brand new$/m)

  await dropPullStash(repo)
})
