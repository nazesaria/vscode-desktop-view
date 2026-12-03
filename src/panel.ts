import { FSWatcher, watch } from 'fs'
import * as path from 'path'
import * as vscode from 'vscode'
import {
  abortOperation,
  absoluteGitDir,
  canUndoLastCommit,
  checkoutBranch,
  checkoutPullRequest,
  commitBase,
  commitChanges,
  commitExists,
  continueOperation,
  createBranch,
  deleteBranch,
  discardPatch,
  EmptyTreeSha,
  Fetcher,
  getBranches,
  getCommitDiff,
  getCommitFiles,
  getCurrentBranch,
  getFileContent,
  getHeadSha,
  getHistory,
  getOperation,
  dropPullStash,
  getSyncStatus,
  isBlockedByLocalChanges,
  restorePullStash,
  stashForPull,
  getWorkingChanges,
  getWorkingDiff,
  git,
  listBranches,
  markResolved,
  mergeBase,
  stageResolvedConflicts,
  stashAllChanges,
  findPullStash,
  getStashDiff,
  getStashFiles,
  stashFileRef,
  renameBranch,
  restoreToHead,
  undoLastCommit,
  validateBranchName,
} from './git'
import { GitHubClient } from './github'
import {
  ChangedFile,
  DiffSource,
  HostToWebview,
  OperationKind,
  RepoInfo,
  RepoList,
  SyncAction,
  SyncStatus,
  WebviewToHost,
} from './protocol'
import { ProfileStore } from './profiles'
import { repositoryQualifiers } from './repo-names'
import { RepoRegistry } from './repos'

export const ViewType = 'desktopView'

export interface PanelDeps {
  extensionUri: vscode.Uri
  repos: RepoRegistry
  profiles: ProfileStore
  github: GitHubClient
}

interface PersistedState {
  root?: string
  profile?: string | null
}

/** One editor tab showing one repository. */
export class DesktopViewPanel implements vscode.Disposable {
  private static readonly panels = new Set<DesktopViewPanel>()

  /** Opens `root`'s tab, listing `profile`'s repositories (null: the workspace's) in its dropdown. */
  static open(deps: PanelDeps, root: string, profile: string | null = null) {
    const existing = [...DesktopViewPanel.panels].find(p => p.root === root)
    if (existing) {
      if (existing.profile !== profile) {
        existing.profile = profile
        void existing.sendRepos()
      }
      existing.panel.reveal()
      return
    }
    const panel = vscode.window.createWebviewPanel(ViewType, deps.repos.displayName(root), vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      // Ctrl+F inside the tab.
      enableFindWidget: true,
      localResourceRoots: [vscode.Uri.joinPath(deps.extensionUri, 'dist')],
    })
    new DesktopViewPanel(panel, deps, root, profile)
  }

  static async revive(deps: PanelDeps, panel: vscode.WebviewPanel, state: PersistedState | undefined) {
    const profile = state?.profile && deps.profiles.has(state.profile) ? state.profile : null
    const known = profile ? await deps.profiles.roots(profile) : deps.repos.roots
    const root = state?.root && known.includes(state.root) ? state.root : deps.repos.activeRoot
    if (!root) {
      panel.webview.html = '<body>No git repository in this workspace.</body>'
      return
    }
    new DesktopViewPanel(panel, deps, root, profile)
  }

  /** Sends a fresh branch list to the panels showing `root`, after a rename or delete. */
  static async refreshBranches(root: string) {
    for (const panel of DesktopViewPanel.panels) {
      if (panel.root === root) {
        panel.post({ type: 'branchList', branches: await listBranches(root) })
      }
    }
  }

  /** Reloads the changes, stash bar and history of the panels showing `root`. */
  static refresh(root: string) {
    for (const panel of DesktopViewPanel.panels) {
      if (panel.root === root) {
        panel.scheduleRefresh()
      }
    }
  }

  static setIncluded(root: string, paths: string[], include: boolean) {
    for (const panel of DesktopViewPanel.panels) {
      if (panel.root === root) {
        panel.post({ type: 'setIncluded', paths, include })
      }
    }
  }

  private readonly disposables: vscode.Disposable[] = []
  private lastHead: string | null | undefined
  private lastBranch: string | null | undefined
  private refreshTimer: NodeJS.Timeout | undefined
  private gitDirWatchers: FSWatcher[] = []

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly deps: PanelDeps,
    private root: string,
    private profile: string | null = null
  ) {
    DesktopViewPanel.panels.add(this)
    panel.iconPath = vscode.Uri.joinPath(deps.extensionUri, 'dist', 'icon.svg')
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(deps.extensionUri, 'dist')],
    }
    panel.webview.html = this.renderHtml()
    this.updateTitle()

    this.disposables.push(
      panel.onDidDispose(() => this.dispose()),
      panel.webview.onDidReceiveMessage((m: WebviewToHost) => this.handle(m)),
      deps.repos.onDidChangeRepos(() => this.sendRepos()),
      deps.profiles.onDidChange(() => this.sendRepos()),
      deps.repos.onDidChangeRepoState(root => {
        if (root === this.root) {
          this.scheduleRefresh()
        }
      }),
      // Saving a conflicted file without markers resolves it: refresh so Continue unlocks.
      vscode.workspace.onDidSaveTextDocument(doc => {
        if (doc.uri.scheme === 'file' && doc.uri.fsPath.startsWith(this.root + path.sep)) {
          this.scheduleRefresh()
        }
      }),
      panel.onDidChangeViewState(e => {
        if (e.webviewPanel.visible) {
          this.scheduleRefresh()
        }
      }),
      deps.github.onDidChangeAuth(signedIn => this.post({ type: 'githubAuth', signedIn })),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('desktopView.colors')) {
          this.post({ type: 'palette', palette: this.config().palette })
        }
      })
    )
    void this.watchGitDir()
  }

  /**
   * The git extension holds back its change events while the window is unfocused
   * or busy, so a commit made from a terminal could take long to show up. Every
   * commit, checkout, reset, pull, push and fetch writes under .git/logs (or
   * FETCH_HEAD); the index is left out, since our own `git status` rewrites it.
   */
  private async watchGitDir() {
    this.gitDirWatchers.forEach(w => w.close())
    this.gitDirWatchers = []
    const root = this.root
    let gitDir: string
    try {
      gitDir = await absoluteGitDir(root)
    } catch {
      return
    }
    if (root !== this.root || !DesktopViewPanel.panels.has(this)) {
      return
    }
    const add = (dir: string, recursive: boolean, filter?: (name: string) => boolean) => {
      try {
        const watcher = watch(dir, { recursive }, (_event, name) => {
          if (!filter || (name && filter(name.toString()))) {
            this.scheduleRefresh()
          }
        })
        watcher.on('error', () => watcher.close())
        this.gitDirWatchers.push(watcher)
        return true
      } catch {
        return false
      }
    }
    const logs = path.join(gitDir, 'logs')
    // Recursive watching needs Node 20 on Linux; without it, HEAD's own log still covers commits.
    if (!add(logs, true)) {
      add(logs, false)
    }
    // Starting, finishing or stepping through a merge, rebase, cherry-pick or revert.
    add(gitDir, false, name => GitDirStateFiles.has(name))
  }

  get repositoryRoot() {
    return this.root
  }

  private displayName() {
    const alias = this.deps.repos.aliasOf(this.root)
    if (alias) {
      return alias
    }
    const qualifier = repositoryQualifiers(this.deps.repos.roots).get(this.root)
    return qualifier ? `${path.basename(this.root)} (${qualifier})` : path.basename(this.root)
  }

  private updateTitle() {
    this.panel.title = this.displayName()
  }

  private post(message: HostToWebview) {
    void this.panel.webview.postMessage(message)
  }

  private scheduleRefresh() {
    clearTimeout(this.refreshTimer)
    this.refreshTimer = setTimeout(async () => {
      const [head, branch] = await Promise.all([getHeadSha(this.root), getCurrentBranch(this.root)])
      const headChanged = head !== this.lastHead
      // Switching to a branch at the same commit changes the branch but not HEAD's sha.
      const branchChanged = branch !== this.lastBranch
      this.lastHead = head
      this.lastBranch = branch
      this.post({ type: 'repoChanged', headChanged, head })
      if (headChanged || branchChanged) {
        await this.sendRepos()
      }
      await this.sendSyncStatus()
    }, 400)
  }

  /** Runs a push/pull/fetch, showing a failure in the panel's banner. */
  private async syncTask(action: SyncAction, task: () => Promise<unknown>) {
    this.post({ type: 'syncing', action })
    try {
      await task()
    } catch (e) {
      const message = gitErrorText(e)
      this.post({
        type: 'operationFailed',
        title: `${action[0].toUpperCase()}${action.slice(1)} failed`,
        message,
        canStash: action === 'pull' && isBlockedByLocalChanges(message),
      })
    } finally {
      this.post({ type: 'syncing', action: null })
      await this.sendSyncStatus()
      this.scheduleRefresh()
    }
  }

  private async sendSyncStatus() {
    this.post({ type: 'syncStatus', status: await getSyncStatus(this.root) })
  }

  private async rememberHead() {
    ;[this.lastHead, this.lastBranch] = await Promise.all([getHeadSha(this.root), getCurrentBranch(this.root)])
  }

  private async sendRepos() {
    this.post({ type: 'repos', ...(await this.repoList()) })
    this.updateTitle()
  }

  /** The workspace's repositories, or the profile's when the tab lists one. */
  private async repoList(): Promise<RepoList> {
    if (this.profile !== null && !this.deps.profiles.has(this.profile)) {
      this.profile = null // Deleted or renamed meanwhile.
    }
    const repos =
      this.profile === null
        ? await this.deps.repos.describeAll()
        : await this.deps.repos.describeMany(await this.deps.profiles.roots(this.profile))
    const current = repos.find(r => r.root === this.root) ?? (await this.currentRepo())
    return { repos, current, profile: this.profile, profiles: this.deps.profiles.names }
  }

  private async currentRepo(): Promise<RepoInfo> {
    return this.deps.repos.describe(this.root)
  }

  private config() {
    const c = vscode.workspace.getConfiguration('desktopView')
    return {
      pageSize: Math.max(10, c.get<number>('historyPageSize', 100)),
      context: Math.max(0, c.get<number>('diffContextLines', 3)),
      palette: c.get<'desktop' | 'theme'>('colors', 'desktop'),
    }
  }

  private async handle(message: WebviewToHost) {
    try {
      await this.dispatch(message)
    } catch (e) {
      const requestId = message.type === 'loadDiff' ? message.requestId : undefined
      this.post({
        type: 'error',
        scope: message.type,
        message: gitErrorText(e),
        requestId,
      })
    }
  }

  private async dispatch(message: WebviewToHost) {
    const root = this.root
    switch (message.type) {
      case 'ready': {
        void this.deps.repos.rescan()
        await this.rememberHead()
        const list = await this.repoList()
        this.post({ type: 'init', ...list, pageSize: this.config().pageSize })
        await this.sendSyncStatus()
        if (list.current.github) {
          await this.deps.github.refreshSession(false)
        }
        this.post({ type: 'githubAuth', signedIn: this.deps.github.signedIn })
        return
      }
      case 'switchRepo': {
        const other = [...DesktopViewPanel.panels].find(p => p !== this && p.root === message.root)
        if (other) {
          other.panel.reveal()
          return
        }
        this.root = message.root
        void this.watchGitDir()
        await this.rememberHead()
        this.updateTitle()
        this.post({ type: 'init', ...(await this.repoList()), pageSize: this.config().pageSize })
        await this.sendSyncStatus()
        return
      }
      case 'openRepoInNewTab':
        DesktopViewPanel.open(this.deps, message.root, this.profile)
        return
      case 'switchProfile':
        this.profile = message.profile
        await this.sendRepos()
        return
      case 'loadHistory': {
        const { pageSize } = this.config()
        const { commits, hasMore } = await getHistory(root, message.skip, pageSize, message.compare)
        const compareKey = message.compare ? `${message.compare.mode}:${message.compare.branch}` : ''
        this.post({ type: 'history', skip: message.skip, commits, hasMore, compareKey })
        return
      }
      case 'loadBranches': {
        const [branches, current] = await Promise.all([getBranches(root), this.currentRepo()])
        this.post({ type: 'branches', branches, current: current.branch })
        return
      }
      case 'loadCommitFiles': {
        const files = await getCommitFiles(root, message.sha, message.oldestSha)
        this.post({ type: 'commitFiles', sha: message.sha, oldestSha: message.oldestSha, files })
        return
      }
      case 'loadChanges': {
        const [files, operation] = await Promise.all([getWorkingChanges(root), getOperation(root)])
        this.post({ type: 'changes', files, operation })
        return
      }
      case 'loadStashFiles': {
        const files = await getStashFiles(root, message.sha)
        this.post({ type: 'stashFiles', sha: message.sha, files })
        return
      }
      case 'loadDiff': {
        const { source, file, hideWhitespace } = message.request
        const { context } = this.config()
        let result
        if (source.kind === 'commit') {
          result = await getCommitDiff(root, source.sha, file, context, hideWhitespace, source.oldestSha)
        } else if (source.kind === 'working') {
          result = await getWorkingDiff(root, file, context, hideWhitespace)
        } else if (source.kind === 'stash') {
          result = await getStashDiff(root, source.sha, file, context, hideWhitespace)
        } else {
          // The webview renders pull request diffs straight from the GitHub patch.
          throw new Error('Pull request diffs are not loaded through git')
        }
        this.post({ type: 'diff', requestId: message.requestId, result })
        return
      }
      case 'loadPullRequests': {
        const repo = await this.currentRepo()
        if (!repo.github) {
          this.post({ type: 'pullRequests', state: message.state, page: message.page, items: [], hasMore: false })
          return
        }
        const { items, hasMore } = await this.deps.github.listPullRequests(repo.github, message.state, message.page)
        this.post({ type: 'pullRequests', state: message.state, page: message.page, items, hasMore })
        return
      }
      case 'loadPullRequest': {
        const repo = await this.currentRepo()
        if (!repo.github) {
          return
        }
        const { pr, commits, files } = await this.deps.github.getPullRequest(repo.github, message.number)
        this.post({ type: 'pullRequest', number: message.number, pr, commits, files })
        return
      }
      case 'loadPullRequestCommitFiles': {
        const repo = await this.currentRepo()
        if (!repo.github) {
          return
        }
        const files = await this.deps.github.getCommitFiles(repo.github, message.sha)
        this.post({ type: 'pullRequestCommitFiles', number: message.number, sha: message.sha, files })
        return
      }
      case 'signInGitHub': {
        await this.deps.github.refreshSession(true)
        return
      }
      case 'loadFileContent': {
        let text: string | null = null
        try {
          text = await getFileContent(root, message.ref, message.path)
        } catch {
          // Not available locally (e.g. a pull request that was never fetched).
          const repo = await this.currentRepo()
          if (repo.github && message.ref) {
            text = await this.deps.github.getFileContent(repo.github, message.ref, message.path)
          }
        }
        this.post({ type: 'fileContent', requestId: message.requestId, text })
        return
      }
      case 'commit': {
        try {
          const text = message.description.trim()
            ? `${message.summary.trim()}\n\n${message.description.trim()}\n`
            : `${message.summary.trim()}\n`
          const sha = await commitChanges(root, text, message.entries)
          this.post({ type: 'committed', sha, summary: message.summary.trim(), canUndo: await canUndoLastCommit(root) })
        } finally {
          this.post({ type: 'commitDone' })
          this.scheduleRefresh()
        }
        return
      }
      case 'undoLastCommit': {
        const { summary, description } = await undoLastCommit(root)
        this.post({ type: 'undone', summary, description })
        this.scheduleRefresh()
        return
      }
      case 'discard':
        if (await discardChanges(root, message.files)) {
          this.scheduleRefresh()
        }
        return
      case 'checkoutPullRequest':
        await checkoutPullRequestWithProgress(this.deps, root, message.number)
        this.scheduleRefresh()
        return
      case 'discardLines':
        if (await discardLines(root, message.path, message.patch, message.lineCount)) {
          this.scheduleRefresh()
        }
        return
      case 'loadBranchList':
        this.post({ type: 'branchList', branches: await listBranches(root) })
        return
      case 'checkoutBranch':
        await checkoutBranch(root, message.branch)
        this.scheduleRefresh()
        return
      case 'createBranch':
        if (await createBranchInteractive(root)) {
          this.scheduleRefresh()
        }
        return
      case 'loadSyncStatus':
        await this.sendSyncStatus()
        return
      case 'sync':
        await this.syncTask(message.action, async () => runSync(this.deps, root, message.action, await getSyncStatus(root)))
        return
      case 'stashAndPull':
        await this.syncTask('pull', async () => {
          await stashForPull(root)
          await runSync(this.deps, root, 'pull', await getSyncStatus(root))
        })
        return
      case 'restoreStash':
        try {
          await restorePullStash(root)
        } catch (e) {
          this.post({ type: 'operationFailed', title: 'Could not restore the stashed changes', message: gitErrorText(e), canStash: false })
        }
        await this.sendSyncStatus()
        this.scheduleRefresh()
        return
      case 'discardStash': {
        const choice = await vscode.window.showWarningMessage(
          'Discard the stashed changes?',
          { modal: true, detail: 'They cannot be recovered from Desktop View afterwards.' },
          'Discard Stash'
        )
        if (choice === 'Discard Stash') {
          await dropPullStash(root)
          await this.sendSyncStatus()
        }
        return
      }
      case 'markResolved':
        try {
          await markResolved(root, message.path)
        } catch (e) {
          void vscode.window.showWarningMessage(gitErrorText(e))
        }
        this.scheduleRefresh()
        return
      case 'continueOperation': {
        const operation = await getOperation(root)
        if (!operation) {
          this.scheduleRefresh()
          return
        }
        try {
          await stageResolvedConflicts(root)
          await continueOperation(root, operation.kind)
        } catch (e) {
          // A rebase that stops on the next commit's conflicts is not a failure: the banner shows them.
          const next = await getOperation(root)
          const conflicted = next !== null && (await getWorkingChanges(root)).some(f => f.status === 'conflicted')
          if (!conflicted) {
            this.post({
              type: 'operationFailed',
              title: `Could not continue the ${operation.kind}`,
              message: gitErrorText(e),
              canStash: false,
            })
          }
        } finally {
          this.scheduleRefresh()
        }
        return
      }
      case 'abortOperation': {
        const operation = await getOperation(root)
        if (operation && (await confirmAbort(operation.kind))) {
          await abortOperation(root, operation.kind)
        }
        this.scheduleRefresh()
        return
      }
      case 'openDiffInEditor':
        await openDiffInEditor(this.deps, root, message.source, message.file)
        return
      case 'openFile':
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path.join(root, message.path)))
        return
      case 'openTerminal':
        openTerminal(root, this.displayName())
        return
      case 'openExternal':
        await vscode.env.openExternal(vscode.Uri.parse(message.url))
        return
      case 'copy':
        await vscode.env.clipboard.writeText(message.text)
        vscode.window.setStatusBarMessage('Copied to clipboard', 2000)
        return
    }
  }

  private renderHtml(): string {
    const webview = this.panel.webview
    const dist = vscode.Uri.joinPath(this.deps.extensionUri, 'dist')
    const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.js'))
    const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.css'))
    const codicons = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'codicon.css'))
    const nonce = makeNonce()
    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} https: data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ')
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${codicons}" rel="stylesheet">
<link href="${style}" rel="stylesheet">
</head>
<body data-palette="${this.config().palette}" data-vscode-context='{"preventDefaultContextMenuItems": true}'>
<div id="root"></div>
<script nonce="${nonce}">window.__DESKTOP_VIEW_LOCALE__ = ${JSON.stringify(vscode.env.language)};</script>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`
  }

  dispose() {
    DesktopViewPanel.panels.delete(this)
    clearTimeout(this.refreshTimer)
    this.gitDirWatchers.forEach(w => w.close())
    this.gitDirWatchers = []
    this.disposables.forEach(d => d.dispose())
    this.disposables.length = 0
  }
}

function makeNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  let nonce = ''
  for (let i = 0; i < 32; i++) {
    nonce += chars[Math.floor(Math.random() * chars.length)]
  }
  return nonce
}

/** Opens the file's change in VS Code's native diff editor. */
export async function openDiffInEditor(deps: PanelDeps, root: string, source: DiffSource, file: ChangedFile) {
  const newUri = vscode.Uri.file(path.join(root, file.path))
  const oldUri = vscode.Uri.file(path.join(root, file.oldPath ?? file.path))
  const gitUri = (uri: vscode.Uri, ref: string) => deps.repos.toGitUri(uri, ref)
  const title = (suffix: string) => `${path.basename(file.path)} (${suffix})`

  let left: vscode.Uri | undefined
  let right: vscode.Uri | undefined
  let label: string

  if (source.kind === 'working') {
    left = file.status === 'untracked' || file.status === 'added' ? gitUri(oldUri, EmptyTreeSha) : gitUri(oldUri, 'HEAD')
    right = newUri
    label = title('Working Tree')
  } else if (source.kind === 'stash') {
    const head = stashFileRef(source.sha, file)
    const base = await commitBase(root, head)
    left = gitUri(oldUri, file.status === 'untracked' ? EmptyTreeSha : base)
    right = gitUri(newUri, file.status === 'deleted' ? EmptyTreeSha : head)
    label = title('Stashed Changes')
  } else {
    let base: string | null
    let head: string
    if (source.kind === 'commit' || source.kind === 'prCommit') {
      head = source.sha
      if (!(await commitExists(root, head))) {
        void vscode.window.showWarningMessage(
          `Commit ${head.slice(0, 7)} is not available locally. Fetch it first to open it in the editor.`
        )
        return
      }
      base = await commitBase(root, source.kind === 'commit' ? source.oldestSha ?? head : head)
      label = title(source.kind === 'commit' && source.oldestSha ? `${source.oldestSha.slice(0, 7)}..${head.slice(0, 7)}` : head.slice(0, 7))
    } else {
      const repo = await deps.repos.describe(root)
      if (!repo.github) {
        return
      }
      const { pr } = await deps.github.getPullRequest(repo.github, source.number)
      head = pr.headSha
      if (!(await commitExists(root, head))) {
        void vscode.window.showWarningMessage(
          `The head of PR #${pr.number} is not available locally. Run "git fetch origin pull/${pr.number}/head" to open it in the editor.`
        )
        return
      }
      base = null
      for (const ref of [`upstream/${pr.baseRef}`, `origin/${pr.baseRef}`, pr.baseRef]) {
        base = await mergeBase(root, ref, head)
        if (base) {
          break
        }
      }
      label = title(`#${pr.number}`)
    }
    if (!base) {
      void vscode.window.showWarningMessage('Could not find the base commit for this diff.')
      return
    }
    left = gitUri(oldUri, file.status === 'added' ? EmptyTreeSha : base)
    right = gitUri(newUri, file.status === 'deleted' ? EmptyTreeSha : head)
  }

  if (!left || !right) {
    void vscode.window.showWarningMessage('The built-in Git extension is required to open diffs in the editor.')
    return
  }
  await vscode.commands.executeCommand('vscode.diff', left, right, label, { preview: true })
}

/** Opens the working tree copy of a file, if it exists. */
export async function openWorkingFile(root: string, filePath: string) {
  const uri = vscode.Uri.file(path.join(root, filePath))
  try {
    await vscode.workspace.fs.stat(uri)
  } catch {
    void vscode.window.showWarningMessage(
      `${filePath} does not exist in the working tree. Use "Open File at This Version" instead.`
    )
    return
  }
  await vscode.commands.executeCommand('vscode.open', uri)
}

/** Read-only documents for file versions that only exist on GitHub. */
export const RevisionScheme = 'desktop-view-revision'
const revisionContents = new Map<string, string>()
export const revisionContentProvider: vscode.TextDocumentContentProvider = {
  provideTextDocumentContent: uri => revisionContents.get(uri.toString()) ?? '',
}
let revisionNonce = 0

/** A read-only document with `text`, shown as `label/filePath` (the extension still picks the language). */
export function revisionTextUri(label: string, filePath: string, text: string): vscode.Uri {
  // A fresh query each time: VS Code keeps documents by URI and would otherwise show stale text.
  const uri = vscode.Uri.from({ scheme: RevisionScheme, path: `/${label}/${filePath}`, query: String(++revisionNonce) })
  revisionContents.set(uri.toString(), text)
  return uri
}

/** Opens a file as it is in a commit or pull request (read-only). */
export async function openFileAtRevision(deps: PanelDeps, root: string, source: DiffSource, file: ChangedFile) {
  let ref: string
  if (source.kind === 'working') {
    return openWorkingFile(root, file.path)
  } else if (source.kind === 'pr') {
    const repo = await deps.repos.describe(root)
    if (!repo.github) {
      return
    }
    ref = (await deps.github.getPullRequest(repo.github, source.number)).pr.headSha
  } else if (source.kind === 'stash') {
    ref = stashFileRef(source.sha, file)
  } else {
    ref = source.sha
  }
  const short = ref.slice(0, 7)
  const local = vscode.Uri.file(path.join(root, file.path))
  if (await commitExists(root, ref)) {
    const uri = deps.repos.toGitUri(local, ref)
    if (uri) {
      await vscode.commands.executeCommand('vscode.open', uri, { preview: true }, `${path.basename(file.path)} (${short})`)
      return
    }
  }
  // Not fetched locally: read it from GitHub.
  const repo = await deps.repos.describe(root)
  const text = repo.github ? await deps.github.getFileContent(repo.github, ref, file.path) : null
  if (text === null) {
    void vscode.window.showWarningMessage(`Could not load ${file.path} at ${short} (binary, too large or not available).`)
    return
  }
  // The file name stays last in the path so VS Code picks the language from it.
  const uri = vscode.Uri.from({ scheme: RevisionScheme, path: `/${short}/${file.path}` })
  revisionContents.set(uri.toString(), text)
  const doc = await vscode.workspace.openTextDocument(uri)
  await vscode.window.showTextDocument(doc, { preview: true })
}

/**
 * Discards local changes after confirmation. Current contents go to the trash
 * first (like GitHub Desktop), so a mistaken discard can be recovered.
 * Returns whether anything was discarded.
 */
export async function discardChanges(root: string, files: ReadonlyArray<ChangedFile>): Promise<boolean> {
  const discardable = files.filter(f => f.status !== 'conflicted')
  if (discardable.length === 0) {
    void vscode.window.showWarningMessage('Conflicted files cannot be discarded here. Resolve the conflict first.')
    return false
  }
  const names = discardable.map(f => f.path)
  const detail =
    (names.length <= 10 ? names.join('\n') : `${names.slice(0, 10).join('\n')}\n…and ${names.length - 10} more`) +
    '\n\nThe current contents will be moved to the trash.'
  const choice = await vscode.window.showWarningMessage(
    discardable.length === 1
      ? `Discard all changes to ${path.basename(discardable[0].path)}?`
      : `Discard changes to ${discardable.length} files?`,
    { modal: true, detail },
    'Discard Changes'
  )
  if (choice !== 'Discard Changes') {
    return false
  }

  const trashed: ChangedFile[] = []
  try {
    for (const file of discardable) {
      if (file.status !== 'deleted') {
        await vscode.workspace.fs.delete(vscode.Uri.file(path.join(root, file.path)), { useTrash: true })
      }
      trashed.push(file)
    }
  } finally {
    // Even after a failure, restore what was already trashed so tracked files don't look deleted.
    await restoreToHead(root, trashed)
  }
  return true
}

/** Files directly in the git dir whose creation or removal should refresh the panel. */
const GitDirStateFiles = new Set([
  'HEAD',
  'FETCH_HEAD',
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'REBASE_HEAD',
  'rebase-merge',
  'rebase-apply',
])

const AbortDetail: Record<OperationKind, string> = {
  merge: 'The branch and the files go back to how they were before the merge.',
  rebase: 'The branch goes back to how it was before the rebase, including the commits already replayed.',
  'cherry-pick': 'The branch and the files go back to how they were before the cherry-pick.',
  revert: 'The branch and the files go back to how they were before the revert.',
}

async function confirmAbort(kind: OperationKind): Promise<boolean> {
  const choice = await vscode.window.showWarningMessage(
    `Abort the ${kind}?`,
    { modal: true, detail: `${AbortDetail[kind]} Conflicts resolved so far are lost.` },
    'Abort'
  )
  return choice === 'Abort'
}

/** Errors from VS Code's git API carry git's output in `stderr`. */
export function gitErrorText(e: unknown): string {
  const stderr = (e as { stderr?: unknown })?.stderr
  if (typeof stderr === 'string' && stderr.trim()) {
    return stderr.trim()
  }
  return e instanceof Error ? e.message : String(e)
}

/** Fetches through VS Code's git extension when available, so its credential prompts and GitHub sign-in apply. */
function fetcher(deps: PanelDeps, root: string): Fetcher | undefined {
  const repo = deps.repos.repository(root)
  return repo ? (remote, refspec) => repo.fetch({ remote, ref: refspec }) : undefined
}

/** Runs the push/pull button's action. */
export async function runSync(deps: PanelDeps, root: string, action: SyncAction, status: SyncStatus) {
  const { remote, branch } = status
  if (!remote) {
    throw new Error('This repository has no remote to sync with.')
  }
  const repo = deps.repos.repository(root)
  switch (action) {
    case 'fetch':
      return repo ? repo.fetch({ remote }) : git(root, ['fetch', '--quiet', remote])
    case 'pull':
      return repo ? repo.pull() : git(root, ['pull', '--quiet'])
    case 'push':
      return repo ? repo.push() : git(root, ['push', '--quiet'])
    case 'publish':
      if (!branch) {
        throw new Error('Check out a branch before publishing.')
      }
      return repo ? repo.push(remote, branch, true) : git(root, ['push', '--quiet', '--set-upstream', remote, branch])
  }
}

const terminals = new Map<string, vscode.Terminal>()

/** VS Code's integrated terminal in the repository folder, reusing the one opened before. */
export function openTerminal(root: string, name: string) {
  let terminal = terminals.get(root)
  if (!terminal || terminal.exitStatus !== undefined || !vscode.window.terminals.includes(terminal)) {
    terminal = vscode.window.createTerminal({ name, cwd: root })
    terminals.set(root, terminal)
  }
  terminal.show()
}

/**
 * "Stash All Changes", like GitHub Desktop: one stash per branch, restored or discarded
 * from the Changes tab. Replacing the branch's previous one is confirmed first.
 */
export async function stashAllInteractive(root: string): Promise<boolean> {
  if (await getOperation(root)) {
    void vscode.window.showWarningMessage('Finish or abort the merge or rebase in progress before stashing.')
    return false
  }
  const previous = await findPullStash(root)
  if (previous) {
    const choice = await vscode.window.showWarningMessage(
      'Overwrite the stashed changes?',
      {
        modal: true,
        detail: `${previous.branch} already has stashed changes. Only one stash per branch is kept: the current changes replace it, and the old ones are lost.`,
      },
      'Overwrite'
    )
    if (choice !== 'Overwrite') {
      return false
    }
  }
  try {
    await stashAllChanges(root)
  } catch (e) {
    void vscode.window.showErrorMessage(gitErrorText(e))
    return false
  }
  return true
}

/** Reverts the selected lines of a file after confirmation. Returns whether it did. */
export async function discardLines(root: string, filePath: string, patch: string, lineCount: number): Promise<boolean> {
  const choice = await vscode.window.showWarningMessage(
    `Discard ${lineCount === 1 ? 'the selected line' : `${lineCount} selected lines`} in ${path.basename(filePath)}?`,
    { modal: true, detail: 'The lines go back to their committed version. This cannot be undone here.' },
    'Discard Lines'
  )
  if (choice !== 'Discard Lines') {
    return false
  }
  await discardPatch(root, patch)
  return true
}

/** Branch names cannot contain spaces; GitHub Desktop turns them into dashes as you type. */
function sanitizeBranchName(name: string): string {
  return name.trim().replace(/\s+/g, '-')
}

export async function createBranchInteractive(root: string): Promise<boolean> {
  const current = await getCurrentBranch(root)
  const input = await vscode.window.showInputBox({
    title: 'Create a branch',
    prompt: current ? `The branch starts from "${current}". Uncommitted changes come along.` : undefined,
    placeHolder: 'Branch name',
    validateInput: async value => {
      if (!value.trim()) {
        return null
      }
      const name = sanitizeBranchName(value)
      const error = await validateBranchName(root, name)
      if (error) {
        return error
      }
      return name !== value ? { message: `Will be created as ${name}`, severity: vscode.InputBoxValidationSeverity.Info } : null
    },
  })
  const name = input === undefined ? '' : sanitizeBranchName(input)
  if (!name) {
    return false
  }
  const error = await validateBranchName(root, name)
  if (error) {
    throw new Error(error)
  }
  await createBranch(root, name)
  return true
}

export async function renameBranchInteractive(root: string, branch: string): Promise<boolean> {
  const input = await vscode.window.showInputBox({
    title: `Rename branch ${branch}`,
    value: branch,
    validateInput: async value => {
      const name = sanitizeBranchName(value)
      return name === branch ? null : validateBranchName(root, name)
    },
  })
  const name = input === undefined ? '' : sanitizeBranchName(input)
  if (!name || name === branch) {
    return false
  }
  await renameBranch(root, branch, name)
  return true
}

/** Deletes a local branch, asking again before throwing away unmerged commits. */
export async function deleteBranchInteractive(root: string, branch: string): Promise<boolean> {
  const choice = await vscode.window.showWarningMessage(
    `Delete branch ${branch}?`,
    { modal: true, detail: 'Only the local branch is deleted; the remote branch, if any, is kept.' },
    'Delete'
  )
  if (choice !== 'Delete') {
    return false
  }
  try {
    await deleteBranch(root, branch, false)
  } catch (e) {
    if (!/not fully merged/.test(gitErrorText(e))) {
      throw e
    }
    const force = await vscode.window.showWarningMessage(
      `${branch} has commits that are not merged into the current branch or its upstream.`,
      { modal: true, detail: 'Deleting it may lose those commits.' },
      'Delete Anyway'
    )
    if (force !== 'Delete Anyway') {
      return false
    }
    await deleteBranch(root, branch, true)
  }
  return true
}

export async function checkoutPullRequestWithProgress(deps: PanelDeps, root: string, number: number) {
  const repo = await deps.repos.describe(root)
  if (!repo.github) {
    return
  }
  const { pr } = await deps.github.getPullRequest(repo.github, number)
  const branch = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Checking out pull request #${number}…` },
    () =>
      checkoutPullRequest(
        root,
        repo.github!.remote ?? 'origin',
        { number, headBranch: pr.headBranch, fromFork: pr.fromFork },
        fetcher(deps, root)
      )
  )
  vscode.window.setStatusBarMessage(`Checked out ${branch}`, 4000)
}
