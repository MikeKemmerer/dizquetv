const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const express = require('express')
const { router } = require('../src/api')
const ChannelDB = require('../src/dao/channel-db')
const ChannelService = require('../src/services/channel-service')
const FFMPEGInfo = require('../src/ffmpeg-info')
const cache = require('../src/channel-cache')
const helper = require('../src/helperFuncs')

function fillerDecision(channel) {
    const now = Date.now(), clip = (title, duration, key = title) => ({
        title, duration, key, plexFile: 'https://example.test/secret?token=synthetic', serverKey: 'fixture',
    })
    const playTime = { update() {}, getProgramLastPlayTime: (number, key) =>
        key.endsWith('|Cooling down') ? now - 1000 : 0 }
    cache.recordPlayback(playTime, channel.number, now, {
        type: 'commercial', fillerId: 'cooling-list', duration: 1000, start: 0,
    })
    cache.clearPlayback(channel.number)
    const settings = { ...channel, fillerRepeatCooldown: 60_000 }
    const program = { program: { isOffline: true, duration: 75_000 }, timeElapsed: 0 }
    const fillers = [
        { id: 'list', weight: 1, cooldown: 0, content: [
            clip('Too long', 105_000), clip('Cooling down', 20_000),
            clip('Selected clip', 20_000), clip('Other eligible', 20_000),
        ] },
        { id: 'cooling-list', weight: 1, cooldown: 60_000, content: [
            clip('Collection cooldown', 20_000), clip('Never examined', 20_000),
        ] },
    ]
    const original = helper.random.bool, originalInteger = helper.random.integer
    try {
        const pick = trace => {
            const calls = []
            helper.random.bool = (weight, total) => {
                calls.push([weight, total])
                return calls.length < 3
            }
            return { lineup: helper.createLineup(playTime, program, settings, fillers, false, trace), calls }
        }
        const trace = {}
        assert.deepEqual(pick(trace), pick(undefined), 'Diagnostics changed the draw order or selected lineup')
        assert.equal(trace.title, 'Selected clip')
        assert.equal(trace.windowMs, 75_000)
        assert.equal(trace.outcome, 'clip')
        assert.deepEqual(trace.reasons.map(row => [row.title, row.reason]), [
            ['Too long', 'too-long'], ['Cooling down', 'older-preference'],
            ['Other eligible', 'weighted-draw'], ['Collection cooldown', 'list-cooldown'],
        ])
        assert(trace.reasons.find(row => row.reason === 'list-cooldown').value > 0)
        assert(!JSON.stringify(trace).includes('synthetic'))

        const cooling = {}
        helper.createLineup(playTime, program, settings,
            [{ id: 'list', weight: 1, cooldown: 0, content: [clip('Cooling down', 20_000)] }], false, cooling)
        assert.equal(cooling.outcome, 'fallback-picture')
        assert.equal(cooling.reasons[0].reason, 'clip-cooldown')
        assert(cooling.reasons[0].value > 0)

        const fallback = {}
        const oversize = [{ id: 'long', weight: 1, cooldown: 0,
            content: Array.from({ length: 60 }, (_, i) => clip(`Long ${i}`, 100_000)) }]
        helper.createLineup(playTime, program, settings, oversize, false, fallback)
        assert.equal(fallback.outcome, 'fallback-picture')
        assert.equal(fallback.truncated, true)
        assert.equal(fallback.reasons.length, 24)

        const fallbackClip = {}
        helper.createLineup(playTime, program, { ...settings, offlineMode: 'clip',
            fallback: [clip('Standby https://example.test/?token=synthetic', 100_000)] }, [], false, fallbackClip)
        assert.equal(fallbackClip.outcome, 'fallback-clip')
        assert.equal(fallbackClip.title, 'Standby [link]')

        const tuneIn = {}
        helper.random.bool = () => true
        helper.random.integer = () => 0
        const longClip = [{ id: 'list', weight: 1, cooldown: 0, content: [clip('Long ID', 100_000)] }]
        const lineup = helper.createLineup(playTime, program, settings, longClip, true, tuneIn)
        assert.deepEqual(lineup, helper.createLineup(playTime, program, settings, longClip, true))
        assert.equal(tuneIn.outcome, 'clip')
        assert.equal(tuneIn.windowMs, 75_000)
        assert.equal(lineup[0].start, 25_000)
        return trace
    } finally {
        helper.random.bool = original
        helper.random.integer = originalInteger
    }
}

async function run() {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-recovery-api-'))
    let server
    const oldFfmpeg = FFMPEGInfo.prototype.getVersion
    try {
        const service = new ChannelService(new ChannelDB(folder))
        const app = express()
        app.use(express.json())
        const ffmpeg = { enableFFMPEGTranscoding: true }
        const plex = { forceDirectPlay: false }
        const { HardBreakSchedule } = require('../src/services/hard-break-schedule')
        const { weatherLocations } = require('../src/services/weather-forecast')
        const lookupWeather = weatherLocations({ get: async (_url, { params }) => {
            if (params.name === 'Offline') throw new Error('Private upstream error')
            return { data: { results: [{ name: 'Boston', admin1: 'Massachusetts', country_code: 'US',
                latitude: 42, longitude: -71 }] } }
        } })
        app.use(router({ 'ffmpeg-settings': { find: () => [ffmpeg] }, 'plex-settings': { find: () => [plex] } },
            service, {}, {}, {}, {}, {}, {}, {}, { hardBreakSchedule: new HardBreakSchedule(service),
                generatedChannels: { weatherstar: (number, zip) => [32, 33].includes(Number(number)) && zip === '02108'
                    ? 'http://bridge:9798/zip/02108/stream/stream.m3u8' : null,
                    music: { bind: async (id, playlist) => {
                        if (id !== 'soundtrack-server' || playlist !== '7') throw new RangeError('Playlist unavailable')
                        return { id, playlist, access: 'fixture-grant' }
                    } } },
                weatherLocations: lookupWeather }))
        server = await new Promise(resolve => {
            const listener = app.listen(0, '127.0.0.1', () => resolve(listener))
        })
        const origin = `http://127.0.0.1:${server.address().port}`
        const request = async (url, method = 'GET', body) => {
            const response = await fetch(origin + url, { method, headers: { 'Content-Type': 'application/json' },
                ...(body ? { body: JSON.stringify(body) } : {}) })
            const text = await response.text()
            return { status: response.status, cache: response.headers.get('cache-control'),
                value: response.headers.get('content-type').includes('application/json') ? JSON.parse(text) : text }
        }
        const empty = (await request('/api/channel-editor/7')).value
        assert.equal(empty.channel, null)
        const channel = { number: 7, name: 'Synthetic API fixture', startTime: '2024-01-01T00:00:00Z',
            programs: [{ title: 'Program', duration: 1000 }], fallback: [], onDemand: { isOnDemand: false } }
        assert.equal((await request('/api/channel-editor', 'PUT', { channel, expected: empty })).status, 200)
        const saved = (await request('/api/channel-editor/7')).value
        const lookup = query => request('/api/generated-channels/weather/locations', 'POST', { query })
        assert.deepEqual(await lookup('02108'), { status: 200, cache: 'no-store',
            value: [{ name: 'Boston, Massachusetts', latitude: 42, longitude: -71 }] })
        assert.equal((await lookup('a')).status, 400)
        const offline = await lookup('Offline')
        assert.equal(offline.status, 502)
        assert.match(offline.value.error, /enter coordinates manually/)
        assert(!JSON.stringify(offline).includes('Private upstream error'))
        assert.deepEqual((await request('/api/channel-editor/7')).value, saved)
        const createGenerated = (channel, expected, generatedDefinition, other = {}) =>
            request('/api/channel-editor', 'PUT', { channel, expected, generatedDefinition, ...other })
        const guideInput = { ...channel, number: 31, name: 'Synthetic Guide', programs: [] }
        const guideEmpty = (await request('/api/channel-editor/31')).value
        const guideDefinition = { type: 'guide' }
        const weatherstarState = { type: 'weatherstar', zip: '02108' }
        const weatherstar = { ...weatherstarState, url: 'http://ignored.invalid/feed' }
        assert.equal((await createGenerated(guideInput, guideEmpty, weatherstar)).status, 400)
        const weatherstarInput = { ...guideInput, number: 33 }
        const weatherstarEmpty = (await request('/api/channel-editor/33')).value
        const music = { id: 'soundtrack-server', playlist: '7' }
        assert.equal((await createGenerated(weatherstarInput, weatherstarEmpty,
            { ...weatherstar, music: { ...music, playlist: '8' } })).status, 400)
        assert.equal((await createGenerated(weatherstarInput, weatherstarEmpty,
            { ...weatherstar, music: { ...music, access: 'untrusted' } })).status, 200)
        const weatherstarSaved = (await request('/api/channel-editor/33')).value.channel
        assert.deepEqual(weatherstarSaved._generatedChannel,
            { ...weatherstarState, music: { ...music, access: 'fixture-grant' } })
        await service.deleteChannel(33)
        assert.equal((await createGenerated(guideInput, guideEmpty, { type: 'sports' })).status, 400)
        assert.equal((await createGenerated(guideInput, guideEmpty, { type: 'weather',
            locations: [{ name: 'Invalid', latitude: 91, longitude: 0 }] })).status, 400)
        assert.equal((await createGenerated({ ...guideInput, onDemand: { isOnDemand: true } }, guideEmpty, guideDefinition)).status, 400)
        assert.equal((await createGenerated(guideInput, guideEmpty, guideDefinition, { sourceEdits: {} })).status, 400)
        ffmpeg.enableFFMPEGTranscoding = false
        assert.equal((await createGenerated(guideInput, guideEmpty, guideDefinition)).status, 400)
        ffmpeg.enableFFMPEGTranscoding = true
        assert.deepEqual((await request('/api/channel-editor/31')).value, guideEmpty)
        assert.equal((await createGenerated(guideInput, { ...guideEmpty, instance: 'stale' }, guideDefinition)).status, 409)
        assert.deepEqual((await request('/api/channel-editor/31')).value, guideEmpty)
        assert.equal((await createGenerated(guideInput, guideEmpty, guideDefinition)).status, 200)
        const guide = (await request('/api/channel-editor/31')).value
        assert.deepEqual(guide.channel._generatedChannel, guideDefinition)
        assert.deepEqual(guide.channel.programs, [{ isOffline: true, duration: 86400000 }])
        assert.equal((await createGenerated(guideInput, guideEmpty, guideDefinition)).status, 409)
        assert.equal((await createGenerated(guideInput, guide, guideDefinition)).status, 400)
        assert.deepEqual((await request('/api/channel-editor/31')).value, guide)
        assert.equal((await request('/api/channel-editor/31/generated', 'PUT', { expected: guide, definition: null })).status, 200)
        assert.deepEqual((await service.getChannel(31)).programs, guide.channel.programs)
        await service.deleteChannel(31)
        const weather = { type: 'weather', locations: [{ name: 'Synthetic forecast', latitude: 40, longitude: -75 }] }
        for (const programs of [[], channel.programs]) {
            const weatherInput = { ...channel, number: 32, name: 'Synthetic Weather', programs }
            const expected = (await request('/api/channel-editor/32')).value
            assert.equal((await createGenerated(weatherInput, expected, weather)).status, 200)
            const weatherSnapshot = (await request('/api/channel-editor/32')).value
            const created = weatherSnapshot.channel
            assert.deepEqual(created._generatedChannel, weather)
            assert.deepEqual(created.programs, programs.length ? programs : guide.channel.programs)
            const switched = await request('/api/channel-editor/32/generated', 'PUT', {
                expected: weatherSnapshot, definition: weatherstar,
            })
            assert.equal(switched.status, 200)
            assert.deepEqual(switched.value.definition, weatherstarState)
            assert.deepEqual((await service.getChannel(32)).programs, created.programs)
            await service.deleteChannel(32)
        }
        await service.saveChannel(19, { ...channel, number: 19 })
        const settings = '/api/channel-editor/19'
        const base = (await request(settings)).value
        const rules = { timeZone: 'UTC', wallClock: [{ minute: 5, duration: 2000 }] }
        plex.forceDirectPlay = true
        assert.equal((await request(`${settings}/hard-breaks`, 'PUT', { expected: base, rules })).status, 400)
        assert.equal((await request(settings)).value.revision, base.revision)
        plex.forceDirectPlay = false
        assert.equal((await request(`${settings}/hard-breaks`, 'PUT', { expected: base, rules })).status, 200)
        assert.equal((await request(`${settings}/hard-breaks`, 'PUT', { expected: base, rules: null })).status, 409)
        const withBreak = (await request(settings)).value
        assert.deepEqual(withBreak.channel._hardBreaks.rules, rules)
        assert.equal((await request(`${settings}/generated`, 'PUT', { expected: withBreak, definition: { type: 'guide' } })).status, 400)
        assert.equal((await request(`${settings}/hard-breaks`, 'PUT', { expected: withBreak, rules: null })).status, 200)
        const withoutBreak = (await request(settings)).value
        assert.equal((await request(`${settings}/generated`, 'PUT', { expected: withoutBreak, definition: { type: 'sports' } })).status, 400)
        assert.equal((await request(`${settings}/generated`, 'PUT', { expected: withoutBreak, definition: { type: 'guide' } })).status, 200)
        const withGenerated = (await request(settings)).value
        assert.deepEqual(withGenerated.channel.programs, base.channel.programs)
        assert.deepEqual(withGenerated.channel._generatedChannel, { type: 'guide' })
        const changeMode = await request('/api/channel-editor', 'PUT', {
            channel: { ...withGenerated.channel, onDemand: { isOnDemand: true } }, expected: withGenerated,
        })
        assert.equal(changeMode.status, 400)
        assert.match(changeMode.value.error, /saved programming/)
        assert.deepEqual((await request(settings)).value, withGenerated)
        assert.equal((await request(`${settings}/generated`, 'PUT', { expected: withGenerated, definition: null })).status, 200)
        assert.deepEqual((await request(settings)).value.channel.programs, base.channel.programs)
        await service.deleteChannel(19)
        const diagnostics = '/api/channel-editor/7/filler-decision'
        const noDecision = await request(diagnostics)
        assert.equal(noDecision.cache, 'no-store')
        assert.deepEqual(noDecision.value, { id: saved.id, instance: saved.instance, decision: null })
        const decision = fillerDecision(saved.channel)
        service.recordFillerDecision(saved.channel, decision)
        assert.deepEqual((await request(diagnostics)).value.decision, decision)
        assert.deepEqual((await request('/api/channel-editor/7')).value, saved, 'Diagnostics changed saved data')
        assert.equal((await request('/api/channel-editor/nope/filler-decision')).status, 400)
        assert.equal((await request('/api/channel-editor', 'PUT', { channel, expected: empty })).status, 409)
        await service.saveChannel(7, { ...saved.channel, name: 'Legacy writer change' })
        assert.equal((await request('/api/channel-editor', 'PUT', { channel, expected: saved })).status, 409)
        const latest = (await request('/api/channel-editor/7')).value
        assert.equal((await request('/api/channel-editor', 'PUT', {
            channel: { ...latest.channel, number: 8, _originalChannelNumber: 7 }, expected: latest,
        })).status, 200)
        assert.equal((await request('/api/channel-editor/7')).value.channel, null)
        const renumbered = (await request('/api/channel-editor/8')).value
        assert.equal(renumbered.id, saved.id)
        assert.equal((await request(diagnostics)).status, 404)
        assert.equal((await request('/api/channel-editor/8/filler-decision')).value.decision, null)
        service.recordFillerDecision(renumbered.channel, decision)
        assert.equal((await request('/api/channel-editor', 'DELETE', { number: 8, expected: renumbered })).status, 200)
        await service.saveChannel(8, { ...channel, number: 8 })
        service.recordFillerDecision(renumbered.channel, decision)
        const reused = (await request('/api/channel-editor/8/filler-decision')).value
        assert.notEqual(reused.id, saved.id)
        assert.equal(reused.decision, null, 'A stale playback decision leaked to a reused channel number')
        const currentChannel = await service.getChannel(8)
        service.recordFillerDecision(currentChannel, decision)
        service.recordFillerDecision(renumbered.channel, { ...decision, at: decision.at + 1 })
        assert.deepEqual((await request('/api/channel-editor/8/filler-decision')).value.decision, decision)
        await service.deleteChannel(8)
        assert((await request('/api/channel-recovery')).value.some(entry => entry.id === saved.id))
        const versions = (await request(`/api/channel-recovery/${saved.id}`)).value.versions
        const historical = await request(`/api/channel-recovery/${saved.id}/${versions[0].revision}`)
        assert.equal(historical.status, 200)
        assert.equal((await request('/api/channel-editor/8')).value.channel, null)
        const destination = (await request('/api/channel-editor/9')).value
        assert.equal((await request('/api/channel-editor', 'PUT', {
            channel: { ...historical.value, number: 9, _originalChannelNumber: 9 },
            expected: { ...destination, recoveryId: saved.id },
        })).status, 200)
        assert.equal((await request('/api/channel-editor/9')).value.id, saved.id)
        assert.equal((await request(`/api/channel-recovery/${saved.id}`, 'DELETE')).status, 409)
        const restored = (await request('/api/channel-editor/9')).value
        assert.equal((await request('/api/channel-editor', 'DELETE', { number: 9, expected: restored })).status, 200)
        assert.equal((await request(`/api/channel-recovery/${saved.id}`, 'DELETE')).status, 200)
        assert.equal((await request(`/api/channel-recovery/${saved.id}`)).status, 404)
        assert.equal((await request('/api/channel-recovery/__proto__')).status, 404)
        assert.equal((await request('/api/channel-editor/not-a-number')).status, 400)
        assert.equal((await request('/api/channel-editor', 'PUT', { channel })).status, 400)
        FFMPEGInfo.prototype.getVersion = async () => { throw Error('Synthetic FFmpeg failure') }
        const version = await request('/api/version')
        assert.equal(version.status, 200)
        assert.equal(version.value.nodejs, process.version)
        assert(version.value.dizquetv)
        assert(version.value.ffmpegError)
        console.log('Conditional editor API, legacy conflicts, renumber and recovery checks passed')
    } finally {
        FFMPEGInfo.prototype.getVersion = oldFfmpeg
        if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
        cache.clear()
        await fs.rm(folder, { recursive: true, force: true })
    }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
