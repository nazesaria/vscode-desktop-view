import * as os from 'os'
import * as path from 'path'
import * as vscode from 'vscode'
import {
  addEntries,
  collapseHome,
  createProfile,
  deleteProfile,
  expandHome,
  parseProfiles,
  Profile,
  moveEntries,
  ProfileEntryKind,
  parseAliases,
  removeEntry,
  renameProfile,
  serializeProfiles,
  setAlias,
  sortByOrder,
  validateProfileName,
} from './profile-config'
import { findRepositories, isRepositoryRoot, normalizeRoot, RepoRegistry } from './repos'

export interface ResolvedRepository {
  /** As stored in the setting, e.g. `~/Dropbox/GLA_TS/core`. */
  entry: string
  root: string
  /** Not a repository on this machine (not cloned here, or moved). */
  missing: boolean
}

export interface ResolvedFolder {
  entry: string
  path: string
  missing: boolean
  /** Repositories found in it, less the ones excluded. */
  roots: string[]
}

export interface ResolvedProfile {
  name: string
  repositories: ResolvedRepository[]
  folders: ResolvedFolder[]
  /** Every repository of the profile that exists here, once (unordered: see ProfileStore.roots). */
  roots: string[]
}

const home = os.homedir()
const byName = (a: string, b: string) => path.basename(a).localeCompare(path.basename(b)) || a.localeCompare(b)

/**
 * Profiles: named sets of repositories kept in the user's settings
 * (`desktopView.profiles`), so they are the same in every workspace.
 */
export class ProfileStore implements vscode.Disposable {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>()
  readonly onDidChange = this.onDidChangeEmitter.event
  private readonly disposables: vscode.Disposable[] = []
  private cache = new Map<string, Promise<ResolvedProfile>>()

  constructor(private readonly repos: RepoRegistry) {
    this.disposables.push(
      this.onDidChangeEmitter,
      vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('desktopView.profiles') || e.affectsConfiguration('desktopView.repositoryScanDepth')) {
          this.rescan()
        }
      })
    )
    void this.resolveAll()
  }

  get profiles(): Profile[] {
    return parseProfiles(vscode.workspace.getConfiguration('desktopView').get('profiles'))
  }

  get names(): string[] {
    return this.profiles.map(p => p.name)
  }

  has(name: string): boolean {
    return this.profiles.some(p => p.name === name)
  }

  /** Forgets the scanned folders, to pick up repositories cloned since. */
  rescan() {
    this.cache.clear()
    void this.resolveAll()
    this.onDidChangeEmitter.fire()
  }

  resolve(name: string): Promise<ResolvedProfile> | undefined {
    const profile = this.profiles.find(p => p.name === name)
    if (!profile) {
      return undefined
    }
    let resolved = this.cache.get(name)
    if (!resolved) {
      resolved = this.resolveProfile(profile)
      this.cache.set(name, resolved)
    }
    return resolved
  }

  /** The profile's repositories in the user's order, then the others by displayed name (alias or folder). */
  async roots(name: string): Promise<string[]> {
    const resolved = await this.resolve(name)
    const profile = this.profiles.find(p => p.name === name)
    if (!resolved || !profile) {
      return []
    }
    const rank = new Map(profile.order.map((entry, i) => [normalizeRoot(expandHome(entry, home)), i]))
    return sortByOrder(resolved.roots, root => rank.get(root), root => this.repos.displayName(root))
  }

  /** Moves repositories in front of `before` (null: to the end), saving the whole order. */
  async move(name: string, moving: string[], before: string | null) {
    const current = await this.roots(name)
    const order = moveEntries(current, moving, before)
    if (order.join('\n') !== current.join('\n')) {
      await this.write(profiles => profiles.map(p => (p.name === name ? { ...p, order: order.map(r => collapseHome(r, home)) } : p)))
    }
  }

  /** Move Up (-1) / Move Down (+1). */
  async moveBy(name: string, root: string, delta: -1 | 1) {
    const current = await this.roots(name)
    const i = current.indexOf(root)
    if (i < 0 || i + delta < 0 || i + delta >= current.length) {
      return
    }
    await this.move(name, [root], delta < 0 ? current[i - 1] : current[i + 2] ?? null)
  }

  /** Adds repositories by path, e.g. dropped from another profile or the workspace. */
  async addRepositories(name: string, roots: string[]) {
    await this.write(profiles => addEntries(profiles, name, 'repositories', roots.map(r => collapseHome(r, home))))
  }

  private async resolveProfile(profile: Profile): Promise<ResolvedProfile> {
    const repositories = await Promise.all(
      profile.repositories.map(async entry => {
        const root = normalizeRoot(expandHome(entry, home))
        return { entry, root, missing: !(await isRepositoryRoot(root)) }
      })
    )
    const { depth, ignored } = this.repos.scanOptions()
    const excluded = new Set(profile.exclude.map(e => normalizeRoot(expandHome(e, home))))
    const folders = await Promise.all(
      profile.folders.map(async entry => {
        const folder = normalizeRoot(expandHome(entry, home))
        const found = new Set<string>()
        if (await isRepositoryRoot(folder)) {
          found.add(folder)
        }
        await findRepositories(folder, depth, ignored, found)
        const missing = found.size === 0 && !(await vscode.workspace.fs.stat(vscode.Uri.file(folder)).then(() => true, () => false))
        return { entry, path: folder, missing, roots: [...found].filter(r => !excluded.has(r)) }
      })
    )
    const roots = new Set([...repositories.filter(r => !r.missing).map(r => r.root), ...folders.flatMap(f => f.roots)])
    return { name: profile.name, repositories, folders, roots: [...roots] }
  }

  /** Resolves every profile, so the editor knows their repositories (conflict labels). */
  private async resolveAll() {
    const all = await Promise.all(this.names.map(name => this.roots(name)))
    this.repos.setProfileRoots([...new Set(all.flat())])
  }

  private async write(change: (profiles: Profile[]) => Profile[]) {
    const config = vscode.workspace.getConfiguration('desktopView')
    await config.update('profiles', serializeProfiles(change(this.profiles)), vscode.ConfigurationTarget.Global)
  }

  // -------------------------------------------------------------------------
  // Interactive commands

  /** Asks for a name, creates the profile and goes on to add repositories. Returns its name. */
  async createInteractive(): Promise<string | undefined> {
    const name = await vscode.window.showInputBox({
      title: 'New Profile',
      prompt: 'A profile lists repositories from anywhere, in every workspace.',
      placeHolder: 'Profile name',
      validateInput: value => validateProfileName(this.profiles, value),
    })
    if (!name) {
      return undefined
    }
    await this.write(profiles => createProfile(profiles, name))
    await this.addInteractive(name.trim())
    return name.trim()
  }

  async addInteractive(name: string) {
    const profile = this.profiles.find(p => p.name === name)
    if (!profile) {
      return
    }
    const current = new Set(profile.repositories.map(e => normalizeRoot(expandHome(e, home))))
    const workspace = this.repos.roots.filter(r => !current.has(r))
    const choice = await vscode.window.showQuickPick(
      [
        {
          id: 'workspace',
          label: '$(repo) Repositories of this workspace…',
          description: workspace.length === 0 ? 'all already in the profile' : `${workspace.length} available`,
        },
        {
          id: 'repositories',
          label: '$(folder-opened) Choose repositories on disk…',
          detail: 'Select repository folders (Ctrl/Shift+click for several), or a folder that holds them to pick from a list.',
        },
        {
          id: 'folder',
          label: '$(search) Choose a folder to scan for repositories…',
          detail: 'Repositories cloned into it later show up on their own.',
        },
      ],
      { title: `Add to "${name}"` }
    )
    if (choice?.id === 'workspace') {
      const picked = await vscode.window.showQuickPick(
        workspace.map(root => ({ label: path.basename(root), description: collapseHome(root, home), root })),
        { title: `Add to "${name}"`, canPickMany: true, placeHolder: 'Select the repositories to add' }
      )
      if (picked?.length) {
        await this.write(profiles => addEntries(profiles, name, 'repositories', picked.map(p => collapseHome(p.root, home))))
      }
    } else if (choice?.id === 'repositories') {
      const uris = await vscode.window.showOpenDialog({
        title: `Add repositories to "${name}"`,
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: true,
        openLabel: 'Add to Profile',
      })
      if (!uris?.length) {
        return
      }
      const repositories: string[] = []
      const parents: string[] = []
      for (const uri of uris) {
        const folder = normalizeRoot(uri.fsPath)
        ;((await isRepositoryRoot(folder)) ? repositories : parents).push(folder)
      }
      // Folders that are not repositories themselves: offer the repositories inside them.
      if (parents.length > 0) {
        const { depth, ignored } = this.repos.scanOptions()
        const found = new Set<string>()
        await Promise.all(parents.map(p => findRepositories(p, Math.max(depth, 1), ignored, found)))
        const candidates = [...found].filter(r => !current.has(r) && !repositories.includes(r)).sort(byName)
        if (candidates.length === 0) {
          void vscode.window.showInformationMessage(`No repositories found in ${parents.map(p => collapseHome(p, home)).join(', ')}.`)
        } else {
          const picked = await vscode.window.showQuickPick(
            candidates.map(root => ({ label: path.basename(root), description: collapseHome(root, home), root })),
            { title: `Add to "${name}"`, canPickMany: true, placeHolder: 'Select the repositories to add (the checkbox at the top selects all)' }
          )
          picked?.forEach(p => repositories.push(p.root))
        }
      }
      if (repositories.length > 0) {
        await this.write(profiles => addEntries(profiles, name, 'repositories', repositories.map(r => collapseHome(r, home))))
      }
    } else if (choice?.id === 'folder') {
      const uris = await vscode.window.showOpenDialog({
        title: `Folder to scan for "${name}"`,
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: true,
        openLabel: 'Scan for Repositories',
      })
      if (uris?.length) {
        await this.write(profiles => addEntries(profiles, name, 'folders', uris.map(u => collapseHome(normalizeRoot(u.fsPath), home))))
      }
    }
  }

  async renameInteractive(name: string): Promise<string | undefined> {
    const to = await vscode.window.showInputBox({
      title: `Rename "${name}"`,
      value: name,
      validateInput: value => validateProfileName(this.profiles, value, name),
    })
    if (!to || to.trim() === name) {
      return undefined
    }
    await this.write(profiles => renameProfile(profiles, name, to))
    return to.trim()
  }

  async deleteInteractive(name: string): Promise<boolean> {
    const choice = await vscode.window.showWarningMessage(
      `Delete the profile "${name}"?`,
      { modal: true, detail: 'Only the list is deleted; the repositories stay where they are.' },
      'Delete Profile'
    )
    if (choice !== 'Delete Profile') {
      return false
    }
    await this.write(profiles => deleteProfile(profiles, name))
    return true
  }

  /** Asks for the name shown instead of the repository's folder name; empty removes it. */
  async setAliasInteractive(root: string) {
    const current = this.repos.aliasOf(root)
    const alias = await vscode.window.showInputBox({
      title: `Alias for ${collapseHome(root, home)}`,
      prompt: 'Shown instead of the folder name, in every workspace. Leave empty to remove it.',
      value: current ?? path.basename(root),
    })
    if (alias === undefined) {
      return
    }
    await this.writeAlias(root, alias.trim() === path.basename(root) ? '' : alias)
  }

  async removeAlias(root: string) {
    await this.writeAlias(root, '')
  }

  private async writeAlias(root: string, alias: string) {
    const config = vscode.workspace.getConfiguration('desktopView')
    let aliases = parseAliases(config.get('repositoryAliases'))
    // Drop any other spelling of the same path (absolute vs ~) first.
    for (const entry of Object.keys(aliases)) {
      if (normalizeRoot(expandHome(entry, home)) === root) {
        aliases = setAlias(aliases, entry, undefined)
      }
    }
    aliases = setAlias(aliases, collapseHome(root, home), alias)
    await config.update('repositoryAliases', aliases, vscode.ConfigurationTarget.Global)
  }

  /**
   * Takes a repository out of the profile: its own entry, and if a scanned folder
   * also finds it, an exclusion so the next scan does not bring it back.
   */
  async removeRepository(name: string, root: string) {
    const profile = this.profiles.find(p => p.name === name)
    const resolved = await this.resolve(name)
    if (!profile || !resolved) {
      return
    }
    const entries = resolved.repositories.filter(r => r.root === root).map(r => r.entry)
    const inFolder = resolved.folders.some(f => f.roots.includes(root))
    await this.write(profiles => {
      let next = profiles
      for (const entry of entries) {
        next = removeEntry(next, name, 'repositories', entry)
      }
      next = next.map(p =>
        p.name === name ? { ...p, order: p.order.filter(e => normalizeRoot(expandHome(e, home)) !== root) } : p
      )
      return inFolder ? addEntries(next, name, 'exclude', [collapseHome(root, home)]) : next
    })
  }

  async remove(name: string, kind: ProfileEntryKind, entry: string) {
    await this.write(profiles => removeEntry(profiles, name, kind, entry))
  }

  /** Stops scanning a folder: its repositories leave the profile (unless also added by themselves). */
  async removeFolderInteractive(name: string) {
    const profile = this.profiles.find(p => p.name === name)
    if (!profile || profile.folders.length === 0) {
      void vscode.window.showInformationMessage(`"${name}" has no scanned folders.`)
      return
    }
    const resolved = await this.resolve(name)
    const picked = await vscode.window.showQuickPick(
      profile.folders.map(entry => {
        const folder = resolved?.folders.find(f => f.entry === entry)
        return {
          label: entry,
          description: folder?.missing ? 'not found on this machine' : `${folder?.roots.length ?? 0} repositories`,
          entry,
        }
      }),
      { title: `Remove scanned folders from "${name}"`, canPickMany: true, placeHolder: 'Select the folders to stop scanning' }
    )
    if (!picked?.length) {
      return
    }
    await this.write(profiles => {
      let next = profiles
      for (const p of picked) {
        next = removeEntry(next, name, 'folders', p.entry)
      }
      // Exclusions only filter scanned folders: with none left, they are dead weight.
      if (picked.length === profile.folders.length) {
        for (const e of profile.exclude) {
          next = removeEntry(next, name, 'exclude', e)
        }
      }
      return next
    })
  }

  dispose() {
    this.disposables.forEach(d => d.dispose())
  }
}
