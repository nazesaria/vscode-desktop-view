import { execFile } from 'child_process'
import { promises as fs } from 'fs'
import * as path from 'path'
import {
  BranchCompareMode,
  BranchInfo,
  ChangedFile,
  CommitSummary,
  ConflictSide,
  DiffResult,
  FileStatus,
  GitHubRepoRef,
  OperationKind,
  OperationState,
  SyncStatus,
} from './protocol'

/** The hash of git's empty tree, used as the base for root commits. */
export const EmptyTreeSha = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/** Diffs bigger than this are not sent to the webview. */
const MaxDiffBytes = 5 * 1024 * 1024

export class GitError extends Error {
  constructor(message: string, readonly exitCode: number | null, readonly stderr: string) {
    super(message)
  }
}

export interface GitOptions {
  okExitCodes?: ReadonlyArray<number>
  env?: Record<string, string>
  /** Written to stdin. */
  input?: string
  /** Leaves out --literal-pathspecs, for commands that break with it. */
  magicPathspecs?: boolean
}

let gitPath = 'git'

/** Uses the git executable VS Code's git extension found (the `git.path` setting, or its own search). */
export function setGitPath(executable: string | undefined) {
  gitPath = executable || 'git'
}

export function git(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  const okExitCodes = options.okExitCodes ?? [0]
  return new Promise((resolve, reject) => {
    const child = execFile(
      gitPath,
      // Paths are passed verbatim; never let git expand them as globs.
      ['-c', 'core.quotepath=false', '-c', 'color.ui=false', ...(options.magicPathspecs ? [] : ['--literal-pathspecs']), ...args],
      {
        cwd,
        maxBuffer: 256 * 1024 * 1024,
        // GIT_OPTIONAL_LOCKS=0: `git status` would otherwise rewrite .git/index (taking
        // index.lock), which the git extension sees as a change and answers with its own
        // status, which makes us refresh again: an endless loop holding the lock.
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...options.env },
      },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : null) : 0
        if (code !== null && okExitCodes.includes(code)) {
          resolve(stdout)
        } else {
          const msg = (stderr || error?.message || 'git failed').trim()
          reject(new GitError(`git ${args[0]}: ${msg}`, code, stderr))
        }
      }
    )
    if (options.input !== undefined) {
      child.stdin?.end(options.input)
    }
  })
}

async function hasHead(root: string): Promise<boolean> {
  try {
    await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    return true
  } catch {
    return false
  }
}

export async function getCurrentBranch(root: string): Promise<string | null> {
  try {
    const name = (await git(root, ['symbolic-ref', '--short', '-q', 'HEAD'])).trim()
    return name || null
  } catch {
    return null
  }
}

export async function getHeadSha(root: string): Promise<string | null> {
  try {
    return (await git(root, ['rev-parse', 'HEAD'])).trim()
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// History

const LogFormat = ['%H', '%h', '%P', '%an', '%ae', '%at', '%D', '%s', '%b'].join('%x1f') + '%x1e'

export function parseLog(output: string): CommitSummary[] {
  const commits: CommitSummary[] = []
  for (const record of output.split('\x1e')) {
    const trimmed = record.replace(/^\n/, '')
    if (trimmed.length === 0) {
      continue
    }
    const [sha, shortSha, parents, authorName, authorEmail, at, refs, summary, body] =
      trimmed.split('\x1f')
    commits.push({
      sha,
      shortSha,
      parents: parents ? parents.split(' ') : [],
      authorName,
      authorEmail,
      date: Number(at) * 1000,
      refs: parseRefs(refs ?? ''),
      summary: summary ?? '',
      body: (body ?? '').trim(),
    })
  }
  return commits
}

function parseRefs(decoration: string): string[] {
  return decoration
    .split(', ')
    .map(r => r.replace(/^HEAD -> /, '').replace(/^tag: /, ''))
    .filter(r => r.length > 0 && r !== 'HEAD' && r !== 'grafted' && !r.endsWith('/HEAD'))
}

export async function getHistory(
  root: string,
  skip: number,
  limit: number,
  compare?: { branch: string; mode: BranchCompareMode }
): Promise<{ commits: CommitSummary[]; hasMore: boolean }> {
  if (!(await hasHead(root))) {
    return { commits: [], hasMore: false }
  }
  const range = compare
    ? compare.mode === 'behind'
      ? `HEAD..${compare.branch}`
      : `${compare.branch}..HEAD`
    : 'HEAD'
  // Ask for one extra commit to know whether there is another page.
  const output = await git(root, [
    'log',
    `--format=${LogFormat}`,
    `--skip=${skip}`,
    `--max-count=${limit + 1}`,
    '--decorate=short',
    range,
    '--',
  ])
  const commits = parseLog(output)
  const hasMore = commits.length > limit
  const unpushed = await getUnpushedShas(root)
  for (const commit of commits) {
    if (unpushed.has(commit.sha)) {
      commit.unpushed = true
    }
  }
  return { commits: commits.slice(0, limit), hasMore }
}

/**
 * Commits on HEAD that the remote does not have yet: those ahead of the
 * upstream, or for an unpublished branch those on no remote branch at all.
 */
export async function getUnpushedShas(root: string): Promise<Set<string>> {
  if (!(await git(root, ['remote'])).trim()) {
    return new Set()
  }
  let range: string[]
  try {
    await git(root, ['rev-parse', '--verify', '--quiet', '@{upstream}'])
    range = ['@{upstream}..HEAD']
  } catch {
    range = ['HEAD', '--not', '--remotes']
  }
  try {
    const output = await git(root, ['rev-list', '--max-count=5000', ...range])
    return new Set(output.split('\n').filter(Boolean))
  } catch {
    return new Set()
  }
}

export async function getBranches(root: string): Promise<string[]> {
  const output = await git(root, [
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname)',
    'refs/heads',
    'refs/remotes',
  ])
  return output
    .split('\n')
    .filter(ref => ref.length > 0 && !ref.endsWith('/HEAD'))
    .map(ref => ref.replace(/^refs\/(heads|remotes)\//, ''))
}

// ---------------------------------------------------------------------------
// Changed files

function mapStatusLetter(letter: string): FileStatus {
  switch (letter[0]) {
    case 'A':
      return 'added'
    case 'D':
      return 'deleted'
    case 'R':
      return 'renamed'
    case 'C':
      return 'copied'
    case 'T':
      return 'typechange'
    case 'U':
      return 'conflicted'
    default:
      return 'modified'
  }
}

/** Parses `git diff --name-status -z` output. */
export function parseNameStatus(output: string): ChangedFile[] {
  const parts = output.split('\0')
  const files: ChangedFile[] = []
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++]
    if (!status) {
      continue
    }
    if (status[0] === 'R' || status[0] === 'C') {
      const oldPath = parts[i++]
      const path = parts[i++]
      files.push({ status: mapStatusLetter(status), oldPath, path })
    } else {
      files.push({ status: mapStatusLetter(status), path: parts[i++] })
    }
  }
  return files
}

/** Parses `git diff --numstat -z` output into a map keyed by the new path. */
export function parseNumstat(
  output: string
): Map<string, { additions: number; deletions: number; binary: boolean }> {
  const result = new Map<string, { additions: number; deletions: number; binary: boolean }>()
  const parts = output.split('\0')
  for (let i = 0; i < parts.length; ) {
    const entry = parts[i++]
    if (!entry) {
      continue
    }
    const [added, deleted, path] = entry.split('\t')
    let newPath = path
    if (path === '') {
      // Rename: the old and new paths follow as separate NUL-terminated fields.
      i++
      newPath = parts[i++]
    }
    const binary = added === '-'
    result.set(newPath, {
      additions: binary ? 0 : Number(added),
      deletions: binary ? 0 : Number(deleted),
      binary,
    })
  }
  return result
}

async function commitBase(root: string, sha: string): Promise<string> {
  const line = (await git(root, ['rev-list', '--parents', '-n', '1', sha])).trim()
  const parents = line.split(' ').slice(1)
  return parents.length > 0 ? parents[0] : EmptyTreeSha
}

/**
 * Files changed by a commit, or by a range of commits when `oldestSha` is
 * given (from the oldest commit's parent up to `sha`).
 */
export async function getCommitFiles(root: string, sha: string, oldestSha?: string): Promise<ChangedFile[]> {
  const base = await commitBase(root, oldestSha ?? sha)
  const [nameStatus, numstat] = await Promise.all([
    git(root, ['diff', '--name-status', '-z', '-M', base, sha]),
    git(root, ['diff', '--numstat', '-z', '-M', base, sha]),
  ])
  const stats = parseNumstat(numstat)
  return parseNameStatus(nameStatus).map(f => ({ ...f, ...stats.get(f.path) }))
}

/** Parses `git status --porcelain=v1 -z` output. */
export function parseStatus(output: string): ChangedFile[] {
  const parts = output.split('\0')
  const files: ChangedFile[] = []
  for (let i = 0; i < parts.length; ) {
    const entry = parts[i++]
    if (!entry) {
      continue
    }
    const x = entry[0]
    const y = entry[1]
    const path = entry.slice(3)
    if (x === '?' && y === '?') {
      files.push({ status: 'untracked', path })
      continue
    }
    if (x === '!' && y === '!') {
      continue
    }
    const conflicted = x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')
    // Both sides changed the text (UU) or both added it (AA): git wrote markers into the file.
    const conflict = !conflicted ? {} : { conflict: x === y && (x === 'U' || x === 'A') ? ('markers' as const) : ('manual' as const) }
    if (x === 'R' || x === 'C') {
      const oldPath = parts[i++]
      files.push({ status: conflicted ? 'conflicted' : mapStatusLetter(x), path, oldPath, ...conflict })
      continue
    }
    const letter = x !== ' ' ? x : y
    files.push({ status: conflicted ? 'conflicted' : mapStatusLetter(letter), path, ...conflict })
  }
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

export async function getWorkingChanges(root: string): Promise<ChangedFile[]> {
  const output = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  const files = parseStatus(output)
  await Promise.all(
    files.filter(f => f.conflict === 'markers').map(async f => (f.conflict = await textConflictState(root, f.path)))
  )
  return files
}

/** Whether a text conflict was resolved in the editor: its markers are gone. */
async function textConflictState(root: string, filePath: string): Promise<ChangedFile['conflict']> {
  let text: string
  try {
    text = await fs.readFile(path.join(root, filePath), 'utf8')
  } catch {
    return 'manual'
  }
  // git does not write markers into binary files.
  if (text.includes('\0')) {
    return 'manual'
  }
  return ConflictMarker.test(text) ? 'markers' : 'resolved'
}

/** Stages the conflicted files whose markers are gone, the way Continue does in GitHub Desktop. */
export async function stageResolvedConflicts(root: string): Promise<void> {
  const resolved = (await getWorkingChanges(root)).filter(f => f.conflict === 'resolved').map(f => f.path)
  if (resolved.length > 0) {
    await git(root, ['add', '--', ...resolved])
  }
}

// ---------------------------------------------------------------------------
// Diffs

function diffArgs(context: number, hideWhitespace: boolean): string[] {
  const args = ['diff', '--no-ext-diff', '--no-color', '-M', `-U${context}`]
  if (hideWhitespace) {
    args.push('-w')
  }
  return args
}

function pathspec(file: ChangedFile): string[] {
  return file.oldPath && file.oldPath !== file.path ? ['--', file.oldPath, file.path] : ['--', file.path]
}

function toResult(text: string): DiffResult {
  if (text.length > MaxDiffBytes) {
    return { text: '', binary: false, tooLarge: true }
  }
  const binary = /^Binary files .* differ$/m.test(text) || text.includes('\nGIT binary patch')
  return { text, binary }
}

export async function getCommitDiff(
  root: string,
  sha: string,
  file: ChangedFile,
  context: number,
  hideWhitespace: boolean,
  oldestSha?: string
): Promise<DiffResult> {
  const base = await commitBase(root, oldestSha ?? sha)
  const text = await git(root, [...diffArgs(context, hideWhitespace), base, sha, ...pathspec(file)])
  return toResult(text)
}

export async function getWorkingDiff(
  root: string,
  file: ChangedFile,
  context: number,
  hideWhitespace: boolean
): Promise<DiffResult> {
  if (file.status === 'untracked') {
    const text = await git(
      root,
      [...diffArgs(context, hideWhitespace), '--no-index', '--', '/dev/null', file.path],
      { okExitCodes: [0, 1] }
    )
    return toResult(text)
  }
  // Like GitHub Desktop, show staged and unstaged changes together: HEAD vs working tree.
  const base = (await hasHead(root)) ? 'HEAD' : EmptyTreeSha
  const text = await git(root, [...diffArgs(context, hideWhitespace), base, ...pathspec(file)])
  return toResult(text)
}

export async function commitExists(root: string, sha: string): Promise<boolean> {
  try {
    await git(root, ['cat-file', '-e', `${sha}^{commit}`])
    return true
  } catch {
    return false
  }
}

export async function mergeBase(root: string, a: string, b: string): Promise<string | null> {
  try {
    return (await git(root, ['merge-base', a, b])).trim() || null
  } catch {
    return null
  }
}

export { commitBase }

// ---------------------------------------------------------------------------
// Remotes

export function parseGitHubRemote(url: string): GitHubRepoRef | null {
  const m =
    /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(
      url.trim()
    )
  return m ? { owner: m[1], name: m[2] } : null
}

export async function getGitHubRepo(root: string): Promise<GitHubRepoRef | null> {
  let output: string
  try {
    output = await git(root, ['remote', '-v'])
  } catch {
    return null
  }
  const candidates = new Map<string, GitHubRepoRef>()
  for (const line of output.split('\n')) {
    const [remote, url] = line.split(/\s+/)
    const ref = url ? parseGitHubRemote(url) : null
    if (ref && !candidates.has(remote)) {
      candidates.set(remote, { ...ref, remote })
    }
  }
  // Pull requests normally target upstream in fork setups.
  return candidates.get('upstream') ?? candidates.get('origin') ?? candidates.values().next().value ?? null
}

// ---------------------------------------------------------------------------
// Committing

export interface CommitEntry {
  file: ChangedFile
  /** When present, only this patch (against HEAD) is committed for the file. */
  patch?: string
}

export async function absoluteGitDir(root: string): Promise<string> {
  return (await git(root, ['rev-parse', '--absolute-git-dir'])).trim()
}

/**
 * Commits exactly the given files (or parts of files), the way GitHub Desktop
 * does: whatever else is staged stays staged and is not committed.
 *
 * The commit is built in a temporary index seeded from HEAD, so the user's
 * index is never left half-modified if something fails. Hooks run as usual.
 */
export async function commitChanges(root: string, message: string, entries: ReadonlyArray<CommitEntry>): Promise<string> {
  if (entries.length === 0) {
    throw new Error('Select at least one file to commit.')
  }
  const gitDir = await absoluteGitDir(root)
  const indexFile = path.join(gitDir, `desktop-view-index-${process.pid}-${Date.now()}`)
  const env = { GIT_INDEX_FILE: indexFile }
  const committedPaths = new Set<string>()
  try {
    if (await hasHead(root)) {
      await git(root, ['read-tree', 'HEAD'], { env })
    } else {
      await git(root, ['read-tree', '--empty'], { env })
    }

    const whole = entries.filter(e => e.patch === undefined)
    const wholePaths = whole.flatMap(e => (e.file.oldPath ? [e.file.oldPath, e.file.path] : [e.file.path]))
    if (wholePaths.length > 0) {
      await git(root, ['add', '-A', '--', ...wholePaths], { env })
    }
    for (const entry of entries) {
      if (entry.patch !== undefined) {
        await git(root, ['apply', '--cached', '--whitespace=nowarn', '-'], { env, input: entry.patch })
      }
    }
    wholePaths.forEach(p => committedPaths.add(p))
    entries.forEach(e => committedPaths.add(e.file.path))

    await git(root, ['commit', '-q', '--cleanup=whitespace', '-F', '-'], { env, input: message })
  } finally {
    await fs.rm(indexFile, { force: true })
    await fs.rm(`${indexFile}.lock`, { force: true })
  }

  // Bring the real index in line with the new HEAD for what was committed.
  await git(root, ['reset', '-q', '--', ...committedPaths], { okExitCodes: [0, 1] })
  return (await git(root, ['rev-parse', 'HEAD'])).trim()
}

/** Whether HEAD can be undone: it has a single parent and no remote branch contains it. */
export async function canUndoLastCommit(root: string): Promise<boolean> {
  try {
    const parents = (await git(root, ['rev-list', '--parents', '-n', '1', 'HEAD'])).trim().split(' ').slice(1)
    if (parents.length !== 1) {
      return false
    }
    const remotes = await git(root, ['branch', '-r', '--contains', 'HEAD'])
    return remotes.trim().length === 0
  } catch {
    return false
  }
}

/** Like GitHub Desktop's "Undo": soft-resets HEAD and returns the commit message. */
export async function undoLastCommit(root: string): Promise<{ summary: string; description: string }> {
  if (!(await canUndoLastCommit(root))) {
    throw new Error('The last commit cannot be undone: it was already pushed, is a merge or is the first commit.')
  }
  const message = await git(root, ['log', '-1', '--format=%B', 'HEAD'])
  await git(root, ['reset', '--soft', 'HEAD^'])
  const [summary, ...rest] = message.replace(/\s+$/, '').split('\n')
  return { summary, description: rest.join('\n').trim() }
}

// ---------------------------------------------------------------------------
// Discarding

/**
 * Restores tracked files to their HEAD version (index and working tree) and
 * forgets newly added ones. Callers move the current contents to the trash first.
 */
export async function restoreToHead(root: string, files: ReadonlyArray<ChangedFile>): Promise<void> {
  const restore: string[] = []
  const unstage: string[] = []
  for (const file of files) {
    switch (file.status) {
      case 'untracked':
        break
      case 'added':
      case 'copied':
        unstage.push(file.path)
        break
      case 'renamed':
        unstage.push(file.path)
        if (file.oldPath) {
          restore.push(file.oldPath)
        }
        break
      default:
        restore.push(file.path)
    }
  }
  if (unstage.length > 0) {
    await git(root, ['rm', '--cached', '-q', '--ignore-unmatch', '--', ...unstage])
  }
  if (restore.length > 0) {
    await git(root, ['checkout', '-q', 'HEAD', '--', ...restore])
  }
}

/** Reverts, in the working tree only, the changes in a patch made against HEAD. */
export async function discardPatch(root: string, patch: string): Promise<void> {
  await git(root, ['apply', '-R', '--whitespace=nowarn', '-'], { input: patch })
}

// ---------------------------------------------------------------------------
// File contents

const MaxContentBytes = 5 * 1024 * 1024

/** A file's text at `ref`, or in the working tree when `ref` is null. Null for binary or huge files. */
export async function getFileContent(root: string, ref: string | null, filePath: string): Promise<string | null> {
  let text: string
  if (ref === null) {
    const full = path.join(root, filePath)
    const stat = await fs.stat(full)
    if (stat.size > MaxContentBytes) {
      return null
    }
    text = await fs.readFile(full, 'utf8')
  } else {
    text = await git(root, ['show', `${ref}:${filePath}`])
  }
  if (text.length > MaxContentBytes || text.includes('\0')) {
    return null
  }
  return text
}

// ---------------------------------------------------------------------------
// Pull request checkout

export interface PullRequestCheckout {
  number: number
  /** Branch name in the head repository. */
  headBranch: string
  /** True when the PR comes from another repository (a fork). */
  fromFork: boolean
}

async function branchExists(root: string, branch: string): Promise<boolean> {
  try {
    await git(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
    return true
  } catch {
    return false
  }
}

/** Fetches `refspec` from `remote`; the extension routes this through VS Code's git so credentials work. */
export type Fetcher = (remote: string, refspec: string) => Promise<void>

const fetchWithGit = (root: string): Fetcher => async (remote, refspec) => {
  await git(root, ['fetch', '--quiet', remote, refspec])
}

/**
 * Fetches a pull request and checks it out. Same-repository PRs get a local
 * branch tracking the remote one; fork PRs land on `pr/<number>`, updated
 * fast-forward only so local commits there are never thrown away.
 */
export async function checkoutPullRequest(
  root: string,
  remote: string,
  pr: PullRequestCheckout,
  fetch: Fetcher = fetchWithGit(root)
): Promise<string> {
  if (!pr.fromFork) {
    await fetch(remote, `+refs/heads/${pr.headBranch}:refs/remotes/${remote}/${pr.headBranch}`)
    if (await branchExists(root, pr.headBranch)) {
      await git(root, ['checkout', '-q', pr.headBranch])
    } else {
      await git(root, ['checkout', '-q', '-b', pr.headBranch, '--track', `${remote}/${pr.headBranch}`])
    }
    return pr.headBranch
  }

  const local = `pr/${pr.number}`
  // Into a private ref rather than FETCH_HEAD, which VS Code's fetch may overwrite with other refs.
  const ref = `refs/desktop-view/pr/${pr.number}`
  await fetch(remote, `+refs/pull/${pr.number}/head:${ref}`)
  try {
    if (await branchExists(root, local)) {
      await git(root, ['checkout', '-q', local])
      await git(root, ['merge', '--ff-only', '-q', ref])
    } else {
      await git(root, ['checkout', '-q', '-b', local, ref])
    }
  } finally {
    await git(root, ['update-ref', '-d', ref])
  }
  return local
}

// ---------------------------------------------------------------------------
// Branches

export async function listBranches(root: string): Promise<BranchInfo[]> {
  const output = await git(root, [
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname)%1f%(upstream:short)%1f%(committerdate:unix)',
    'refs/heads',
    'refs/remotes',
  ])
  return output
    .split('\n')
    .filter(line => line.length > 0)
    .map(line => {
      const [ref, upstream, date] = line.split('\x1f')
      const remote = ref.startsWith('refs/remotes/')
      return {
        name: ref.replace(/^refs\/(heads|remotes)\//, ''),
        remote,
        upstream: upstream || undefined,
        date: Number(date) * 1000,
      }
    })
    .filter(b => !(b.remote && b.name.endsWith('/HEAD')))
}

/** Null when `name` is a valid new branch name, else why it is not. */
export async function validateBranchName(root: string, name: string): Promise<string | null> {
  if (!name.trim()) {
    return 'Enter a branch name.'
  }
  try {
    await git(root, ['check-ref-format', '--branch', name])
  } catch {
    return `"${name}" is not a valid branch name.`
  }
  if (await branchExists(root, name)) {
    return `A branch named "${name}" already exists.`
  }
  return null
}

/**
 * Switches to a branch. Uncommitted changes come along, as with `git checkout`;
 * git refuses (and nothing changes) when they would be overwritten.
 * A remote branch is checked out as a local branch tracking it.
 */
export async function checkoutBranch(root: string, branch: BranchInfo): Promise<string> {
  if (!branch.remote) {
    await git(root, ['checkout', '-q', branch.name])
    return branch.name
  }
  const local = branch.name.slice(branch.name.indexOf('/') + 1)
  if (await branchExists(root, local)) {
    await git(root, ['checkout', '-q', local])
  } else {
    await git(root, ['checkout', '-q', '-b', local, '--track', branch.name])
  }
  return local
}

/** Creates a branch at HEAD and switches to it, keeping uncommitted changes. */
export async function createBranch(root: string, name: string): Promise<void> {
  if (await hasHead(root)) {
    await git(root, ['checkout', '-q', '-b', name])
  } else {
    await git(root, ['symbolic-ref', 'HEAD', `refs/heads/${name}`])
  }
}

export async function renameBranch(root: string, from: string, to: string): Promise<void> {
  await git(root, ['branch', '-m', from, to])
}

/** Deletes a local branch; without `force`, git refuses when it has unmerged commits. */
export async function deleteBranch(root: string, name: string, force: boolean): Promise<void> {
  await git(root, ['branch', force ? '-D' : '-d', name])
}

// ---------------------------------------------------------------------------
// Sync status

export async function getSyncStatus(root: string): Promise<SyncStatus> {
  const remotes = (await git(root, ['remote'])).split('\n').filter(Boolean)
  const branch = await getCurrentBranch(root)
  let upstream: string | null = null
  let ahead = 0
  let behind = 0
  if (branch) {
    try {
      upstream = (await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])).trim() || null
    } catch {
      upstream = null
    }
    if (upstream) {
      try {
        const counts = (await git(root, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'])).trim()
        ;[ahead, behind] = counts.split(/\s+/).map(Number)
      } catch {
        // The upstream ref is gone (deleted on the remote and pruned).
        upstream = null
      }
    }
  }
  const upstreamRemote = upstream ? remotes.find(r => upstream!.startsWith(`${r}/`)) : undefined
  let lastFetched: number | null = null
  try {
    lastFetched = (await fs.stat(path.join(await absoluteGitDir(root), 'FETCH_HEAD'))).mtimeMs
  } catch {
    lastFetched = null
  }
  return {
    remote: upstreamRemote ?? (remotes.includes('origin') ? 'origin' : remotes[0] ?? null),
    branch,
    upstream,
    ahead,
    behind,
    lastFetched,
    undoable: await getUndoableCommit(root),
    stash: await findPullStash(root).then(s => (s ? { sha: s.sha, date: s.date } : null)),
  }
}

async function getUndoableCommit(root: string): Promise<SyncStatus['undoable']> {
  if (!(await canUndoLastCommit(root))) {
    return null
  }
  const [sha, date, summary] = (await git(root, ['log', '-1', '--format=%H%x1f%ct%x1f%s', 'HEAD'])).trim().split('\x1f')
  return { sha, summary, date: Number(date) * 1000 }
}

// ---------------------------------------------------------------------------
// Stash

const PullStashMessage = 'Desktop View: stashed before pull'
/** "Stash All Changes". Like GitHub Desktop, one Desktop View stash is kept per branch. */
const StashMessage = 'Desktop View: stashed changes'
const StashMessages = [StashMessage, PullStashMessage]

/** Whether a failed pull would go through once the local changes are out of the way. */
export function isBlockedByLocalChanges(error: string): boolean {
  return /would be overwritten by|cannot pull with rebase/i.test(error)
}

export interface PullStash {
  /** Position in the stash list; only valid until the list changes. */
  index: number
  branch: string
  date: number
  sha: string
}

/** Parses `git stash list --format=%gs%x1f%ct%x1f%H`, keeping only the stashes made by Desktop View. */
export function parsePullStashes(output: string): PullStash[] {
  const stashes: PullStash[] = []
  output
    .split('\n')
    .filter(Boolean)
    .forEach((line, index) => {
      const [subject, date, sha] = line.split('\x1f')
      const message = StashMessages.find(m => subject.endsWith(`: ${m}`))
      if (message && subject.startsWith('On ')) {
        stashes.push({ index, branch: subject.slice(3, -message.length - 2), date: Number(date) * 1000, sha })
      }
    })
  return stashes
}

/** The newest Desktop View stash of the current branch ("Stash All Changes" or "Stash and Pull"). */
export async function findPullStash(root: string): Promise<PullStash | null> {
  const branch = await getCurrentBranch(root)
  const output = await git(root, ['stash', 'list', '--format=%gs%x1f%ct%x1f%H'])
  return parsePullStashes(output).find(s => s.branch === branch) ?? null
}

/** Saves tracked and untracked changes so that a pull can run. */
export async function stashForPull(root: string): Promise<void> {
  // With --literal-pathspecs, git saves untracked files but fails to remove them.
  await git(root, ['stash', 'push', '--include-untracked', '-m', PullStashMessage], { magicPathspecs: true })
}

/**
 * "Stash All Changes": saves tracked and untracked changes. The branch's previous
 * Desktop View stash, if any, is dropped once the new one is saved.
 */
export async function stashAllChanges(root: string): Promise<void> {
  if ((await getWorkingChanges(root)).length === 0) {
    throw new Error('There are no changes to stash.')
  }
  const previous = await findPullStash(root)
  const count = async () => (await git(root, ['stash', 'list', '--format=%gs'])).split('\n').filter(Boolean).length
  const before = await count()
  // With --literal-pathspecs, git saves untracked files but fails to remove them.
  await git(root, ['stash', 'push', '--include-untracked', '-m', StashMessage], { magicPathspecs: true })
  if (previous && (await count()) === before + 1) {
    // The new stash went on top, so the previous one moved down by one.
    await git(root, ['stash', 'drop', '--quiet', `stash@{${previous.index + 1}}`])
  }
}

/** The stash commit's third parent, holding its untracked files; null when it saved none. */
async function stashUntrackedTree(root: string, sha: string): Promise<string | null> {
  try {
    return (await git(root, ['rev-parse', '--verify', '--quiet', `${sha}^3`])).trim()
  } catch {
    return null
  }
}

/** Files saved in a stash: its tracked changes against the commit it was made on, then its untracked files. */
export async function getStashFiles(root: string, sha: string): Promise<ChangedFile[]> {
  const tracked = await getCommitFiles(root, sha)
  const untrackedTree = await stashUntrackedTree(root, sha)
  if (!untrackedTree) {
    return tracked
  }
  const untracked = await getCommitFiles(root, untrackedTree)
  return [...tracked, ...untracked.map(f => ({ ...f, status: 'untracked' as const }))]
}

/** Where a stashed file's version lives: the stash commit, or its third parent for untracked files. */
export function stashFileRef(sha: string, file: ChangedFile): string {
  return file.status === 'untracked' ? `${sha}^3` : sha
}

export async function getStashDiff(
  root: string,
  sha: string,
  file: ChangedFile,
  context: number,
  hideWhitespace: boolean
): Promise<DiffResult> {
  return getCommitDiff(root, stashFileRef(sha, file), file, context, hideWhitespace)
}

async function runOnPullStash(root: string, command: 'pop' | 'drop'): Promise<void> {
  const stash = await findPullStash(root)
  if (!stash) {
    throw new Error('There are no stashed changes for this branch.')
  }
  await git(root, ['stash', command, '--quiet', `stash@{${stash.index}}`])
}

/** Puts the stashed changes back. On a conflict git keeps the stash and this rejects. */
export function restorePullStash(root: string): Promise<void> {
  return runOnPullStash(root, 'pop')
}

export function dropPullStash(root: string): Promise<void> {
  return runOnPullStash(root, 'drop')
}

// ---------------------------------------------------------------------------
// Merge, rebase, cherry-pick and revert in progress

/**
 * Where git keeps the given state files. In a linked worktree they live under
 * `.git/worktrees/<name>/`, so they must not be built from `.git/` by hand.
 */
async function gitPaths<T extends string>(root: string, names: ReadonlyArray<T>): Promise<Record<T, string>> {
  const output = await git(root, ['rev-parse', ...names.flatMap(name => ['--git-path', name])])
  const lines = output.split('\n')
  const paths = {} as Record<T, string>
  names.forEach((name, i) => (paths[name] = path.resolve(root, lines[i] ?? '')))
  return paths
}

async function readTrimmed(file: string): Promise<string | null> {
  try {
    return (await fs.readFile(file, 'utf8')).trim()
  } catch {
    return null
  }
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await fs.stat(dir)).isDirectory()
  } catch {
    return false
  }
}

function firstLine(text: string | null): string | null {
  return text?.split('\n')[0].trim() || null
}

async function conflictSide(root: string, rev: string, ref: string | null, stage: 2 | 3): Promise<ConflictSide | null> {
  try {
    const [sha, shortSha, summary] = (await git(root, ['log', '-1', '--format=%H%x1f%h%x1f%s', rev, '--'])).trim().split('\x1f')
    return sha ? { ref, sha, shortSha, summary: summary ?? '', stage } : null
  } catch {
    return null
  }
}

/**
 * A name for a commit: a branch, remote branch or tag pointing at it (`preferred` first,
 * then local branches, remote branches, tags), else `git name-rev`'s `main~2`.
 */
async function nameCommit(root: string, sha: string, preferred: string | null = null): Promise<string | null> {
  try {
    const refs = (await git(root, ['for-each-ref', '--points-at', sha, '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags']))
      .split('\n')
      .filter(ref => ref && !ref.endsWith('/HEAD'))
    const short = (prefix: string) =>
      refs.filter(ref => ref.startsWith(prefix)).map(ref => ref.slice(prefix.length))
    const names = [...short('refs/heads/'), ...short('refs/remotes/'), ...short('refs/tags/')]
    if (preferred && names.includes(preferred)) {
      return preferred
    }
    if (names.length > 0) {
      return names[0]
    }
    const name = (await git(root, ['name-rev', '--name-only', '--no-undefined', sha])).trim()
    return name.replace(/^remotes\//, '').replace(/^tags\//, '').replace(/\^0$/, '') || null
  } catch {
    return null
  }
}

async function upstreamOf(root: string, branch: string | null): Promise<string | null> {
  if (!branch) {
    return null
  }
  try {
    return (await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${branch}@{upstream}`])).trim() || null
  } catch {
    return null
  }
}

/**
 * The branch being merged, from the first line of MERGE_MSG: `Merge branch 'main'`,
 * `Merge remote-tracking branch 'origin/main'`, `Merge tag 'v1'`, or after a pull
 * `Merge branch 'main' of <url>`, which becomes `origin/main` when a remote has that URL.
 */
export async function parseMergeSource(root: string, message: string): Promise<string | null> {
  const m = /^Merge (?:remote-tracking )?(?:branch|tag) '([^']+)'(?: of (\S+))?/.exec(message.split('\n')[0])
  if (!m) {
    return null
  }
  const [, name, url] = m
  if (!url) {
    return name
  }
  const remotes = await git(root, ['remote', '-v'])
  for (const line of remotes.split('\n')) {
    const [remote, remoteUrl, kind] = line.split(/\s+/)
    if (remoteUrl === url && kind === '(fetch)') {
      return `${remote}/${name}`
    }
  }
  return null
}

/**
 * The ref a rebase was started onto, as the user typed it: the reflog keeps
 * `rebase (start): checkout main`. `pull --rebase` records a bare sha there, so
 * then the name comes from the refs pointing at `onto`, the branch's upstream first.
 */
async function rebaseOntoName(root: string, onto: string, branch: string | null): Promise<string | null> {
  try {
    const reflog = await git(root, ['reflog', '-n', '100', '--format=%gs', 'HEAD', '--'])
    for (const line of reflog.split('\n')) {
      const m = /\(start\): checkout (.+)$/.exec(line)
      if (!m) {
        continue
      }
      const arg = m[1].trim()
      if (!/^[0-9a-f]{7,64}$/.test(arg)) {
        const sha = (await git(root, ['rev-parse', '--verify', '--quiet', `${arg}^{commit}`], { okExitCodes: [0, 1] })).trim()
        if (sha === onto) {
          return arg
        }
      }
      break
    }
  } catch {
    // No reflog (core.logAllRefUpdates off): fall back to the refs.
  }
  return nameCommit(root, onto, await upstreamOf(root, branch))
}

async function rebaseState(root: string, dir: string, backend: 'merge' | 'apply', rebaseHead: string | null): Promise<OperationState> {
  const read = (name: string) => readTrimmed(path.join(dir, name))
  const headName = await read('head-name')
  const branch = headName?.startsWith('refs/heads/') ? headName.slice('refs/heads/'.length) : null
  const onto = await read('onto')

  // The commit of yours being replayed: git writes REBASE_HEAD when it stops on it.
  const replaying = rebaseHead ?? (await read(backend === 'merge' ? 'stopped-sha' : 'original-commit'))
  const yours = replaying ? await conflictSide(root, replaying, branch, 3) : null

  let incoming: ConflictSide | null = null
  if (onto) {
    incoming = await conflictSide(root, onto, await rebaseOntoName(root, onto, branch), 2)
    if (incoming) {
      try {
        incoming.replayed = Number((await git(root, ['rev-list', '--count', `${onto}..HEAD`])).trim()) || 0
      } catch {
        incoming.replayed = 0
      }
    }
  }

  const [current, total] = await Promise.all(backend === 'merge' ? [read('msgnum'), read('end')] : [read('next'), read('last')])
  const progress = current && total && Number(total) > 0 ? { current: Number(current), total: Number(total) } : undefined
  return { kind: 'rebase', yours, incoming, progress }
}

/**
 * The merge, rebase, cherry-pick or revert waiting for the user, with both sides
 * named after where they come from. In a merge, cherry-pick or revert your work is
 * HEAD (stage 2, VS Code's Current); in a rebase the sides swap: HEAD is the branch
 * rebased onto, and your commit being replayed is stage 3 (Incoming).
 */
export async function getOperation(root: string): Promise<OperationState | null> {
  const paths = await gitPaths(root, [
    'rebase-merge',
    'rebase-apply',
    'REBASE_HEAD',
    'MERGE_HEAD',
    'MERGE_MSG',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
  ] as const)
  const rebaseHead = firstLine(await readTrimmed(paths.REBASE_HEAD))

  // A rebase comes first: replaying a merge (--rebase-merges) writes MERGE_HEAD too.
  if (await isDirectory(paths['rebase-merge'])) {
    return rebaseState(root, paths['rebase-merge'], 'merge', rebaseHead)
  }
  // rebase-apply also holds `git am` sessions, which are not rebases.
  if ((await isDirectory(paths['rebase-apply'])) && (await readTrimmed(path.join(paths['rebase-apply'], 'rebasing'))) !== null) {
    return rebaseState(root, paths['rebase-apply'], 'apply', rebaseHead)
  }

  const branch = await getCurrentBranch(root)
  const head = () => conflictSide(root, 'HEAD', branch, 2)

  const mergeHead = firstLine(await readTrimmed(paths.MERGE_HEAD))
  if (mergeHead) {
    const message = await readTrimmed(paths.MERGE_MSG)
    const name = (message && (await parseMergeSource(root, message))) || (await nameCommit(root, mergeHead, await upstreamOf(root, branch)))
    return { kind: 'merge', yours: await head(), incoming: await conflictSide(root, mergeHead, name, 3) }
  }
  for (const [kind, file] of [
    ['cherry-pick', paths.CHERRY_PICK_HEAD],
    ['revert', paths.REVERT_HEAD],
  ] as const) {
    const sha = firstLine(await readTrimmed(file))
    if (sha) {
      return { kind, yours: await head(), incoming: await conflictSide(root, sha, await nameCommit(root, sha), 3) }
    }
  }
  return null
}

/** A line starting a conflict block (`<<<<<<< HEAD`) or ending one (`>>>>>>> main`). */
const ConflictMarker = /^(?:<{7}|>{7})(?![<>])/m

/** Stages a conflicted file as resolved; refuses while it still has conflict markers. */
export async function markResolved(root: string, filePath: string): Promise<void> {
  let text: string | null
  try {
    text = await fs.readFile(path.join(root, filePath), 'utf8')
  } catch {
    // Deleted while resolving: `add -A` records the deletion.
    text = null
  }
  if (text !== null && ConflictMarker.test(text)) {
    throw new Error(`${filePath} still has conflict markers (<<<<<<< or >>>>>>>). Resolve every block before marking it as resolved.`)
  }
  await git(root, ['add', '-A', '--', filePath])
}

/** `git <kind> --continue`, keeping the message git prepared instead of opening an editor. */
export async function continueOperation(root: string, kind: OperationKind): Promise<void> {
  await git(root, [kind, '--continue'], { env: { GIT_EDITOR: ':' } })
}

export async function abortOperation(root: string, kind: OperationKind): Promise<void> {
  await git(root, [kind, '--abort'])
}
