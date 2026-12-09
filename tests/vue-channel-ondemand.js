const assert = require('assert')
const ChannelService = require('../src/services/channel-service')
const OnDemandService = require('../src/services/on-demand-service')
const cache = require('../src/channel-cache')
const express = require('express')
const http = require('http')
const api = require('../src/api')

async function run() {
    const stored = new Map()
    const copy = value => JSON.parse(JSON.stringify(value))
    const db = {
        getChannel: async number => { lookups.push(number); return stored.has(number) ? copy(stored.get(number)) : null },
        saveChannel: async (number, channel) => { stored.set(number, copy(channel)) },
        deleteChannel: async number => { deletions.push(number); stored.delete(number) },
    }
    const lookups = []
    const deletions = []
    cache.clear()
    const channels = new ChannelService(db)
    const onDemand = new OnDemandService(channels)
    const program = { title: 'Synthetic episode', duration: 1800000, key: 'fixture' }
    const initial = {
        number: 1, name: 'Synthetic', startTime: '2024-01-02T12:00:00.000Z',
        programs: [program], fallback: [],
        onDemand: { isOnDemand: true, paused: true, modulo: 3600000, firstProgramModulo: 0, playedOffset: 300000 },
    }
    for (const invalid of ['../outside', '../../outside.json', '1/../../outside', '__proto__',
        'constructor', '01', '-1', '1.0', '1e2', '1x', '', -1, 1.5,
        Number.MAX_SAFE_INTEGER + 1, `${Number.MAX_SAFE_INTEGER + 1}`, {}, [], null]) {
        for (const field of ['number', '_originalChannelNumber']) {
            const input = copy(initial)
            input[field] = invalid
            const before = lookups.length
            await assert.rejects(channels.saveChannel(input.number, input, { allowRenumber: true }),
                error => error.code === 'INVALID_CHANNEL_NUMBER')
            assert.strictEqual(lookups.length, before, `invalid ${field} must not reach channel lookup`)
        }
        await assert.rejects(channels.deleteChannel(invalid), error => error.code === 'INVALID_CHANNEL_NUMBER')
        assert.strictEqual(deletions.length, 0)
    }
    const inherited = Object.assign(Object.create({ _originalChannelNumber: '../outside' }), copy(initial))
    await channels.saveChannel(1, inherited, { allowRenumber: true })
    assert(lookups.every(number => Number.isInteger(number)), 'inherited lookup values are ignored')
    cache.clear()
    stored.clear()
    const app = express()
    app.use(express.json())
    app.use(api.router({}, channels, {}, {}, {}, {}, {}, {}, {}))
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener))
    })
    try {
        const send = (body, method = 'PUT') => new Promise((resolve, reject) => {
            const json = JSON.stringify(body)
            const request = http.request({
                hostname: '127.0.0.1', port: server.address().port, path: '/api/channel',
                method, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json) },
            }, response => {
                response.resume()
                response.on('end', () => resolve(response.statusCode))
            })
            request.on('error', reject)
            request.end(json)
        })
        const before = lookups.length
        assert.strictEqual(await send({ ...initial, _originalChannelNumber: '../../outside' }), 400)
        assert.strictEqual(await send({ ...initial, number: '../outside' }), 400)
        assert.strictEqual(await send({ number: '../ffmpeg-settings' }, 'DELETE'), 400)
        assert.strictEqual(await send({ number: '__proto__' }, 'DELETE'), 400)
        assert.deepStrictEqual(deletions, [])
        assert.strictEqual(lookups.length, before)
        assert.strictEqual(await send({ number: '9' }, 'DELETE'), 200)
        assert.strictEqual(await send({ number: 10000 }, 'DELETE'), 200)
        assert.deepStrictEqual(deletions, [9, 10000])
    } finally {
        await new Promise(resolve => server.close(resolve))
        cache.clear()
    }
    await channels.saveChannel(1, copy(initial))
    assert.strictEqual(stored.get(1).onDemand.playedOffset, 0, 'new channels do not inherit client pause state')
    stored.set(1, copy(initial))
    cache.clear()
    const settings = copy(initial)
    settings.name = 'Edited settings'
    settings.programs[0].start = 'editor decoration'
    settings.programs[0].stop = 'editor decoration'
    await channels.saveChannel(1, settings)
    assert.strictEqual(stored.get(1).onDemand.playedOffset, 300000)
    assert.strictEqual(stored.get(1).onDemand.firstProgramModulo, 0)
    assert.strictEqual(stored.get(1).name, 'Edited settings')
    const changed = copy(stored.get(1))
    changed.programs.push({ title: 'New program', duration: 60000 })
    await channels.saveChannel(1, changed)
    assert.strictEqual(stored.get(1).onDemand.playedOffset, 300000, 'append preserves the paused first program')
    const replaced = copy(stored.get(1))
    replaced.programs[0] = { title: 'Different program', duration: 1800000, key: 'other' }
    await channels.saveChannel(1, replaced)
    assert.strictEqual(stored.get(1).onDemand.playedOffset, 0, 'replacing the first program resets the pause')
    stored.set(1, copy(initial))
    stored.get(1).onDemand.playedOffset = 1800000
    cache.clear()
    const outOfBounds = copy(stored.get(1))
    outOfBounds.programs.push({ title: 'New program', duration: 60000 })
    await channels.saveChannel(1, outOfBounds)
    assert.strictEqual(stored.get(1).onDemand.playedOffset, 0, 'an invalid offset is not preserved')
    stored.set(1, copy(initial))
    cache.clear()
    const changedModulo = copy(initial)
    changedModulo.onDemand.modulo = 600000
    await channels.saveChannel(1, changedModulo)
    assert.strictEqual(stored.get(1).onDemand.playedOffset, 300000, 'changing modulo preserves the stored pause')
    assert.strictEqual(stored.get(1).onDemand.firstProgramModulo, new Date(initial.startTime).getTime() % 600000)
    stored.set(1, copy(initial))
    cache.clear()
    const renumbered = copy(initial)
    renumbered.number = 2
    renumbered._originalChannelNumber = 1
    await channels.saveChannel(2, renumbered, { allowRenumber: true })
    assert.strictEqual(stored.get(2).onDemand.playedOffset, 300000)
    assert.strictEqual(stored.get(2)._originalChannelNumber, undefined)

    const activeOriginal = copy(initial)
    activeOriginal.onDemand.paused = false
    activeOriginal.onDemand.firstProgramModulo = 123456
    activeOriginal.startTime = '2024-01-02T12:00:00.000Z'
    stored.set(1, copy(activeOriginal))
    cache.clear()
    onDemand.setActiveChannelService({ isActive: number => number === 1 })
    const activeRenumbered = { ...copy(activeOriginal), number: 2, _originalChannelNumber: 1 }
    const activeLookupStart = lookups.length
    const activeRenumberRealNow = Date.now
    Date.now = () => new Date('2024-01-02T12:05:00.000Z').getTime()
    try {
        await channels.saveChannel(2, activeRenumbered, { allowRenumber: true })
    } finally {
        Date.now = activeRenumberRealNow
    }
    assert.deepStrictEqual(lookups.slice(activeLookupStart), [1])
    assert.strictEqual(stored.get(2).onDemand.paused, true,
        'renumbering an active channel snapshots playback and pauses the destination')
    assert.strictEqual(stored.get(2).onDemand.playedOffset, 300000)
    assert.strictEqual(stored.get(2).startTime, activeOriginal.startTime)
    assert.deepStrictEqual(stored.get(2).programs, activeOriginal.programs)
    assert.strictEqual(stored.get(2)._originalChannelNumber, undefined)
    const destinationAfterSave = copy(stored.get(2))
    cache.clear()
    await channels.deleteChannel(1)
    const originalConsoleError = console.error
    console.error = () => {};
    try {
        await onDemand.registerChannelStopped(1, new Date('2024-01-02T12:06:00.000Z').getTime(), true)
    } finally {
        console.error = originalConsoleError
    }
    assert.deepStrictEqual(stored.get(2), destinationAfterSave,
        'a disconnect callback for the removed source cannot advance the paused destination')
    stored.set(1, {
        ...copy(activeOriginal),
        name: 'Synthetic replacement reusing channel number 1',
        startTime: '2024-01-02T12:04:00.000Z',
    })
    cache.clear()
    await onDemand.registerChannelStopped(1, new Date('2024-01-02T12:06:00.000Z').getTime(), true)
    assert.strictEqual(stored.get(1).onDemand.paused, true,
        'the reused channel number resolves to the currently stored channel')
    assert.deepStrictEqual(stored.get(2), destinationAfterSave,
        'a delayed stop callback for a reused source number cannot change the renumbered destination')

    onDemand.setActiveChannelService({ isActive: () => false })
    stored.set(1, copy(activeOriginal))
    cache.clear()
    await channels.saveChannel(2, { ...copy(activeOriginal), number: 2, _originalChannelNumber: 1 },
        { allowRenumber: true })
    assert.strictEqual(stored.get(2).onDemand.paused, true, 'inactive renumbered channels are paused')
    assert.strictEqual(stored.get(2).onDemand.playedOffset, 0)

    onDemand.setActiveChannelService({ isActive: number => number === 1 })
    cache.clear()
    await channels.saveChannel(3, { ...copy(activeOriginal), number: 3, _originalChannelNumber: 1 })
    assert.strictEqual(stored.get(3).onDemand.paused, true, 'normal saves do not trust the original number')
    assert.strictEqual(stored.get(3).onDemand.playedOffset, 0)

    onDemand.setActiveChannelService({ isActive: number => number === 4 })
    cache.clear()
    await channels.saveChannel(5, { ...copy(activeOriginal), number: 5, _originalChannelNumber: 4 },
        { allowRenumber: true })
    assert.strictEqual(stored.get(5).onDemand.paused, true, 'a missing original channel cannot supply activity')
    assert.strictEqual(stored.get(5).onDemand.playedOffset, 0)

    onDemand.setActiveChannelService({ isActive: number => number === 2 })
    cache.clear()
    await channels.saveChannel(2, { ...copy(activeOriginal), number: 2, _originalChannelNumber: 1 },
        { allowRenumber: true })
    assert.deepStrictEqual(stored.get(2).onDemand, activeOriginal.onDemand,
        'activity at the destination number is still respected')
    onDemand.setActiveChannelService(null)
    const untrustedCreation = copy(initial)
    untrustedCreation.number = 3
    untrustedCreation._originalChannelNumber = 1
    await channels.saveChannel(3, untrustedCreation)
    assert.strictEqual(stored.get(3).onDemand.playedOffset, 0)
    assert.strictEqual(stored.get(3)._originalChannelNumber, undefined)
    stored.set(1, copy(initial))
    cache.clear()
    const disabled = copy(initial)
    disabled.onDemand.isOnDemand = false
    await channels.saveChannel(1, disabled)
    assert.strictEqual(stored.get(1).onDemand.playedOffset, 0)
    assert.strictEqual(stored.get(1).onDemand.paused, false)
    const previous = {
        ...copy(initial), startTime: '2024-01-02T09:49:00.000Z',
        programs: [{ title: 'A', duration: 3600000 }, { title: 'B', duration: 3600000 }],
        onDemand: { isOnDemand: false, paused: false, modulo: 1 },
    }
    stored.set(1, copy(previous))
    cache.clear()
    const enabled = copy(previous)
    enabled.programs = [enabled.programs[1], enabled.programs[0]]
    enabled.startTime = '2024-01-02T12:49:00.000Z'
    enabled.onDemand.isOnDemand = true
    const realNow = Date.now
    Date.now = () => new Date('2024-01-02T12:59:00.000Z').getTime()
    try { await channels.saveChannel(1, enabled) } finally { Date.now = realNow }
    assert.strictEqual(stored.get(1).programs[0].title, 'B')
    assert.strictEqual(stored.get(1).onDemand.playedOffset, 600000)
    stored.set(1, copy(initial))
    cache.clear()
    onDemand.setActiveChannelService({ isActive: () => true })
    await channels.saveChannel(1, copy(initial))
    assert.strictEqual(stored.get(1).onDemand.paused, false, 'active channels are not preserved as paused')
    cache.clear()
}

run().catch(error => {
    console.error(error)
    process.exitCode = 1
})
