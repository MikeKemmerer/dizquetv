const assert = require('node:assert/strict')
const { encodeDraft, decodeDraft } = require('../web/vue/channel/draft-store')

const source = { name: 'Synthetic Plex', uri: 'https://plex.invalid', accessToken: 'replacement-fixture-token' }
const original = { programs: [{ serverKey: source.name, title: 'Synthetic program',
    icon: 'https://plex.invalid/library/thumb?X-Plex-Token=original-fixture-token&width=320' }] }
const encoded = encodeDraft(original)
assert(!JSON.stringify(encoded).includes('original-fixture-token'))
assert.equal(encoded.value.programs[0].icon.__dizquetvPlexArtwork.serverKey, source.name)
assert.throws(() => decodeDraft(encoded.value), { code: 'DRAFT_PLEX_AUTH_REQUIRED' })
const restored = decodeDraft(encoded.value, [source])
const image = new URL(restored.programs[0].icon)
assert.equal(image.searchParams.get('X-Plex-Token'), source.accessToken)
assert.equal(image.searchParams.get('width'), '320')
assert.equal(original.programs[0].icon.includes('original-fixture-token'), true, 'Encoding never mutates the editor')
for (const value of [
    { accessToken: 'do-not-store' }, { password: 'do-not-store' },
    { programs: [{ serverKey: source.name, icon: 'https://other.invalid/image?api_key=do-not-store' }] },
    { programs: [{ serverKey: source.name, icon: 'https://user:password@plex.invalid/image' }] },
    { offlineSoundtrack: 'https://plex.invalid/audio?token=do-not-store' },
    { programs: [{ icon: 'https://plex.invalid/image?X-Plex-Token=do-not-store' }] },
]) assert.throws(() => encodeDraft(value))
assert.throws(() => decodeDraft(encoded.value, [{ ...source, uri: 'https://other.invalid' }]))
assert.throws(() => decodeDraft(encoded.value, [source, source]))
console.log('Draft credential exclusion and authorized reference recovery checks passed')
