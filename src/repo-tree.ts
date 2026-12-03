import * as os from 'os'
import * as path from 'path'
import * as vscode from 'vscode'
import { getCurrentBranch } from './git'
import { collapseHome } from './profile-config'
import { ProfileStore } from './profiles'
import { repositoryQualifiers } from './repo-names'
import { RepoRegistry } from './repos'

export const RepositoriesViewId = 'desktopView.repositories'
export const OpenRepositoryCommand = 'desktopView.openRepository'
/** `application/vnd.code.tree.<view id in lower case>`, as VS Code requires for drags inside a tree. */
const DragMimeType = 'application/vnd.code.tree.desktopview.repositories'

/** null is the workspace. */
type Scope = string | null

export type RepositoryNode =
  | { kind: 'scope'; profile: Scope }
  /** Only for a scanned folder that is not on this machine: its repositories are listed on their own. */
  | { kind: 'folder'; profile: string; entry: string; path: string }
  /** Workspace repositories sharing a parent folder, with `desktopView.groupWorkspaceByFolder`. */
  | { kind: 'group'; profile: null; path: string }
  | {
      kind: 'repo'
      root: string
      profile: Scope
      /** Not a repository on this machine (a profile entry not cloned here). */
      missing?: boolean
      /** Repositories shown next to it, to tell same-named ones apart. */
      siblings: string[]
    }

/**
 * Repository list behind the activity bar icon; clicking one opens its tab.
 * With profiles, the workspace's repositories and each profile's are grouped.
 */
export class RepositoryTree
  implements vscode.TreeDataProvider<RepositoryNode>, vscode.TreeDragAndDropController<RepositoryNode>, vscode.Disposable
{
  readonly dragMimeTypes = [DragMimeType]
  readonly dropMimeTypes = [DragMimeType]

  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<void>()
  readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event
  private readonly disposables: vscode.Disposable[]
  private branches = new Map<string, string | null>()
  private refreshTimer: NodeJS.Timeout | undefined

  constructor(
    private readonly repos: RepoRegistry,
    private readonly profiles: ProfileStore
  ) {
    this.disposables = [
      repos.onDidChangeRepos(() => this.refresh()),
      // Fires on every status change, in bursts; only the branch is shown.
      repos.onDidChangeRepoState(() => this.refresh()),
      profiles.onDidChange(() => this.refresh()),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('desktopView.groupWorkspaceByFolder')) {
          this.refresh()
        }
      }),
    ]
  }

  refresh() {
    clearTimeout(this.refreshTimer)
    this.refreshTimer = setTimeout(() => this.onDidChangeTreeDataEmitter.fire(), 300)
  }

  private async withBranches(roots: string[]) {
    const branches = await Promise.all(roots.map(async root => [root, await getCurrentBranch(root)] as const))
    branches.forEach(([root, branch]) => this.branches.set(root, branch))
  }

  private repoNodes(roots: string[], profile: Scope): RepositoryNode[] {
    return roots.map(root => ({ kind: 'repo', root, profile, siblings: roots }))
  }

  private get groupByFolder(): boolean {
    return vscode.workspace.getConfiguration('desktopView').get<boolean>('groupWorkspaceByFolder', false)
  }

  /** Parent folders holding more than one workspace repository, with those repositories. */
  private workspaceGroups(): Map<string, string[]> {
    const byParent = new Map<string, string[]>()
    for (const root of this.repos.roots) {
      const parent = path.dirname(root)
      byParent.set(parent, [...(byParent.get(parent) ?? []), root])
    }
    return new Map([...byParent].filter(([, roots]) => roots.length > 1).sort(([a], [b]) => a.localeCompare(b)))
  }

  /** The folder's name, with its parent's when another group has the same name. */
  private groupLabel(folder: string): string {
    const name = path.basename(folder)
    const repeated = [...this.workspaceGroups().keys()].some(other => other !== folder && path.basename(other) === name)
    return repeated ? `${path.basename(path.dirname(folder))}/${name}` : name
  }

  private async workspaceChildren(): Promise<RepositoryNode[]> {
    const roots = this.repos.roots
    await this.withBranches(roots)
    if (!this.groupByFolder) {
      return this.repoNodes(roots, null)
    }
    const groups = this.workspaceGroups()
    const grouped = new Set([...groups.values()].flat())
    return [
      ...[...groups.keys()].map(parent => ({ kind: 'group' as const, profile: null, path: parent })),
      ...roots.filter(root => !grouped.has(root)).map(root => ({ kind: 'repo' as const, root, profile: null, siblings: roots })),
    ]
  }

  async getChildren(element?: RepositoryNode): Promise<RepositoryNode[]> {
    if (!element) {
      const names = this.profiles.names
      if (names.length === 0) {
        return this.workspaceChildren()
      }
      return [{ kind: 'scope', profile: null }, ...names.map(profile => ({ kind: 'scope' as const, profile }))]
    }
    if (element.kind === 'group') {
      const roots = this.workspaceGroups().get(element.path) ?? []
      await this.withBranches(roots)
      return this.repoNodes(roots, null)
    }
    if (element.kind !== 'scope') {
      return []
    }
    if (element.profile === null) {
      return this.workspaceChildren()
    }
    const profile = element.profile
    const resolved = await this.profiles.resolve(profile)
    if (!resolved) {
      return []
    }
    // The repositories added one by one and the ones found in scanned folders, as one list.
    const roots = await this.profiles.roots(profile)
    await this.withBranches(roots)
    const missing = resolved.repositories.filter(r => r.missing).map(r => r.root)
    return [
      ...resolved.folders
        .filter(f => f.missing)
        .map(f => ({ kind: 'folder' as const, profile, entry: f.entry, path: f.path })),
      ...this.repoNodes(roots, profile),
      ...missing.map(root => ({ kind: 'repo' as const, root, profile, missing: true, siblings: [] })),
    ]
  }

  handleDrag(nodes: ReadonlyArray<RepositoryNode>, data: vscode.DataTransfer) {
    const repos = nodes.filter((n): n is Extract<RepositoryNode, { kind: 'repo' }> => n.kind === 'repo' && !n.missing)
    if (repos.length > 0) {
      data.set(DragMimeType, new vscode.DataTransferItem(repos))
    }
  }

  /**
   * Inside a profile, dropping on a repository puts the dragged ones in its place, and
   * dropping on the profile moves them to the end. Dropped on another profile, they are added to it.
   */
  async handleDrop(target: RepositoryNode | undefined, data: vscode.DataTransfer) {
    const dragged = data.get(DragMimeType)?.value as Extract<RepositoryNode, { kind: 'repo' }>[] | undefined
    const profile = target?.profile
    if (!dragged?.length || profile === null || profile === undefined) {
      return
    }
    const roots = dragged.map(n => n.root)
    const current = await this.profiles.roots(profile)
    const missing = roots.filter(r => !current.includes(r))
    if (missing.length > 0) {
      await this.profiles.addRepositories(profile, missing)
    }
    if (target?.kind === 'repo' && !roots.includes(target.root)) {
      // The tree can't draw an insertion line, only highlight the target: the dragged repositories
      // take its place. Dragged down, they go after it; dragged up (or from elsewhere), before it.
      const from = Math.min(...roots.map(r => current.indexOf(r)).filter(i => i >= 0))
      const to = current.indexOf(target.root)
      const before = from < to ? current.slice(to + 1).find(r => !roots.includes(r)) ?? null : target.root
      await this.profiles.move(profile, roots, before)
    } else if (target?.kind === 'scope' && missing.length < roots.length) {
      await this.profiles.move(profile, roots, null)
    }
  }

  getParent(node: RepositoryNode): RepositoryNode | undefined {
    if (node.kind === 'repo' && node.profile === null && this.groupByFolder) {
      const parent = path.dirname(node.root)
      if (this.workspaceGroups().has(parent)) {
        return { kind: 'group', profile: null, path: parent }
      }
    }
    return node.kind === 'scope' || this.profiles.names.length === 0 ? undefined : { kind: 'scope', profile: node.profile }
  }

  getTreeItem(node: RepositoryNode): vscode.TreeItem {
    if (node.kind === 'scope') {
      const item = new vscode.TreeItem(
        node.profile ?? 'Workspace',
        // The workspace is what this view showed before profiles: keep it open.
        node.profile === null ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed
      )
      item.id = `scope:${node.profile ?? ''}`
      item.iconPath = new vscode.ThemeIcon(node.profile === null ? 'root-folder' : 'layers')
      item.contextValue = node.profile === null ? 'desktopView.workspace' : 'desktopView.profile'
      item.tooltip = node.profile === null ? 'Repositories of this workspace' : `Profile "${node.profile}"`
      return item
    }
    if (node.kind === 'group') {
      const item = new vscode.TreeItem(this.groupLabel(node.path), vscode.TreeItemCollapsibleState.Expanded)
      item.id = `group:${node.path}`
      item.iconPath = vscode.ThemeIcon.Folder
      item.resourceUri = vscode.Uri.file(node.path)
      item.tooltip = collapseHome(node.path, os.homedir())
      item.contextValue = 'desktopView.workspaceFolder'
      return item
    }
    if (node.kind === 'folder') {
      const item = new vscode.TreeItem(path.basename(node.path))
      item.id = `folder:${node.profile}:${node.entry}`
      item.iconPath = new vscode.ThemeIcon('warning')
      item.description = 'scanned folder not found on this machine'
      item.tooltip = node.path
      item.contextValue = 'desktopView.profileFolder'
      return item
    }
    const alias = this.repos.aliasOf(node.root)
    const item = new vscode.TreeItem(alias ?? path.basename(node.root))
    item.id = `repo:${node.profile ?? ''}:${node.root}`
    item.tooltip = node.root
    if (node.missing) {
      item.iconPath = new vscode.ThemeIcon('warning')
      item.description = 'not found on this machine'
    } else {
      item.iconPath = new vscode.ThemeIcon('repo')
      item.description =
        [this.branches.get(node.root), alias ? undefined : repositoryQualifiers(node.siblings).get(node.root)].filter(Boolean).join(' · ') ||
        undefined
      item.command = { command: OpenRepositoryCommand, title: 'Open in Desktop View', arguments: [node.root, node.profile] }
    }
    // e.g. `desktopView.profileRepository.aliased`: menus match on the prefix.
    item.contextValue = `${node.profile !== null ? 'desktopView.profileRepository' : 'desktopView.repository'}${alias ? '.aliased' : ''}`
    return item
  }

  dispose() {
    clearTimeout(this.refreshTimer)
    this.disposables.forEach(d => d.dispose())
    this.onDidChangeTreeDataEmitter.dispose()
  }
}
