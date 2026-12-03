// Types shared between the extension host and the webview.

export interface RepoInfo {
  root: string
  /** The folder's name. */
  name: string
  /** Name chosen by the user, shown instead of `name`. */
  alias?: string
  /** Parent folder(s) telling this repository apart from others with the same name. */
  qualifier?: string
  branch: string | null
  /** owner/name when the repository has a github.com remote. */
  github: GitHubRepoRef | null
}

export interface GitHubRepoRef {
  owner: string
  name: string
  /** Name of the local remote pointing at this repository. */
  remote?: string
}

export interface CommitSummary {
  sha: string
  shortSha: string
  summary: string
  body: string
  authorName: string
  authorEmail: string
  /** Unix epoch in milliseconds. */
  date: number
  parents: string[]
  /** Branch and tag names pointing at this commit. */
  refs: string[]
  avatarUrl?: string
  /** Only on the remote-less side of the current branch: not pushed yet. */
  unpushed?: boolean
}

export type FileStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'untracked'
  | 'conflicted'
  | 'typechange'

export interface ChangedFile {
  path: string
  oldPath?: string
  status: FileStatus
  additions?: number
  deletions?: number
  binary?: boolean
  /**
   * Conflicted working tree files only. `markers`: conflict markers are still in the file;
   * `resolved`: they are gone, and Continue stages the file; `manual`: no markers to remove
   * (deleted on one side, or binary), so the user marks it as resolved.
   */
  conflict?: 'markers' | 'resolved' | 'manual'
  /** Inline patch, only present when the source already provides it (GitHub API). */
  patch?: string
}

export interface PullRequestSummary {
  number: number
  title: string
  body: string
  author: string
  avatarUrl: string
  state: 'open' | 'closed' | 'merged'
  draft: boolean
  /** Display label of the head, `owner:branch` for forks. */
  headRef: string
  /** Branch name in the head repository. */
  headBranch: string
  fromFork: boolean
  baseRef: string
  headSha: string
  createdAt: number
  updatedAt: number
  url: string
  additions?: number
  deletions?: number
  changedFiles?: number
}

/** Where a diff is coming from. */
export type DiffSource =
  /** A commit, or the range oldestSha^..sha when several commits are selected. */
  | { kind: 'commit'; sha: string; oldestSha?: string }
  | { kind: 'working' }
  | { kind: 'pr'; number: number }
  | { kind: 'prCommit'; number: number; sha: string }
  /** A stash commit: its tracked changes against the commit it was made on, and its untracked files. */
  | { kind: 'stash'; sha: string }

export type BranchCompareMode = 'behind' | 'ahead'

export interface BranchInfo {
  /** Short name: `main` for local branches, `origin/main` for remote ones. */
  name: string
  remote: boolean
  /** Upstream of a local branch, e.g. `origin/main`. */
  upstream?: string
  /** Committer date of the tip, in milliseconds. */
  date: number
}

/** What the push/pull button shows, like GitHub Desktop's third toolbar button. */
export interface SyncStatus {
  /** Remote used for fetch and publish; null when the repository has none. */
  remote: string | null
  branch: string | null
  upstream: string | null
  ahead: number
  behind: number
  /** When FETCH_HEAD was last written, in milliseconds. */
  lastFetched: number | null
  /** HEAD, when Undo can take it back: a local-only, non-merge commit. */
  undoable: { sha: string; summary: string; date: number } | null
  /** The changes stashed by Desktop View on this branch, and when they were saved, in milliseconds. */
  stash: { sha: string; date: number } | null
}

export type SyncAction = 'fetch' | 'pull' | 'push' | 'publish'

export type OperationKind = 'merge' | 'rebase' | 'cherry-pick' | 'revert'

/** One side of a conflict, named after what it really is rather than git's ours/theirs. */
export interface ConflictSide {
  /** Branch, remote branch or tag the side comes from (`feature`, `origin/main`); null when unknown. */
  ref: string | null
  sha: string
  shortSha: string
  summary: string
  /**
   * Index stage holding this side's version of a conflicted file: 2 is "ours",
   * which VS Code shows as Current (the HEAD of the conflict markers); 3 is "theirs", shown as Incoming.
   */
  stage: 2 | 3
  /**
   * Rebase only, on the side being rebased onto: how many of your own commits were already
   * replayed on top of it. The stage-2 version includes them.
   */
  replayed?: number
}

/** A merge, rebase, cherry-pick or revert that stopped and waits for the user. */
export interface OperationState {
  kind: OperationKind
  /** What you were working on: your branch, or in a rebase the commit of yours being replayed. */
  yours: ConflictSide | null
  /** What is being brought in: the merged branch or picked commit, or in a rebase the branch rebased onto. */
  incoming: ConflictSide | null
  /** Rebase only: the commit being replayed, counting from 1. */
  progress?: { current: number; total: number }
}

export interface DiffRequest {
  source: DiffSource
  file: ChangedFile
  hideWhitespace: boolean
}

export interface DiffResult {
  /** Raw unified diff text (may be only hunks for GitHub patches). */
  text: string
  binary: boolean
  tooLarge?: boolean
  /** Explanation shown instead of a diff, e.g. when GitHub omits a patch. */
  message?: string
}

// ---------------------------------------------------------------------------
// Messages

/** A file to commit; with `patch`, only those lines (selected in the diff) are committed. */
export interface CommitEntry {
  file: ChangedFile
  patch?: string
}

/** The "Current repository" list: the workspace's repositories, or a profile's. */
export interface RepoList {
  repos: RepoInfo[]
  current: RepoInfo
  /** The profile listed, or null for the workspace. */
  profile: string | null
  /** Every profile, for the selector. */
  profiles: string[]
}

export type WebviewToHost =
  | { type: 'ready' }
  | { type: 'switchRepo'; root: string }
  | { type: 'openRepoInNewTab'; root: string }
  /** Lists a profile's repositories (null: the workspace's) in "Current repository". */
  | { type: 'switchProfile'; profile: string | null }
  | { type: 'loadHistory'; skip: number; compare?: { branch: string; mode: BranchCompareMode } }
  | { type: 'loadBranches' }
  | { type: 'loadCommitFiles'; sha: string; oldestSha?: string }
  | { type: 'loadChanges' }
  | { type: 'loadStashFiles'; sha: string }
  | { type: 'loadDiff'; requestId: number; request: DiffRequest }
  /** Full text of a file, used to expand diff context. `ref` null reads the working tree. */
  | { type: 'loadFileContent'; requestId: number; ref: string | null; path: string }
  | { type: 'commit'; summary: string; description: string; entries: CommitEntry[] }
  | { type: 'discard'; files: ChangedFile[] }
  | { type: 'undoLastCommit' }
  | { type: 'checkoutPullRequest'; number: number }
  /** Reverts the lines in `patch` (a diff against HEAD) in the working tree. */
  | { type: 'discardLines'; path: string; patch: string; lineCount: number }
  | { type: 'loadBranchList' }
  | { type: 'checkoutBranch'; branch: BranchInfo }
  | { type: 'createBranch' }
  | { type: 'loadSyncStatus' }
  | { type: 'sync'; action: SyncAction }
  | { type: 'stashAndPull' }
  | { type: 'restoreStash' }
  | { type: 'discardStash' }
  /** `git add`s a conflicted file, refused while it still has conflict markers. */
  | { type: 'markResolved'; path: string }
  | { type: 'continueOperation' }
  /** Asks for confirmation first. */
  | { type: 'abortOperation' }
  | { type: 'loadPullRequests'; state: 'open' | 'closed'; page: number }
  | { type: 'loadPullRequest'; number: number }
  | { type: 'loadPullRequestCommitFiles'; number: number; sha: string }
  | { type: 'signInGitHub' }
  | { type: 'openDiffInEditor'; source: DiffSource; file: ChangedFile }
  | { type: 'openFile'; path: string }
  | { type: 'openTerminal' }
  | { type: 'openExternal'; url: string }
  | { type: 'copy'; text: string }

export type HostToWebview =
  | ({ type: 'init'; pageSize: number } & RepoList)
  | ({ type: 'repos' } & RepoList)
  | { type: 'history'; skip: number; commits: CommitSummary[]; hasMore: boolean; compareKey: string }
  | { type: 'branches'; branches: string[]; current: string | null }
  | { type: 'branchList'; branches: BranchInfo[] }
  | { type: 'syncStatus'; status: SyncStatus }
  /** The `desktopView.colors` setting changed. */
  | { type: 'palette'; palette: 'desktop' | 'theme' }
  /** Includes or excludes files from the next commit (from the file list's context menu). */
  | { type: 'setIncluded'; paths: string[]; include: boolean }
  /** A push/pull/fetch started (action) or finished (null). */
  | { type: 'syncing'; action: SyncAction | null }
  /** A sync or stash action failed; `canStash` offers to stash the changes and pull again. */
  | { type: 'operationFailed'; title: string; message: string; canStash: boolean }
  | { type: 'commitFiles'; sha: string; oldestSha?: string; files: ChangedFile[] }
  | { type: 'changes'; files: ChangedFile[]; operation: OperationState | null }
  | { type: 'stashFiles'; sha: string; files: ChangedFile[] }
  | { type: 'diff'; requestId: number; result: DiffResult }
  | { type: 'fileContent'; requestId: number; text: string | null }
  | { type: 'committed'; sha: string; summary: string; canUndo: boolean }
  | { type: 'undone'; summary: string; description: string }
  /** The commit form should be enabled again (the commit failed or finished). */
  | { type: 'commitDone' }
  | { type: 'pullRequests'; state: 'open' | 'closed'; page: number; items: PullRequestSummary[]; hasMore: boolean }
  | {
      type: 'pullRequest'
      number: number
      pr: PullRequestSummary
      commits: CommitSummary[]
      files: ChangedFile[]
    }
  | { type: 'pullRequestCommitFiles'; number: number; sha: string; files: ChangedFile[] }
  | { type: 'githubAuth'; signedIn: boolean }
  /** Local repository changed on disk (status/HEAD). */
  | { type: 'repoChanged'; headChanged: boolean; head: string | null }
  | { type: 'error'; scope: string; message: string; requestId?: number }
