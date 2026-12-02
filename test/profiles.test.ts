import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import * as path from 'node:path'
import {
  addEntries,
  collapseHome,
  moveEntries,
  sortByOrder,
  parseAliases,
  setAlias,
  createProfile,
  deleteProfile,
  expandHome,
  parseProfiles,
  removeEntry,
  renameProfile,
  serializeProfiles,
  validateProfileName,
} from '../src/profile-config'

test('reads the setting, skipping malformed entries and repeated names', () => {
  const profiles = parseProfiles([
    { name: 'Wingeon', repositories: ['~/Dropbox/GLA_TS/core', '~/Dropbox/GLA_TS/core', 3, ''], folders: ['/works/wingeon'] },
    { name: ' Wingeon ', repositories: ['/other'] },
    { repositories: ['/no-name'] },
    'junk',
    { name: 'Empty' },
  ])
  assert.deepEqual(profiles, [
    { name: 'Wingeon', repositories: ['~/Dropbox/GLA_TS/core'], folders: ['/works/wingeon'], exclude: [], order: [] },
    { name: 'Empty', repositories: [], folders: [], exclude: [], order: [] },
  ])
  assert.deepEqual(parseProfiles(undefined), [])
  assert.deepEqual(parseProfiles({ name: 'not a list' }), [])
})

test('writes back without empty lists', () => {
  assert.deepEqual(serializeProfiles(parseProfiles([{ name: 'A', repositories: ['/r'] }, { name: 'B' }])), [
    { name: 'A', repositories: ['/r'] },
    { name: 'B' },
  ])
})

test('paths in the home folder are stored with ~ and expanded back', () => {
  const home = '/home/someone'
  assert.equal(collapseHome('/home/someone/Dropbox/GLA_TS/core', home, path.posix), '~/Dropbox/GLA_TS/core')
  assert.equal(collapseHome('/home/someone', home, path.posix), '~')
  assert.equal(collapseHome('/works/wingeon/luna', home, path.posix), '/works/wingeon/luna')
  assert.equal(collapseHome('/home/someone-else/x', home, path.posix), '/home/someone-else/x')
  assert.equal(collapseHome('C:\\Users\\me\\src\\core', 'C:\\Users\\me', path.win32), '~/src/core')

  assert.equal(expandHome('~/Dropbox/GLA_TS/core', home), path.join(home, 'Dropbox/GLA_TS/core'))
  assert.equal(expandHome('~', home), home)
  assert.equal(expandHome('/works/wingeon', home), '/works/wingeon')
  assert.equal(expandHome('~other/x', home), '~other/x')
})

test('create, rename, delete and edit entries', () => {
  let profiles = createProfile([], ' Wingeon ')
  assert.equal(validateProfileName(profiles, 'Wingeon'), 'There is already a profile named "Wingeon".')
  assert.equal(validateProfileName(profiles, 'Wingeon', 'Wingeon'), null, 'renaming to the same name is fine')
  assert.equal(validateProfileName(profiles, '  '), 'Enter a name.')

  profiles = addEntries(profiles, 'Wingeon', 'repositories', ['~/a', '~/b'])
  profiles = addEntries(profiles, 'Wingeon', 'repositories', ['~/b', '~/c'])
  profiles = addEntries(profiles, 'Wingeon', 'folders', ['/works/wingeon'])
  assert.deepEqual(profiles, [{ name: 'Wingeon', repositories: ['~/a', '~/b', '~/c'], folders: ['/works/wingeon'], exclude: [], order: [] }])

  // A repository removed from a scanned folder comes back when added again.
  profiles = addEntries(profiles, 'Wingeon', 'exclude', ['/works/wingeon/luna', '~/c'])
  profiles = addEntries(profiles, 'Wingeon', 'repositories', ['/works/wingeon/luna'])
  assert.deepEqual(profiles[0].exclude, ['~/c'])
  assert.deepEqual(serializeProfiles(profiles), [
    { name: 'Wingeon', repositories: ['~/a', '~/b', '~/c', '/works/wingeon/luna'], folders: ['/works/wingeon'], exclude: ['~/c'] },
  ])
  profiles = removeEntry(profiles, 'Wingeon', 'repositories', '/works/wingeon/luna')
  profiles = removeEntry(profiles, 'Wingeon', 'exclude', '~/c')

  profiles = removeEntry(profiles, 'Wingeon', 'repositories', '~/b')
  profiles = renameProfile(createProfile(profiles, 'Other'), 'Wingeon', 'GLA')
  assert.deepEqual(profiles.map(p => p.name), ['GLA', 'Other'])
  assert.deepEqual(profiles[0].repositories, ['~/a', '~/c'])
  assert.deepEqual(deleteProfile(profiles, 'GLA').map(p => p.name), ['Other'])
})

test('aliases: read leniently, set, replace and remove', () => {
  assert.deepEqual(parseAliases({ '~/a': ' Client ', '~/b': '', '~/c': 3, ' ': 'x' }), { '~/a': 'Client' })
  assert.deepEqual(parseAliases(['x']), {})
  let aliases = setAlias({}, '~/a', 'Client')
  aliases = setAlias(aliases, '~/b', '  Server ')
  assert.deepEqual(aliases, { '~/a': 'Client', '~/b': 'Server' })
  assert.deepEqual(setAlias(aliases, '~/a', ''), { '~/b': 'Server' })
  assert.deepEqual(setAlias(aliases, '~/a', undefined), { '~/b': 'Server' })
})

test('order: move entries and sort with the user order first', () => {
  const list = ['a', 'b', 'c', 'd']
  assert.deepEqual(moveEntries(list, ['d'], 'b'), ['a', 'd', 'b', 'c'])
  assert.deepEqual(moveEntries(list, ['a'], null), ['b', 'c', 'd', 'a'])
  assert.deepEqual(moveEntries(list, ['c', 'a'], 'b'), ['a', 'c', 'b', 'd'], 'moved entries keep their order')
  assert.deepEqual(moveEntries(list, ['b'], 'b'), list, 'onto itself: no change')
  assert.deepEqual(moveEntries(list, ['b'], 'gone'), ['a', 'c', 'd', 'b'])

  const order = ['z', 'x']
  const rank = (s: string) => (order.includes(s) ? order.indexOf(s) : undefined)
  assert.deepEqual(sortByOrder(['b', 'x', 'A', 'z', 'c'], rank, s => s), ['z', 'x', 'A', 'b', 'c'])
})
