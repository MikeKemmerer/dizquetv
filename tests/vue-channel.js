const assert = require('assert')
const { createRenderer, nextTick, onMounted } = require('vue')
const {
    CHANNEL_CHILD_CONTRACT,
    PAD_TIME_OPTIONS,
    channelForSave,
    cyclicShufflePrograms,
    decoratePrograms,
    findCurrentProgramIndex,
    getProgramWindow,
    makeDefaultChannel,
    normalizeChannel,
    padSchedulePrograms,
    validateChannel,
} = require('../web/vue/channel')

function run() {
    const now = new Date('2024-01-02T03:20:00.000Z')
    const defaults = makeDefaultChannel([{ number: 7 }, { number: 12 }], 'http://fixture.invalid', now)
    assert.strictEqual(defaults.number, 13)
    assert.strictEqual(defaults.name, 'Channel 13')
    assert.strictEqual(defaults.startTime.getMinutes(), 0)
    assert.strictEqual(defaults.startTime.getSeconds(), 0)
    assert.deepStrictEqual(defaults.watermark, {
        enabled: false,
        position: 'bottom-right',
        width: 10,
        verticalMargin: 0,
        horizontalMargin: 0,
        duration: 0,
    })

    const missingCooldown = normalizeChannel({
        number: 31,
        name: 'Synthetic legacy channel',
        startTime: now,
        programs: [],
        fillerCollections: [],
        fallback: [],
        offlineMode: 'pic',
    }, [], 'http://fixture.invalid', now).channel
    assert.strictEqual(missingCooldown.fillerRepeatCooldown, 30 * 60000)
    assert.strictEqual(missingCooldown.fillerRepeatCooldownMinutes, 30)
    assert.strictEqual(channelForSave(missingCooldown, now).fillerRepeatCooldown, 30 * 60000)
    const restoredDefaults = normalizeChannel({
        number: 32,
        name: 'Synthetic defaults channel',
        startTime: now,
        programs: [],
        fillerCollections: [],
        fallback: undefined,
        offlineMode: 'clip',
        watermark: { enabled: false, customOpacity: 42 },
    }, [], 'http://fixture.invalid', now).channel
    assert.strictEqual(restoredDefaults.offlineMode, 'pic', 'a missing fallback retains the legacy picture-mode default')
    assert.strictEqual(restoredDefaults.watermark.customOpacity, 42, 'disabled watermark metadata remains preserved')

    const original = {
        number: 22,
        name: 'Synthetic Preservation Channel',
        startTime: '2024-01-02T03:00:00.000Z',
        programs: [
            { type: 'episode', title: 'Episode A', showTitle: 'Fixture Show', season: 1, episode: 1, duration: 120000, extraProgramField: 'keep-a' },
            { type: 'episode', title: 'Episode B', showTitle: 'Fixture Show', season: 1, episode: 2, duration: 180000, extraProgramField: 'keep-b' },
        ],
        watermark: { enabled: true, url: 'http://fixture.invalid/mark.png', position: 'top-left', width: 12, verticalMargin: 2, horizontalMargin: 3, duration: 0, custom: 'keep-watermark' },
        fillerCollections: [{ id: 'fixture-list', weight: 7, cooldown: 60000, custom: 'keep-filler' }],
        fallback: [],
        transcoding: { targetResolution: '', custom: 'keep-transcoding' },
        onDemand: { isOnDemand: false, modulo: 1, custom: 'keep-ondemand' },
        extensionField: { deeply: ['preserved'] },
    }
    const normalizeNow = new Date('2024-01-02T03:03:00.000Z')
    const { channel, isNew, originalNumber } = normalizeChannel(original, [], 'http://fixture.invalid', normalizeNow)
    assert.strictEqual(isNew, false)
    assert.strictEqual(originalNumber, 22)
    assert.strictEqual(channel.extensionField.deeply[0], 'preserved')
    assert.strictEqual(channel.programs[0].title, 'Episode A')
    assert.strictEqual(channel.startTime.toISOString(), original.startTime)
    assert.strictEqual(original.programs[0].title, 'Episode A', 'normalization must not mutate the source object')
    channel.fillerRepeatCooldownMinutes = 30
    channel.fillerCollections[0].cooldownMinutes = 1
    channel.fillerCollections[0].percentage = '100.00%'
    channel.fillerCollections[0].options = [{ id: 'fixture-list', name: 'Fixture List' }]
    channel.fillerCollections.push({ id: 'none', weight: 300, cooldownMinutes: 0 })
    const summary = decoratePrograms(channel)
    assert.strictEqual(summary.duration, 300000)
    assert.strictEqual(summary.hasFlex, false)
    assert(channel.programs[0].start instanceof Date)
    const saved = channelForSave(channel, normalizeNow)
    assert.strictEqual(saved.extensionField.deeply[0], 'preserved')
    assert.strictEqual(saved.programs[0].extraProgramField, 'keep-a')
    assert.strictEqual(saved.programs[0].$index, undefined)
    assert.strictEqual(saved.programs[0].start, channel.programs[0].start.toJSON())
    assert.strictEqual(saved.programs[0].stop, channel.programs[0].stop.toJSON())
    assert.strictEqual(saved.duration, 300000)
    assert.deepStrictEqual(saved.fillerCollections, [{
        id: 'fixture-list',
        weight: 7,
        cooldown: 60000,
        custom: 'keep-filler',
    }])
    assert.strictEqual(saved.fillerRepeatCooldown, 30 * 60000)
    assert.strictEqual(saved.watermark.custom, 'keep-watermark')
    assert.strictEqual(channel.programs[0].$index, 0, 'serialization must not mutate the editor model')
    const legacy155 = {
        number: 12, name: 'Synthetic 1.5.5 channel', startTime: 1700000000000, duration: 3000,
        fillerCollections: [],
        programs: [
            { key: 'first', duration: 1000, startTime: 1700000000000 },
            { key: 'second', duration: 2000, startTime: 1700000001000 },
        ],
        custom: { keep: true },
    }
    const legacyEdit = normalizeChannel(legacy155, [], 'http://fixture.invalid', normalizeNow).channel
    decoratePrograms(legacyEdit)
    const legacySave = channelForSave(legacyEdit, normalizeNow)
    assert.strictEqual(new Date(legacySave.startTime).getTime(), legacy155.startTime)
    assert.deepStrictEqual(legacySave.programs.map(p => p.key), ['first', 'second'])
    assert.deepStrictEqual(legacySave.programs.map(p => p.startTime), legacy155.programs.map(p => p.startTime))
    assert.deepStrictEqual(legacySave.custom, legacy155.custom)
    assert.deepStrictEqual(legacySave.fallback, [])
    assert.strictEqual(legacySave.offlineMode, 'pic')
    assert.deepStrictEqual(validateChannel(legacyEdit, [], false, 12, normalizeNow), { any: false })
    const paused = normalizeChannel({
        ...legacy155, onDemand: { isOnDemand: true, paused: true, playedOffset: 750, modulo: 1000, firstProgramModulo: 500 },
    }, [], 'http://fixture.invalid', normalizeNow).channel
    assert.strictEqual(paused.startTime.getTime(), legacy155.startTime)
    assert.deepStrictEqual(paused.programs.map(p => p.key), ['first', 'second'])
    const future = normalizeChannel({ ...legacy155, startTime: normalizeNow.getTime() + 10000 }, [], '', normalizeNow).channel
    assert.strictEqual(future.startTime.getTime(), normalizeNow.getTime() + 10000)
    const invalidAnchor = normalizeChannel({ ...legacy155, startTime: 'invalid' }, [], '', normalizeNow).channel
    assert.strictEqual(validateChannel(invalidAnchor, [], false, 12, normalizeNow).tab, 'programming')

    const start = new Date('2024-01-02T00:00:00.000Z')
    const paddingInput = [
        { title: 'Synthetic 31-minute program', duration: 31 * 60000 },
        { isOffline: true, duration: 2 * 60000 },
    ]
    const regularPad = padSchedulePrograms(paddingInput, start, 30, false)
    const fiveMinutePad = padSchedulePrograms(paddingInput, start, 30, true)
    assert.strictEqual(regularPad.programs.length, 2, 'normal padding drops existing Flex and aligns to :00/:30')
    assert.strictEqual(regularPad.programs[1].duration, 29 * 60000)
    assert.strictEqual(fiveMinutePad.programs[1].duration, 4 * 60000, 'the alternate mode also aligns to :05')
    assert.deepStrictEqual(PAD_TIME_OPTIONS.filter(option => option.allow5).map(option => option.key), ['60-5', '30-5'])
    assert.strictEqual(PAD_TIME_OPTIONS[0].id, -1, 'legacy allowed-start-time choice remains disabled')
    assert.strictEqual(PAD_TIME_OPTIONS.find(option => option.key === '60-5').allow5, true)
    assert.strictEqual(PAD_TIME_OPTIONS.find(option => option.key === '30-5').allow5, true)
    const largeWindow = getProgramWindow(24000, 480, 50000, 24)
    assert(largeWindow.start > 0)
    assert(largeWindow.end - largeWindow.start < 100, 'large programming lists remain virtualized')
    const shortenedWindow = getProgramWindow(24000, 480, 2, 24)
    assert.strictEqual(shortenedWindow.start, 0)
    assert.strictEqual(shortenedWindow.offsetBottom, 0)

    const showInfo = program => program.isOffline ? { hasShow: false } : {
        hasShow: true,
        showId: `tv.${program.show}`,
        order: program.episode,
    }
    const cyclic = cyclicShufflePrograms([
        { show: 'A', episode: 1 }, { show: 'A', episode: 2 }, { show: 'A', episode: 3 },
        { show: 'B', episode: 1 }, { show: 'B', episode: 2 }, { isOffline: true },
    ], showInfo, items => items.reverse())
    assert.deepStrictEqual(cyclic.filter(program => program.show === 'A').map(program => program.episode), [3, 1, 2])
    assert.deepStrictEqual(cyclic.filter(program => program.show === 'B').map(program => program.episode), [2, 1])
    assert.strictEqual(cyclic.filter(program => program.isOffline).length, 1)

    const visibleRow = (index, top, bottom) => ({
        getAttribute: name => name === 'data-program-index' ? String(index) : null,
        getBoundingClientRect: () => ({ top, bottom }),
    })
    const viewport = {
        getBoundingClientRect: () => ({ top: 100 }),
        querySelectorAll: () => [visibleRow(0, 60, 99), visibleRow(1, 99, 120), visibleRow(2, 120, 150)],
    }
    assert.strictEqual(findCurrentProgramIndex(viewport), 1, 'insert-at-current uses the first program visible at the list scroll position')
    assert.strictEqual(findCurrentProgramIndex(null), 0)

    const valid = {
        number: 22,
        name: 'Synthetic Preservation Channel',
        icon: '',
        startTime: new Date('2024-01-02T03:00:00.000Z'),
        programs: [{ duration: 60000 }],
        watermark: { enabled: true, width: 10, horizontalMargin: 5, verticalMargin: 5, duration: 0 },
        offlineMode: 'pic',
        fallback: [],
    }
    assert.deepStrictEqual(validateChannel(valid, [{ number: 22 }], false, 22, now), { any: false })
    assert.strictEqual(validateChannel({ ...valid, number: '022' }, [], true, undefined, now).tab, 'basic')
    assert.strictEqual(validateChannel({ ...valid, number: '23', startTime: new Date(now.getTime() + 1) }, [], true, undefined, now).tab, 'programming')
    assert.strictEqual(validateChannel({ ...valid, number: '23', watermark: { ...valid.watermark, width: 0 } }, [], true, undefined, now).tab, 'ffmpeg')
    assert.strictEqual(validateChannel({ ...valid, number: '23', offlineMode: 'clip' }, [], true, undefined, now).tab, 'flex')

    assert.deepStrictEqual(Object.keys(CHANNEL_CHILD_CONTRACT).sort(), [
        'channelRedirect', 'flexConfig', 'frequencyTweak', 'plexLibrary',
        'programConfig', 'randomSlotsScheduleEditor', 'removeShows', 'timeSlotsScheduleEditor',
    ].sort())
    assert(CHANNEL_CHILD_CONTRACT.plexLibrary.emits.includes('finish'))
    assert(CHANNEL_CHILD_CONTRACT.timeSlotsScheduleEditor.done.includes('schedule'))

    const calls = []
    const scheduleStarts = []
    const ScheduleChild = {
        props: ['dizquetv', 'getShowData', 'linker', 'onDone'],
        setup(props) {
            onMounted(() => props.linker({
                startDialog: (...args) => {
                    scheduleStarts.push(args)
                    props.onDone(null)
                },
            }))
            return () => null
        },
    }
    const host = {
        createElement: type => ({ type, children: [], props: {}, parent: null }),
        createText: text => ({ text, parent: null }),
        createComment: text => ({ comment: text, parent: null }),
        setText: (node, text) => { node.text = text },
        setElementText: (node, text) => { node.children = [{ text, parent: node }] },
        patchProp: (node, key, _old, value) => { node.props[key] = value },
        insert: (node, parent, anchor) => {
            if (node.parent) {
                const oldIndex = node.parent.children.indexOf(node)
                if (oldIndex >= 0) node.parent.children.splice(oldIndex, 1)
            }
            const index = anchor ? parent.children.indexOf(anchor) : -1
            if (index < 0) parent.children.push(node)
            else parent.children.splice(index, 0, node)
            node.parent = parent
        },
        remove: node => {
            if (node.parent) {
                const index = node.parent.children.indexOf(node)
                if (index >= 0) node.parent.children.splice(index, 1)
            }
        },
        parentNode: node => node.parent,
        nextSibling: node => {
            if (!node.parent) return null
            return node.parent.children[node.parent.children.indexOf(node) + 1] || null
        },
    }
    const renderer = createRenderer(host)
    const root = { type: 'root', children: [], parent: null }
    const app = renderer.createApp(require('../web/vue/channel'), {
        visible: true,
        channels: [],
        channel: null,
        onDone: async channel => { calls.push(channel) },
        dizquetv: {
            getAllFillersInfo: async () => [],
            getChannelNumbers: async () => [],
            getFfmpegSettings: async () => ({ targetResolution: '1920x1080' }),
        },
        childComponents: {
            timeSlotsScheduleEditor: ScheduleChild,
            randomSlotsScheduleEditor: ScheduleChild,
        },
    })
    app.mount(root)
    nextTick().then(() => new Promise(resolve => setTimeout(resolve, 0))).then(async () => {
        assert(root.children.length > 0, 'editor should render its modal')
        assert(calls.length === 0, 'mounting should not save the channel')
        const findButton = (node, label) => {
            if (node.type === 'button' && (node.children || []).some(child => child.text === label)) return node
            for (const child of node.children || []) {
                const found = findButton(child, label)
                if (found) return found
            }
            return null
        }
        const programmingTab = findButton(root, 'Programming')
        assert(programmingTab, 'programming tab should be available')
        programmingTab.props.onClick()
        await nextTick()
        const toolsButton = findButton(root, 'Tools')
        assert(toolsButton, 'programming tools should be available')
        toolsButton.props.onClick()
        await nextTick()
        const timeSlotsButton = findButton(root, 'Time Slots…')
        assert(timeSlotsButton, 'time-slot child dependency should be exposed')
        timeSlotsButton.props.onClick()
        assert.strictEqual(scheduleStarts.length, 1)
        assert.deepStrictEqual(scheduleStarts[0][0], [])
        assert.strictEqual(scheduleStarts[0][3], false)
        app.unmount()

        const plexClient = { fixture: 'plex' }
        const api = { getAllFillersInfo: async () => [] }
        const tools = {
            removeDuplicates: programs => programs,
            shuffle: programs => programs,
        }
        const children = { libraries: [], removers: [], frequencies: [], schedules: [], redirects: [] }
        const PlexChild = {
            props: ['plex', 'dizquetv', 'commonProgramTools', 'visible', 'limit', 'positionChoice'],
            emits: ['finish'],
            setup(props, { emit }) {
                children.libraries.push({ props, finish: (...args) => emit('finish', ...args) })
                return () => null
            },
        }
        const RemoverChild = {
            props: ['visible'], emits: ['done'],
            setup(props, { emit }) {
                children.removers.push({ props, done: value => emit('done', value) })
                return () => null
            },
        }
        const FrequencyChild = {
            props: ['visible'], emits: ['done'],
            setup(props, { emit }) {
                children.frequencies.push({ props, done: value => emit('done', value) })
                return () => null
            },
        }
        const IntegratedSchedule = {
            props: ['dizquetv', 'getShowData', 'linker', 'onDone'],
            setup(props) {
                const record = { props, starts: [] }
                children.schedules.push(record)
                onMounted(() => props.linker({ startDialog: (...args) => record.starts.push(args) }))
                return () => null
            },
        }
        const RedirectChild = {
            props: ['visible', 'program', 'dizquetv'], emits: ['done'],
            setup(props, { emit }) {
                children.redirects.push({ props, done: value => emit('done', value) })
                return () => null
            },
        }
        const anchor = new Date(Date.now() - 30000).toISOString()
        const fixture = {
            number: 44, name: 'Synthetic integration', icon: '', startTime: anchor,
            programs: [
                { title: 'A1', show: 'A', episode: 1, duration: 3600000 },
                { title: 'A2', show: 'A', episode: 2, duration: 3600000 },
                { title: 'B1', show: 'B', episode: 1, duration: 3600000 },
                { title: 'B2', show: 'B', episode: 2, duration: 3600000 },
            ],
            fallback: [{ title: 'Existing fallback', duration: 10000 }],
            offlineMode: 'clip', fillerCollections: [], scheduleBackup: { slots: [{ showId: 'tv.A' }] },
        }
        const integrationRoot = { type: 'root', children: [], parent: null }
        const saves = []
        let resolutionCalls = 0
        const integration = renderer.createApp(require('../web/vue/channel'), {
            visible: true, channels: [], channel: fixture, onDone: async value => saves.push(value),
            dizquetv: api, plex: plexClient, commonProgramTools: tools, getShowData: showInfo,
            resolutionOptions: { get: () => { resolutionCalls++; return [{ id: '1280x720', description: 'Synthetic resolution' }] } },
            childComponents: {
                plexLibrary: PlexChild, removeShows: RemoverChild, frequencyTweak: FrequencyChild,
                channelRedirect: RedirectChild,
                timeSlotsScheduleEditor: IntegratedSchedule, randomSlotsScheduleEditor: IntegratedSchedule,
            },
        })
        integration.mount(integrationRoot)
        await nextTick()
        await new Promise(resolve => setTimeout(resolve, 0))
        assert.strictEqual(resolutionCalls, 1)
        assert.strictEqual(children.libraries.length, 2)
        assert.strictEqual(children.libraries[0].props.plex, plexClient)
        assert.strictEqual(children.libraries[0].props.dizquetv, api)
        assert.strictEqual(children.libraries[0].props.commonProgramTools, tools)
        const click = async label => {
            const button = findButton(integrationRoot, label)
            assert(button, `missing ${label} button`)
            button.props.onClick()
            await nextTick()
        }
        await click('Tools')
        await click('Add Redirect…')
        assert.strictEqual(children.redirects[0].props.dizquetv, api)
        assert.strictEqual(children.redirects[0].props.visible, true)
        children.redirects[0].done(null)
        await nextTick()
        await click('More Tools')
        await click('Block Shuffle')
        await click('Remove Shows…')
        assert.strictEqual(children.removers[0].props.visible, true)
        children.removers[0].done(null)
        await nextTick()
        assert.strictEqual(children.removers[0].props.visible, false)
        await click('Tweak Weights…')
        assert.strictEqual(children.frequencies[0].props.visible, true)
        children.frequencies[0].done(null)
        await nextTick()
        assert.strictEqual(children.frequencies[0].props.visible, false)
        await click('Time Slots…')
        assert.strictEqual(children.schedules[0].starts.length, 1)
        assert.deepStrictEqual(children.schedules[0].starts[0][2], fixture.scheduleBackup)
        children.schedules[0].starts[0][2].slots[0].showId = 'mutated'
        await click('Flex')
        await click('Pick fallback')
        children.libraries[1].finish([])
        await nextTick()
        await click('Update Channel')
        assert.strictEqual(saves.length, 1)
        assert.deepStrictEqual(saves[0].programs.map(p => p.title), ['A1', 'B1', 'A2', 'B2'])
        assert.strictEqual(saves[0].startTime, anchor)
        assert.strictEqual(saves[0].fallback[0].title, 'Existing fallback')
        assert.deepStrictEqual(saves[0].scheduleBackup, fixture.scheduleBackup)
        const scheduledStart = new Date(Date.now() - 60000).toISOString()
        children.schedules[0].props.onDone({
            programs: [{ title: 'Scheduled', duration: 3600000, custom: 'kept' }],
            startTime: scheduledStart, schedule: { slots: [{ showId: 'tv.B' }] },
        })
        await nextTick()
        await click('Update Channel')
        assert.strictEqual(saves[1].startTime, scheduledStart)
        assert.strictEqual(saves[1].programs[0].custom, 'kept')
        assert.deepStrictEqual(saves[1].scheduleBackup, { slots: [{ showId: 'tv.B' }] })
        await click('Programming')
        await click('Random Slots…')
        assert.strictEqual(children.schedules[1].starts.length, 1)
        const futureStart = new Date(Date.now() + 365 * 86400000).toISOString()
        children.schedules[1].props.onDone({
            programs: [{ title: 'Random scheduled', duration: 1000 }], startTime: futureStart,
            schedule: { slots: [{ showId: 'tv.A' }] },
        })
        await nextTick()
        await click('Update Channel')
        assert(new Date(saves[2].startTime).getTime() <= Date.now())
        assert.deepStrictEqual(saves[2].randomScheduleBackup, { slots: [{ showId: 'tv.A' }] })
        children.schedules[1].props.onDone({ programs: [{ duration: 0 }], startTime: futureStart, schedule: {} })
        await nextTick()
        await click('Update Channel')
        assert.strictEqual(saves[3].programs[0].title, 'Random scheduled')
        assert.deepStrictEqual(saves[3].randomScheduleBackup, { slots: [{ showId: 'tv.A' }] })
        integration.unmount()
        console.log('Vue channel editor data preservation tests passed.')
    }).catch(error => {
        console.error(error)
        process.exitCode = 1
    })
}

run()
