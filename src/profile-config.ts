// The `desktopView.profiles` setting. No vscode imports: tested with node:test.
import * as path from 'path'

/**
 * A named set of repositories, independent of the workspace. Paths are stored
 * with `~` for the home folder so the same profile works on other machines.
 */
export interface Profile {
  name: string
  /** Repository folders. */
  repositories: string[]
  /** Folders scanned for repositories, like the workspace folders are. */
  folders: string[]
  /** Repositories found in `folders` that the user removed from the profile. */
  exclude: string[]
  /** The order the user gave the repositories; the ones not in it follow, by name. */
  order: string[]
}

export type ProfileEntryKind = 'repositories' | 'folders' | 'exclude' | 'order'

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map(v => v.trim()) : []
}

/** Reads the setting as the user wrote it, skipping malformed entries and repeated names. */
export function parseProfiles(raw: unknown): Profile[] {
  const profiles: Profile[] = []
  for (const item of Array.isArray(raw) ? raw : []) {
    const name = typeof item?.name === 'string' ? item.name.trim() : ''
    if (!name || profiles.some(p => p.name === name)) {
      continue
    }
    profiles.push({
      name,
      repositories: unique(strings(item.repositories)),
      folders: unique(strings(item.folders)),
      exclude: unique(strings(item.exclude)),
      order: unique(strings(item.order)),
    })
  }
  return profiles
}

/** What is written back to settings.json: empty lists are left out. */
export function serializeProfiles(profiles: ReadonlyArray<Profile>): object[] {
  return profiles.map(p => ({
    name: p.name,
    ...(p.repositories.length > 0 ? { repositories: p.repositories } : {}),
    ...(p.folders.length > 0 ? { folders: p.folders } : {}),
    ...(p.exclude.length > 0 ? { exclude: p.exclude } : {}),
    ...(p.order.length > 0 ? { order: p.order } : {}),
  }))
}

function unique(values: string[]): string[] {
  return [...new Set(values)]
}

/** `~` and `~/x` (or `~\x`) become paths in `home`. */
export function expandHome(p: string, home: string): string {
  if (p === '~') {
    return home
  }
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(home, p.slice(2))
  }
  return p
}

/** A path inside `home` is stored as `~/…`, with forward slashes, so it moves between machines. */
export function collapseHome(p: string, home: string, pathApi: typeof path = path): string {
  const relative = pathApi.relative(home, p)
  if (relative === '') {
    return '~'
  }
  if (relative.startsWith('..') || pathApi.isAbsolute(relative)) {
    return p
  }
  return `~/${relative.split(pathApi.sep).join('/')}`
}

export function validateProfileName(profiles: ReadonlyArray<Profile>, name: string, renaming?: string): string | null {
  const trimmed = name.trim()
  if (!trimmed) {
    return 'Enter a name.'
  }
  if (profiles.some(p => p.name === trimmed && p.name !== renaming)) {
    return `There is already a profile named "${trimmed}".`
  }
  return null
}

export function createProfile(profiles: ReadonlyArray<Profile>, name: string): Profile[] {
  return [...profiles, { name: name.trim(), repositories: [], folders: [], exclude: [], order: [] }]
}

export function renameProfile(profiles: ReadonlyArray<Profile>, from: string, to: string): Profile[] {
  return profiles.map(p => (p.name === from ? { ...p, name: to.trim() } : p))
}

export function deleteProfile(profiles: ReadonlyArray<Profile>, name: string): Profile[] {
  return profiles.filter(p => p.name !== name)
}

/**
 * Adds stored-form paths, keeping the existing ones first and skipping repeats.
 * A repository added again is no longer excluded.
 */
export function addEntries(profiles: ReadonlyArray<Profile>, name: string, kind: ProfileEntryKind, entries: string[]): Profile[] {
  return profiles.map(p => {
    if (p.name !== name) {
      return p
    }
    const added = { ...p, [kind]: unique([...p[kind], ...entries]) }
    return kind === 'repositories' ? { ...added, exclude: p.exclude.filter(e => !entries.includes(e)) } : added
  })
}

export function removeEntry(profiles: ReadonlyArray<Profile>, name: string, kind: ProfileEntryKind, entry: string): Profile[] {
  return profiles.map(p => (p.name === name ? { ...p, [kind]: p[kind].filter(e => e !== entry) } : p))
}

// ---------------------------------------------------------------------------
// Repository aliases (`desktopView.repositoryAliases`): stored path → name shown instead of the folder's

export function parseAliases(raw: unknown): Record<string, string> {
  const aliases: Record<string, string> = {}
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [entry, alias] of Object.entries(raw)) {
      if (typeof alias === 'string' && alias.trim() && entry.trim()) {
        aliases[entry.trim()] = alias.trim()
      }
    }
  }
  return aliases
}

/** Sets or, with an empty alias, removes the alias of the repository stored as `entry`. */
export function setAlias(aliases: Readonly<Record<string, string>>, entry: string, alias: string | undefined): Record<string, string> {
  const next = { ...aliases }
  if (alias?.trim()) {
    next[entry] = alias.trim()
  } else {
    delete next[entry]
  }
  return next
}

// ---------------------------------------------------------------------------
// Order

/** Moves `moving` (kept in their current order) in front of `before`, or to the end when it is null. */
export function moveEntries(list: ReadonlyArray<string>, moving: ReadonlyArray<string>, before: string | null): string[] {
  if (before !== null && moving.includes(before)) {
    return [...list] // Dropped onto one of the moved entries.
  }
  const moved = list.filter(e => moving.includes(e))
  const rest = list.filter(e => !moving.includes(e))
  const index = before === null || !rest.includes(before) ? rest.length : rest.indexOf(before)
  return [...rest.slice(0, index), ...moved, ...rest.slice(index)]
}

/** Sorts by the user's order, then the rest by name (case-insensitive), as a stable fallback. */
export function sortByOrder<T>(items: ReadonlyArray<T>, rank: (item: T) => number | undefined, name: (item: T) => string): T[] {
  return [...items].sort((a, b) => {
    const ra = rank(a)
    const rb = rank(b)
    if (ra !== undefined || rb !== undefined) {
      return ra === undefined ? 1 : rb === undefined ? -1 : ra - rb
    }
    return name(a).localeCompare(name(b), undefined, { sensitivity: 'base' })
  })
}
