import * as path from 'path'
import * as vscode from 'vscode'
import { ConflictLabels } from './conflict-editor'
import { GitHubClient } from './github'
import { getWorkingChanges } from './git'
import {
  checkoutPullRequestWithProgress,
  deleteBranchInteractive,
  DesktopViewPanel,
  discardChanges,
  gitErrorText,
  openDiffInEditor,
  openFileAtRevision,
  openWorkingFile,
  PanelDeps,
  RevisionScheme,
  revisionContentProvider,
  renameBranchInteractive,
  stashAllInteractive,
  ViewType,
} from './panel'
import { ChangedFile, DiffSource } from './protocol'
import { repositoryQualifiers } from './repo-names'
import { ProfileStore } from './profiles'
import { OpenRepositoryCommand, RepositoriesViewId, RepositoryNode, RepositoryTree } from './repo-tree'
import { RepoRegistry } from './repos'

/** Payload attached to list items through `data-vscode-context` in the webview. */
interface WebviewContextArgs {
  root?: string
  sha?: string
  url?: string
  path?: string
  diff?: string
  /** JSON array of the selected files (just the clicked one when a single row is selected). */
  files?: string
  number?: number
  branch?: string
}

export async function activate(context: vscode.ExtensionContext) {
  const repos = new RepoRegistry()
  const profiles = new ProfileStore(repos)
  const github = new GitHubClient(context)
  context.subscriptions.push(repos, profiles)
  const deps: PanelDeps = { extensionUri: context.extensionUri, repos, profiles, github }

  // Register the serializer before anything async so restored tabs are not lost.
  let ready: Promise<void> | undefined
  const whenReady = () => (ready ??= repos.initialize())
  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer(ViewType, {
      async deserializeWebviewPanel(panel, state) {
        await whenReady()
        await DesktopViewPanel.revive(deps, panel, state as { root?: string; profile?: string | null } | undefined)
      },
    })
  )
  await whenReady()

  const pickRepository = async (): Promise<string | undefined> => {
    await repos.rescan()
    const roots = repos.roots
    if (roots.length === 0) {
      void vscode.window.showInformationMessage('Desktop View: no git repositories found in this workspace.')
      return undefined
    }
    if (roots.length === 1) {
      return roots[0]
    }
    const active = repos.activeRoot
    const qualifiers = repositoryQualifiers(roots)
    const items = roots.map(root => ({
      label: repos.displayName(root),
      description: [qualifiers.get(root), root === active ? 'active editor' : undefined].filter(Boolean).join(' · ') || undefined,
      detail: root,
      root,
    }))
    items.sort((a, b) => (a.root === active ? -1 : b.root === active ? 1 : 0))
    const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Select a repository to open' })
    return picked?.root
  }

  const command = (id: string, fn: (...args: any[]) => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, fn))

  command('desktopView.open', async () => {
    const root = await pickRepository()
    if (root) {
      DesktopViewPanel.open(deps, root)
    }
  })
  command('desktopView.openCurrent', async () => {
    const root = repos.activeRoot ?? (await pickRepository())
    if (root) {
      DesktopViewPanel.open(deps, root)
    }
  })
  command('desktopView.openScmRepository', (sourceControl?: { rootUri?: vscode.Uri }) => {
    const root = sourceControl?.rootUri?.fsPath ?? repos.activeRoot
    if (root) {
      DesktopViewPanel.open(deps, root)
    }
  })
  command('desktopView.signInGitHub', () => github.refreshSession(true))

  // Activity bar icon. A container can't run a command by itself: it must show a view.
  const repositoryTree = new RepositoryTree(repos, profiles)
  const repositoryView = vscode.window.createTreeView(RepositoriesViewId, {
    treeDataProvider: repositoryTree,
    // Drag repositories to reorder a profile, or onto another profile to add them.
    dragAndDropController: repositoryTree,
    canSelectMany: true,
  })
  context.subscriptions.push(
    repositoryTree,
    repositoryView,
    repositoryView.onDidChangeVisibility(e => e.visible && void repos.rescan())
  )
  command('desktopView.refreshRepositories', async () => {
    await repos.rescan()
    profiles.rescan()
    repositoryTree.refresh()
  })
  command(OpenRepositoryCommand, (root: string, profile: string | null) => DesktopViewPanel.open(deps, root, profile ?? null))

  // Profiles: named sets of repositories from anywhere, kept in the user settings.
  command('desktopView.newProfile', async () => {
    const name = await profiles.createInteractive()
    if (name) {
      // Reveal the new profile so its repositories are in view.
      await repositoryView.reveal({ kind: 'scope', profile: name }, { expand: true }).then(undefined, () => undefined)
    }
  })
  const groupWorkspaceByFolder = (group: boolean) =>
    vscode.workspace.getConfiguration('desktopView').update('groupWorkspaceByFolder', group, vscode.ConfigurationTarget.Global)
  command('desktopView.groupWorkspaceByFolder', () => groupWorkspaceByFolder(true))
  command('desktopView.listWorkspace', () => groupWorkspaceByFolder(false))
  const onProfile = (fn: (name: string) => unknown) => (node?: RepositoryNode) =>
    node?.kind === 'scope' && node.profile !== null ? fn(node.profile) : undefined
  command('desktopView.profile.add', onProfile(name => profiles.addInteractive(name)))
  command('desktopView.profile.rename', onProfile(name => profiles.renameInteractive(name)))
  command('desktopView.profile.delete', onProfile(name => profiles.deleteInteractive(name)))
  command('desktopView.profile.removeFolder', onProfile(name => profiles.removeFolderInteractive(name)))
  const repoRoot = (node?: RepositoryNode) => (node?.kind === 'repo' ? node.root : undefined)
  command('desktopView.repository.setAlias', (node?: RepositoryNode) => repoRoot(node) && profiles.setAliasInteractive(repoRoot(node)!))
  command('desktopView.repository.removeAlias', (node?: RepositoryNode) => repoRoot(node) && profiles.removeAlias(repoRoot(node)!))
  command('desktopView.ctx.stashAll', async (a: WebviewContextArgs) => {
    if (a.root && (await stashAllInteractive(a.root))) {
      DesktopViewPanel.refresh(a.root)
    }
  })
  command('desktopView.ctx.setAlias', (a: WebviewContextArgs) => a.root && profiles.setAliasInteractive(a.root))
  command('desktopView.ctx.removeAlias', (a: WebviewContextArgs) => a.root && profiles.removeAlias(a.root))
  const moveBy = (delta: -1 | 1) => (node?: RepositoryNode) =>
    node?.kind === 'repo' && node.profile !== null ? profiles.moveBy(node.profile, node.root, delta) : undefined
  command('desktopView.profile.moveUp', moveBy(-1))
  command('desktopView.profile.moveDown', moveBy(1))
  command('desktopView.profile.remove', (node?: RepositoryNode) => {
    if (node?.kind === 'folder') {
      return profiles.remove(node.profile, 'folders', node.entry)
    }
    if (node?.kind === 'repo' && node.profile !== null) {
      return profiles.removeRepository(node.profile, node.root)
    }
  })

  // Context menu entries contributed to `webview/context`.
  command('desktopView.ctx.copySha', (a: WebviewContextArgs) => a.sha && vscode.env.clipboard.writeText(a.sha))
  const contextFiles = (a: WebviewContextArgs): ChangedFile[] => (a.files ? JSON.parse(a.files) : [])
  const contextPaths = (a: WebviewContextArgs): string[] => (a.files ? contextFiles(a).map(f => f.path) : a.path ? [a.path] : [])
  command('desktopView.ctx.copyPath', (a: WebviewContextArgs) => {
    const paths = a.root ? contextPaths(a).map(p => path.join(a.root!, p)) : []
    return paths.length > 0 && vscode.env.clipboard.writeText(paths.join('\n'))
  })
  command('desktopView.ctx.copyRelativePath', (a: WebviewContextArgs) => {
    const paths = contextPaths(a)
    return paths.length > 0 && vscode.env.clipboard.writeText(paths.join('\n'))
  })
  command('desktopView.ctx.openCommitOnGitHub', (a: WebviewContextArgs) => a.url && vscode.env.openExternal(vscode.Uri.parse(a.url)))
  command('desktopView.ctx.openPullRequestOnGitHub', (a: WebviewContextArgs) => a.url && vscode.env.openExternal(vscode.Uri.parse(a.url)))
  command('desktopView.ctx.openFile', (a: WebviewContextArgs) => {
    if (a.root && a.path) {
      return openWorkingFile(a.root, a.path)
    }
  })
  command('desktopView.ctx.openFileAtRevision', async (a: WebviewContextArgs) => {
    if (a.root && a.diff) {
      const { source, file } = JSON.parse(a.diff) as { source: DiffSource; file: ChangedFile }
      try {
        await openFileAtRevision(deps, a.root, source, file)
      } catch (e) {
        void vscode.window.showErrorMessage(gitErrorText(e))
      }
    }
  })
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(RevisionScheme, revisionContentProvider))
  command('desktopView.ctx.revealInExplorer', (a: WebviewContextArgs) => {
    if (a.root && a.path) {
      return vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(path.join(a.root, a.path)))
    }
  })
  command('desktopView.ctx.openDiffInEditor', (a: WebviewContextArgs) => {
    if (a.root && a.diff) {
      const { source, file } = JSON.parse(a.diff) as { source: DiffSource; file: ChangedFile }
      return openDiffInEditor(deps, a.root, source, file)
    }
  })

  command('desktopView.ctx.discard', async (a: WebviewContextArgs) => {
    if (a.root && a.diff) {
      const { file } = JSON.parse(a.diff) as { file: ChangedFile }
      await discardChanges(a.root, [file])
    }
  })
  command('desktopView.ctx.discardSelected', async (a: WebviewContextArgs) => {
    if (a.root) {
      await discardChanges(a.root, contextFiles(a))
    }
  })
  const setIncluded = (include: boolean) => (a: WebviewContextArgs) => {
    if (a.root) {
      DesktopViewPanel.setIncluded(a.root, contextFiles(a).map(f => f.path), include)
    }
  }
  command('desktopView.ctx.includeSelected', setIncluded(true))
  command('desktopView.ctx.excludeSelected', setIncluded(false))
  command('desktopView.ctx.discardAll', async (a: WebviewContextArgs) => {
    if (a.root) {
      await discardChanges(a.root, await getWorkingChanges(a.root))
    }
  })
  command('desktopView.ctx.checkoutPullRequest', async (a: WebviewContextArgs) => {
    if (a.root && a.number !== undefined) {
      try {
        await checkoutPullRequestWithProgress(deps, a.root, a.number)
      } catch (e) {
        void vscode.window.showErrorMessage(gitErrorText(e))
      }
    }
  })
  const branchCommand = (id: string, fn: (root: string, branch: string) => Promise<boolean>) =>
    command(id, async (a: WebviewContextArgs) => {
      if (a.root && a.branch) {
        try {
          if (await fn(a.root, a.branch)) {
            await DesktopViewPanel.refreshBranches(a.root)
          }
        } catch (e) {
          void vscode.window.showErrorMessage(gitErrorText(e))
        }
      }
    })
  branchCommand('desktopView.ctx.renameBranch', renameBranchInteractive)
  branchCommand('desktopView.ctx.deleteBranch', deleteBranchInteractive)
  command('desktopView.ctx.copyBranchName', (a: WebviewContextArgs) => a.branch && vscode.env.clipboard.writeText(a.branch))

  // Names the sides of conflict blocks in the editor (branch, commit, your work) instead of Current / Incoming.
  context.subscriptions.push(new ConflictLabels(repos, context))

  // Status bar shortcut, like the "current repository" button in GitHub Desktop.
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50)
  status.text = '$(git-commit) Desktop View'
  status.tooltip = 'Open the repository in Desktop View (Ctrl+Alt+H)'
  status.command = 'desktopView.openCurrent'
  const updateStatus = () => (repos.roots.length > 0 ? status.show() : status.hide())
  updateStatus()
  context.subscriptions.push(status, repos.onDidChangeRepos(updateStatus))
}

export function deactivate() {}
