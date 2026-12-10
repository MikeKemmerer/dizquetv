const assert = require('node:assert/strict')
const { EditHistory } = require('../web/vue/channel/edit-history')
const { draftForChannel, stageFollow, followConfig, editsForDraft, validateDraft } = require('../web/vue/channel/source-editor')
const { normalizeChannel, channelForSave } = require('../web/vue/channel')
const { encodeDraft, decodeDraft } = require('../web/vue/channel/draft-store')
const { randomUUID } = require('node:crypto')

const sample = () => ({
    number: 7, name: 'Synthetic history', startTime: new Date('2024-01-01T00:00:00Z'),
    programs: [{ title: 'Duplicate', duration: 1000 }, { title: 'Duplicate', duration: 2000 }],
    fillerCollections: [],
})
const channel = sample()
const history = new EditHistory(channel)
channel.fillerCollections.push({ id: 'none', weight: 300 })
channel.programs[0].start = new Date()
channel.programs[0].$index = 0
assert.equal(history.push(channel), false, 'Derived rendering state is not an edit')
channel.programs.reverse()
assert(history.push(channel, 'Reverse'))
channel.programs[0].duration = 3000
assert(history.push(channel, 'Duration'))
history.move(channel, true)
assert.equal(channel.programs[0].duration, 2000)
history.move(channel, true)
assert.equal(channel.programs[0].duration, 1000)
assert(channel.startTime instanceof Date)
assert.equal(channel.startTime.toISOString(), '2024-01-01T00:00:00.000Z')
history.move(channel, false)
assert.equal(channel.programs[0].duration, 2000)
channel.name = 'Replacement branch'
history.push(channel, 'Rename')
assert.equal(history.redo.length, 0)
for (let index = 0; index < 70; index++) { channel.name = `Edit ${index}`; history.push(channel) }
assert.equal(history.undo.length, 50)
const limited = new EditHistory(channel, { bytes: 1 })
channel.name = 'Too large'
limited.push(channel)
assert.equal(limited.undo.length, 0)

const followed = sample()
followed._sourceEditor = draftForChannel(followed)
const sourceHistory = new EditHistory(followed)
const connection = { _id: 'selected-record', name: 'Not an identity', uri: 'http://synthetic.invalid', accessToken: 'SYNTHETIC_SECRET' }
const config = followConfig({ type: 'show', key: '/library/metadata/42/children',
    icon: 'http://synthetic.invalid/?X-Plex-Token=SYNTHETIC_SECRET' }, connection, false)
assert.equal(config.connectionId, connection._id)
assert.equal(config.key, '42')
assert.equal(followConfig({ type: 'season', key: '/library/metadata/42' }, connection, false), null)
assert.equal(followConfig({ type: 'show', key: 'http://elsewhere.invalid/42' }, connection, false), null)
assert.equal(followConfig({ type: 'show', key: '/library/metadata/42' }, { name: connection.name }, false), null)
assert.equal(followConfig({ type: 'movie', key: '/library/sections/2/all' }, connection, true).mediaType, 'movie')
assert.equal(followConfig({ type: 'playlist', key: '/playlists/3/items', playlistType: 'audio' }, connection, false).mediaType, 'track')
assert.equal(followConfig({ type: 'collection', key: '/library/collections/4/children', collectionType: 'show' }, connection, false).mediaType, 'episode')
assert.equal(editsForDraft(followed._sourceEditor), undefined, 'Add once never creates source operations')
const id = randomUUID()
assert(stageFollow(followed._sourceEditor, config, id))
assert.equal(followed._sourceEditor.enabled, true, 'Explicit Follow is the only required opt-in')
assert.equal(followed._sourceEditor.recipe.sources[0].exhausted, 'repeat')
assert.equal(stageFollow(followed._sourceEditor, config), false, 'Repeated selection is idempotent')
assert.equal(stageFollow(followed._sourceEditor, { ...config, label: 'Renamed show' }), false, 'A renamed display label is not a new identity')
assert.equal(followConfig({ type: 'show', key: '/library/metadata/42', title: 'Nightwatch', accessToken: 'SYNTHETIC_SECRET' },
    connection, false).label, 'Nightwatch')
sourceHistory.push(followed, 'Follow source')
sourceHistory.move(followed, true)
assert.equal(editsForDraft(followed._sourceEditor), undefined)
sourceHistory.move(followed, false)
const encoded = encodeDraft(followed)
assert(!JSON.stringify(encoded).includes('SYNTHETIC_SECRET'))
const restored = decodeDraft(encoded.value)
assert.deepEqual(editsForDraft(restored._sourceEditor), editsForDraft(followed._sourceEditor))
const policy = restored._sourceEditor.recipe.sources[0]
policy.seasonsText = '1, 3, 0'
assert.deepEqual(editsForDraft(restored._sourceEditor).recipe.sources[0].seasons, [1, 3, 0])
policy.seasonsText = '1,,3'
assert(validateDraft(restored._sourceEditor)[`seasons-${id}`])
policy.seasonsText = '1'
restored._sourceEditor.recipe.timeZone = 'not/a/zone'
assert.throws(() => editsForDraft(restored._sourceEditor))
restored._sourceEditor.recipe.timeZone = 'America/New_York'
restored._sourceEditor.recipe.mode = 'time-slots'
restored._sourceEditor.recipe.slots = [{ minute: 90, sources: [id] }, { minute: 90, sources: [id] }]
assert(validateDraft(restored._sourceEditor)['slot-time-1'])
restored._sourceEditor.recipe.slots[1].minute = 150
assert.deepEqual(validateDraft(restored._sourceEditor), {})
restored._sourceEditor.recipe.mode = 'random-slots'
restored._sourceEditor.recipe.slots = [{ durationMs: 1800000, weight: 1, sources: [] }]
assert(validateDraft(restored._sourceEditor)['slot-sources-0'])
restored._sourceEditor.recipe.slots[0].sources = [id]
assert.deepEqual(validateDraft(restored._sourceEditor), {})
const savedSource = { ...config, id, revision: randomUUID(), paused: false, initialized: true,
    accessId: 'PRIVATE_GRANT', imported: ['PRIVATE_INVENTORY'], queue: [], seeded: [], catalog: [] }
const normalized = normalizeChannel({ ...sample(), _followedSources: { version: 1, sources: [savedSource] },
    _sourceAutomation: { enabled: true, recipe: editsForDraft(followed._sourceEditor).recipe,
        airedState: { private: 'PRIVATE_CURSOR' }, horizonDays: 4 } }, [], 'http://fixture.invalid').channel
assert(!JSON.stringify(normalized).includes('PRIVATE_'), 'Server-owned ledgers/grants/cursors leaked into editor drafts')
assert.equal(editsForDraft(normalized._sourceEditor), undefined, 'Opening status does not rewrite a saved recipe')
assert.equal(channelForSave(normalized)._sourceEditor, undefined, 'Local choices must use the explicit conditional save field')
normalized._sourceEditor.sources[0].paused = true
assert.deepEqual(editsForDraft(normalized._sourceEditor), { add: [], pause: [{ id, paused: true }] })
normalized._sourceEditor.sources[0].paused = false
normalized._sourceEditor.enabled = false
assert.equal(editsForDraft(normalized._sourceEditor).enabled, false)

const large = sample()
large.programs = Array.from({ length: 50000 }, (_, index) => ({ title: `Synthetic ${index}`, duration: 1000, key: `/synthetic/${index}` }))
const start = performance.now()
const scale = new EditHistory(large)
const original = scale.current
large.programs.reverse()
scale.push(large, 'Reverse long schedule')
assert.equal(scale.current.items[0], original.items[49999], 'Reordering shares program payloads')
assert(scale.memory([original, scale.current]) < 64 * 1024 * 1024)
scale.move(large, true)
assert.equal(large.programs[0].title, 'Synthetic 0')
console.log(`Editor history and 50,000-program sharing checks passed (${Math.round(performance.now() - start)} ms)`)
