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
    assert.strictEqual(channel.programs[0].title, 'Episode B')
    assert.strictEqual(channel.startTime.toISOString(), '2024-01-02T03:02:00.000Z')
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
    assert.strictEqual(saved.programs[0].extraProgramField, 'keep-b')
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
    assert.deepStrictEqual(legacySave.programs.map(p => p.key).sort(), ['first', 'second'])
    assert.deepStrictEqual(legacySave.programs.map(p => p.startTime).sort(), legacy155.programs.map(p => p.startTime).sort())
    assert.deepStrictEqual(legacySave.custom, legacy155.custom)
    assert.deepStrictEqual(legacySave.fallback, [])
    assert.strictEqual(legacySave.offlineMode, 'pic')
    assert.deepStrictEqual(validateChannel(legacyEdit, [], false, 12, normalizeNow), { any: false })
    const paused = normalizeChannel({
        ...legacy155, onDemand: { isOnDemand: true, paused: true, playedOffset: 750, modulo: 1000, firstProgramModulo: 500 },
    }, [], 'http://fixture.invalid', normalizeNow).channel
    assert.strictEqual(paused.startTime.getTime(), normalizeNow.getTime() - 750)
    assert.deepStrictEqual(paused.programs.map(p => p.key), ['first', 'second'])
    const pausedAt = new Date('2024-01-02T12:59:00Z')
    const pausedAligned = normalizeChannel({
        ...legacy155, programs: [{ title: 'A', duration: 1800000 }, { title: 'B', duration: 1800000 }],
        onDemand: { isOnDemand: true, paused: true, playedOffset: 300000, modulo: 3600000, firstProgramModulo: 0 },
    }, [], '', pausedAt).channel
    assert.strictEqual(pausedAligned.programs[0].title, 'A')
    assert.strictEqual(pausedAligned.startTime.getTime(), pausedAt.getTime() - 300000)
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
    assert.strictEqual(validateChannel({ ...valid, offlinePicture: 'not a URL' }, [], false, 22, now).picture,
        'Please enter a valid picture URL or leave blank.')
    assert.strictEqual(validateChannel({ ...valid, offlinePicture: '', offlineSoundtrack: 'not a URL' }, [], false, 22, now).tab, 'flex')
    assert.strictEqual(validateChannel({ ...valid, offlinePicture: '', offlineSoundtrack: '' }, [], false, 22, now).any, false)
    assert.strictEqual(validateChannel({ ...valid, offlinePicture: 'http://fixture.invalid/screen.png', offlineSoundtrack: 'https://fixture.invalid/sound.mp3' }, [], false, 22, now).any, false)
    assert.strictEqual(validateChannel({ ...valid, offlineMode: 'clip', offlinePicture: 'bad', offlineSoundtrack: 'bad', fallback: [{ duration: 1000 }] }, [], false, 22, now).any, false)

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
            await button.props.onClick()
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

        const nightRoot = { type: 'root', children: [], parent: null }
        const nightSaves = []
        const storage = new Map([['channel-programming-list-height', '1']])
        global.localStorage = {
            getItem: key => storage.has(key) ? storage.get(key) : null,
            setItem: (key, value) => storage.set(key, value),
        }
        const day = new Date()
        day.setDate(day.getDate() - 2)
        day.setHours(6, 0, 0, 0)
        const nightApp = renderer.createApp(require('../web/vue/channel'), {
            visible: true, channels: [], channel: {
                number: 44, name: 'Synthetic night', icon: '', startTime: day.toISOString(),
                programs: [{ title: 'Synthetic show', duration: 4 * 3600000 }],
                fillerCollections: [], fallback: [], offlineMode: 'pic',
            },
            onDone: async channel => nightSaves.push(channel),
            dizquetv: {
                getAllFillersInfo: async () => [],
                getChannelNumbers: async () => [44, 9],
                getChannelDescription: async number => ({ number, name: `Channel ${number}` }),
                getFfmpegSettings: async () => ({ targetResolution: '640x480' }),
            },
            resolutionOptions: [{ id: '1920x1080', description: 'Synthetic HD' }],
        })
        nightApp.mount(nightRoot)
        await new Promise(resolve => setTimeout(resolve, 0))
        const findElement = (node, predicate) => {
            if (predicate(node)) return node
            for (const child of node.children || []) {
                const found = findElement(child, predicate)
                if (found) return found
            }
            return null
        }
        const nightClick = async label => {
            const button = findButton(nightRoot, label)
            assert(button, `missing ${label}`)
            button.props.onClick()
            await nextTick()
        }
        const field = (label, group) => {
            const scope = group ? findElement(nightRoot, node => node.props &&
                node.props.role === 'group' && node.props['aria-label'] === group) : nightRoot
            assert(scope, `missing group ${group}`)
            const parent = findElement(scope, node => node.type === 'label' &&
                (node.children || []).some(child => child.type === 'span' &&
                    (child.children || []).some(text => text.text === label)))
            assert(parent, `missing field ${label}`)
            return parent.children.find(child => child.type === 'input' || child.type === 'select')
        }
        const viewportNode = () => findElement(nightRoot, node => node.props && node.props.class === 'programming-panes')
        assert.strictEqual(viewportNode().props.style.maxHeight, '1rem', 'legacy restores a stored height of 1')
        await nightClick('Shorter')
        assert.strictEqual(viewportNode().props.style.maxHeight, '2rem', 'legacy zoom-out minimum is 2')
        await nightClick('Shorter')
        assert.strictEqual(viewportNode().props.style.maxHeight, '2rem')
        assert.strictEqual(storage.get('channel-programming-list-height'), '2')
        await nightClick('Tools')
        await nightClick('More Tools')
        const helpText = require('../web/vue/channel-help').TOOL_HELP
        const countText = text => {
            let count = 0
            const visit = node => {
                if (typeof node.text === 'string' && node.text.includes(text)) count++
                for (const child of node.children || []) visit(child)
            }
            visit(nightRoot)
            return count
        }
        assert.strictEqual(countText(helpText['Block Shuffle']), 0)
        const helpCheckbox = findElement(nightRoot, node => node.type === 'label' &&
            (node.children || []).some(child => typeof child.text === 'string' && child.text.includes('Show tool help')))
        assert(helpCheckbox)
        helpCheckbox.children.find(child => child.type === 'input').props.onChange({ target: { checked: true } })
        await nextTick()
        assert.strictEqual(countText(helpText['Block Shuffle']), 1)
        assert.strictEqual(countText(helpText['Save Episode Positions']), 1)
        assert.strictEqual(countText(helpText.Rewind), 1)
        assert.strictEqual(countText(helpText['More Tools']), 1)
        helpCheckbox.children.find(child => child.type === 'input').props.onChange({ target: { checked: false } })
        await nextTick()
        assert.strictEqual(countText(helpText['Block Shuffle']), 0)
        assert.strictEqual(findButton(nightRoot, 'Channel at Night').props.disabled, true)
        field('Start hour', 'Restrict Hours').props.onInput({ target: { value: '3' } })
        field('End hour', 'Restrict Hours').props.onInput({ target: { value: '4' } })
        field('Start', 'Channel at Night').props.onChange({ target: { value: '22' } })
        field('End', 'Channel at Night').props.onChange({ target: { value: '6' } })
        field('Target channel', 'Channel at Night').props.onChange({ target: { value: '9' } })
        await nextTick()
        assert.strictEqual(findButton(nightRoot, 'Channel at Night').props.disabled, false)
        await nightClick('Channel at Night')
        await nightClick('Update Channel')
        const redirect = nightSaves[0].programs.find(program => program.type === 'redirect')
        assert.strictEqual(redirect.channel, 9)
        assert.strictEqual(redirect.duration, 8 * 3600000)
        assert.strictEqual(new Date(nightSaves[0].startTime).getHours(), 6)
        await nightClick('Flex')
        field('Fallback Picture:').props.onInput({ target: { value: 'bad-url' } })
        await nextTick()
        await nightClick('Update Channel')
        assert.strictEqual(nightSaves.length, 1)
        assert(findElement(nightRoot, node => node.text === 'Please enter a valid picture URL or leave blank.'))
        field('Fallback Picture:').props.onInput({ target: { value: '' } })
        field('Sound Track:').props.onInput({ target: { value: 'bad-url' } })
        await nextTick()
        await nightClick('Update Channel')
        assert.strictEqual(nightSaves.length, 1)
        assert(findElement(nightRoot, node => node.text === 'Please enter a valid soundtrack URL or leave blank.'))
        await nightClick('FFmpeg')
        const enableWatermark = findElement(nightRoot, node => node.type === 'label' &&
            (node.children || []).some(child => typeof child.text === 'string' && child.text.includes('Enable Watermark')))
        enableWatermark.children.find(child => child.type === 'input').props.onChange({ target: { checked: true } })
        await nextTick()
        const previewNode = () => findElement(nightRoot, node => node.props && node.props.class === 'watermark-preview')
        const previewImage = () => findElement(previewNode(), node => node.type === 'img')
        assert.strictEqual(previewNode().props.style.paddingBottom, '75%')
        assert.strictEqual(previewImage().props.style.bottom, '0%')
        field('Width %:').props.onInput({ target: { value: '25' } })
        field('Horizontal Margin %:').props.onInput({ target: { value: '7' } })
        field('Position:').props.onChange({ target: { value: 'top-left' } })
        field('Watermark Picture URL:').props.onInput({ target: { value: 'http://fixture.invalid/watermark.png' } })
        await nextTick()
        assert.strictEqual(previewImage().props.src, 'http://fixture.invalid/watermark.png')
        assert.strictEqual(previewImage().props.style.width, '25%')
        assert.strictEqual(previewImage().props.style.left, '7%')
        assert.strictEqual(previewImage().props.style.top, '0%')
        field('Channel Resolution:').props.onChange({ target: { value: '1920x1080' } })
        await nextTick()
        assert.strictEqual(previewNode().props.style.paddingBottom, '56.25%')
        nightApp.unmount()
        delete global.localStorage

        const incompleteRoot = { type: 'root', children: [], parent: null }
        const incompleteSaves = []
        const incompleteSource = {
            number: 70, name: 'Synthetic incomplete metadata', icon: '',
            startTime: new Date(Date.now() - 60000).toISOString(),
            programs: [
                { type: 'episode', title: 'Unknown episode', showTitle: 'Fixture show', duration: 60000 },
                { type: 'episode', title: 'Complete episode', showTitle: 'Fixture show', season: 2, episode: 3, duration: 60000 },
                { type: 'episode', title: 'Partial episode', showTitle: 'Fixture show', season: 1, duration: 60000 },
                { type: 'episode', title: 'Custom episode', showTitle: 'Other show', customShowId: 'fixture', customShowName: 'Custom show', customOrder: 0, duration: 60000 },
            ],
            fallback: [], fillerCollections: [], offlineMode: 'pic',
        }
        const realTools = require('../web/services/common-program-tools')(showInfo)
        const incompleteApp = renderer.createApp(require('../web/vue/channel'), {
            visible: true, channels: [], channel: incompleteSource,
            dizquetv: { getAllFillersInfo: async () => [] }, commonProgramTools: realTools,
            onDone: async channel => incompleteSaves.push(channel),
        })
        incompleteApp.mount(incompleteRoot)
        await nextTick()
        const hasText = text => !!findElement(incompleteRoot, node => typeof node.text === 'string' && node.text.includes(text))
        assert(hasText('Fixture show - Unknown episode'))
        assert(hasText('Fixture show - S02E03'))
        assert(hasText('Fixture show - S01'))
        assert(hasText('Custom show X01 (Other show - Custom episode)'))
        const incompleteSave = findButton(incompleteRoot, 'Update Channel')
        assert(incompleteSave)
        incompleteSave.props.onClick()
        await nextTick()
        assert.strictEqual(incompleteSaves.length, 1)
        assert.strictEqual(incompleteSaves[0].programs[0].season, undefined)
        assert.strictEqual(incompleteSaves[0].programs[0].episode, undefined)
        assert.strictEqual(incompleteSaves[0].programs[0].title, 'Unknown episode')
        incompleteApp.unmount()

        const hour = 3600000
        const playbackAt = (savedChannel, time) => {
            const duration = savedChannel.programs.reduce((sum, p) => sum + p.duration, 0)
            let offset = ((time - new Date(savedChannel.startTime).getTime()) % duration + duration) % duration
            for (const program of savedChannel.programs) {
                if (offset < program.duration) return { title: program.title, offset }
                offset -= program.duration
            }
        }
        const cycle = {
            number: 81, name: 'Synthetic cycle', icon: '', startTime: new Date(Date.now() - 3 * hour - 10 * 60000).toISOString(),
            programs: [{ title: 'A', duration: hour }, { title: 'B', duration: hour }],
            fallback: [], fillerCollections: [], offlineMode: 'pic',
        }
        const cycleRoot = { type: 'root', children: [], parent: null }
        const cycleSaves = []
        const cycleLibraries = []
        const CycleLibrary = {
            props: ['visible'], emits: ['finish'],
            setup(props, { emit }) { cycleLibraries.push({ props, finish: (...args) => emit('finish', ...args) }); return () => null },
        }
        const cycleApp = renderer.createApp(require('../web/vue/channel'), {
            visible: true, channels: [], channel: cycle, dizquetv: { getAllFillersInfo: async () => [] },
            onDone: async result => cycleSaves.push(result), childComponents: { plexLibrary: CycleLibrary },
        })
        cycleApp.mount(cycleRoot)
        await nextTick()
        findButton(cycleRoot, 'Update Channel').props.onClick()
        await nextTick()
        assert.strictEqual(cycleSaves[0].startTime, cycle.startTime, 'unchanged linear lineup retains its stored anchor')
        assert.deepStrictEqual(cycleSaves[0].programs.map(p => p.title), ['A', 'B'])
        findButton(cycleRoot, '+').props.onClick()
        await nextTick()
        cycleLibraries[0].finish([{ title: 'C', duration: hour }], 'end')
        await nextTick()
        findButton(cycleRoot, 'Update Channel').props.onClick()
        await nextTick()
        assert.deepStrictEqual(cycleSaves[1].programs.map(p => p.title), ['B', 'A', 'C'])
        const beforePlayback = playbackAt(cycle, Date.now())
        const afterPlayback = playbackAt(cycleSaves[1], Date.now())
        assert.strictEqual(beforePlayback.title, 'B')
        assert.strictEqual(afterPlayback.title, beforePlayback.title)
        assert(Math.abs(afterPlayback.offset - beforePlayback.offset) < 1000)
        cycleApp.unmount()

        const pausedRoot = { type: 'root', children: [], parent: null }
        const pausedSaves = []
        const pausedFixture = {
            ...cycle, onDemand: { isOnDemand: true, paused: true, modulo: 1, firstProgramModulo: 0, playedOffset: hour + 10 * 60000 },
        }
        const pausedApp = renderer.createApp(require('../web/vue/channel'), {
            visible: true, channels: [], channel: pausedFixture, dizquetv: { getAllFillersInfo: async () => [] },
            onDone: async result => pausedSaves.push(result),
        })
        pausedApp.mount(pausedRoot)
        await nextTick()
        findButton(pausedRoot, 'On-demand').props.onClick()
        await nextTick()
        const demandLabel = findElement(pausedRoot, node => node.type === 'label' &&
            (node.children || []).some(child => typeof child.text === 'string' && child.text.includes('On-Demand')))
        demandLabel.children.find(child => child.type === 'input').props.onChange({ target: { checked: false } })
        await nextTick()
        findButton(pausedRoot, 'Update Channel').props.onClick()
        await nextTick()
        assert.strictEqual(pausedSaves[0].onDemand.isOnDemand, false)
        assert.strictEqual(pausedSaves[0].programs[0].title, 'B')
        const resumed = playbackAt(pausedSaves[0], Date.now())
        assert.strictEqual(resumed.title, 'B')
        assert(Math.abs(resumed.offset - 10 * 60000) < 1000)
        pausedApp.unmount()
        const enableRoot = { type: 'root', children: [], parent: null }
        const enableSaves = []
        const enableApp = renderer.createApp(require('../web/vue/channel'), {
            visible: true, channels: [], channel: cycle, dizquetv: { getAllFillersInfo: async () => [] },
            onDone: async result => enableSaves.push(result),
        })
        enableApp.mount(enableRoot)
        await nextTick()
        findButton(enableRoot, 'On-demand').props.onClick()
        await nextTick()
        const enableLabel = findElement(enableRoot, node => node.type === 'label' &&
            (node.children || []).some(child => typeof child.text === 'string' && child.text.includes('On-Demand')))
        enableLabel.children.find(child => child.type === 'input').props.onChange({ target: { checked: true } })
        await nextTick()
        findButton(enableRoot, 'Update Channel').props.onClick()
        await nextTick()
        assert.strictEqual(enableSaves[0].programs[0].title, 'B')
        assert.strictEqual(playbackAt(enableSaves[0], Date.now()).title, 'B')
        enableApp.unmount()

        const pausedNoopRoot = { type: 'root', children: [], parent: null }
        const pausedNoopSaves = []
        const pausedNoopApp = renderer.createApp(require('../web/vue/channel'), {
            visible: true, channels: [], channel: pausedFixture, dizquetv: { getAllFillersInfo: async () => [] },
            onDone: async result => pausedNoopSaves.push(result),
        })
        pausedNoopApp.mount(pausedNoopRoot)
        await nextTick()
        findButton(pausedNoopRoot, 'Update Channel').props.onClick()
        await nextTick()
        assert.strictEqual(pausedNoopSaves[0].startTime, pausedFixture.startTime)
        assert.deepStrictEqual(pausedNoopSaves[0].programs.map(p => p.title), ['A', 'B'])
        assert.strictEqual(pausedNoopSaves[0].onDemand.playedOffset, hour + 10 * 60000)
        pausedNoopApp.unmount()
        const RealDate = Date
        let fakeNow = RealDate.parse('2024-01-02T12:59:00Z')
        global.Date = class extends RealDate {
            constructor(...args) { super(...(args.length ? args : [fakeNow])) }
            static now() { return fakeNow }
        }
        try {
            const longRoot = { type: 'root', children: [], parent: null }
            const longSaves = []
            const longApp = renderer.createApp(require('../web/vue/channel'), {
                visible: true, channels: [], channel: {
                    ...pausedFixture, startTime: '2024-01-02T08:00:00Z',
                    programs: [{ title: 'A', duration: 1800000 }, { title: 'B', duration: 1800000 }],
                    onDemand: { isOnDemand: true, paused: true, modulo: hour, firstProgramModulo: 0, playedOffset: 300000 },
                }, dizquetv: { getAllFillersInfo: async () => [] },
                onDone: async result => longSaves.push(result),
            })
            longApp.mount(longRoot)
            await nextTick()
            fakeNow += 40 * 60000
            findButton(longRoot, 'On-demand').props.onClick()
            await nextTick()
            const longLabel = findElement(longRoot, node => node.type === 'label' &&
                (node.children || []).some(child => typeof child.text === 'string' && child.text.includes('On-Demand')))
            longLabel.children.find(child => child.type === 'input').props.onChange({ target: { checked: false } })
            await nextTick()
            findButton(longRoot, 'Update Channel').props.onClick()
            await nextTick()
            assert.deepStrictEqual(playbackAt(longSaves[0], fakeNow), { title: 'A', offset: 300000 })
            longApp.unmount()

            const ChannelService = require('../src/services/channel-service')
            const OnDemandService = require('../src/services/on-demand-service')
            const cache = require('../src/channel-cache')
            cache.clear()
            const records = new Map()
            const copy = value => JSON.parse(JSON.stringify(value))
            const channelService = new ChannelService({
                getChannel: async number => records.has(Number(number)) ? copy(records.get(Number(number))) : null,
                saveChannel: async (number, channel) => records.set(Number(number), copy(channel)),
            })
            new OnDemandService(channelService)
            const oldPaused = {
                ...pausedFixture, startTime: '2024-01-02T08:00:00Z',
                programs: [{ title: 'A', duration: 1800000 }, { title: 'B', duration: 1800000 }],
                onDemand: { isOnDemand: true, paused: true, modulo: hour, firstProgramModulo: 0, playedOffset: 300000 },
            }
            records.set(81, copy(oldPaused))
            const renameRoot = { type: 'root', children: [], parent: null }
            const appendRoot = { type: 'root', children: [], parent: null }
            const appendLibraries = []
            const AppendLibrary = {
                props: ['visible'], emits: ['finish'],
                setup(props, { emit }) { appendLibraries.push({ props, finish: (...args) => emit('finish', ...args) }); return () => null },
            }
            const appendApp = renderer.createApp(require('../web/vue/channel'), {
                visible: true, channels: [oldPaused], channel: oldPaused,
                dizquetv: { getAllFillersInfo: async () => [] },
                childComponents: { plexLibrary: AppendLibrary },
                onDone: async result => channelService.saveChannel(result.number, result, { allowRenumber: true }),
            })
            appendApp.mount(appendRoot)
            await nextTick()
            findButton(appendRoot, '+').props.onClick()
            await nextTick()
            appendLibraries[0].finish([{ title: 'Appended', duration: hour }], 'end')
            await nextTick()
            findButton(appendRoot, 'Update Channel').props.onClick()
            await new Promise(resolve => setTimeout(resolve, 0))
            assert.strictEqual(records.get(81).onDemand.playedOffset, 300000)
            assert.deepStrictEqual(records.get(81).programs.map(p => p.title), ['A', 'B', 'Appended'])
            assert.strictEqual(records.get(81).startTime, oldPaused.startTime.replace('Z', '.000Z'))
            appendApp.unmount()
            records.set(81, copy(oldPaused))
            cache.clear()
            const renameApp = renderer.createApp(require('../web/vue/channel'), {
                visible: true, channels: [oldPaused], channel: oldPaused,
                dizquetv: { getAllFillersInfo: async () => [] },
                onDone: async result => channelService.saveChannel(result.number, result, { allowRenumber: true }),
            })
            renameApp.mount(renameRoot)
            await nextTick()
            findButton(renameRoot, 'Properties').props.onClick()
            await nextTick()
            const numberInput = findElement(renameRoot, node => node.type === 'input' && node.props.id === 'channelNumber')
            numberInput.props.onInput({ target: { value: '82' } })
            findButton(renameRoot, 'On-demand').props.onClick()
            await nextTick()
            const moduloLabel = findElement(renameRoot, node => node.type === 'label' &&
                (node.children || []).some(child => child.type === 'span' &&
                    (child.children || []).some(text => text.text === 'Segment Length:')))
            moduloLabel.children.find(child => child.type === 'select').props.onChange({ target: { value: '600000' } })
            await nextTick()
            findButton(renameRoot, 'Update Channel').props.onClick()
            await new Promise(resolve => setTimeout(resolve, 0))
            assert.strictEqual(records.get(82).onDemand.playedOffset, 300000)
            assert.strictEqual(records.get(82).onDemand.modulo, 600000)
            assert.strictEqual(records.get(82).programs[0].title, 'A')
            assert.strictEqual(records.get(82)._originalChannelNumber, undefined)
            renameApp.unmount()
            cache.clear()
            const oldLinear = {
                ...oldPaused, startTime: new Date(fakeNow - 3 * hour - 10 * 60000).toISOString(),
                programs: [{ title: 'A', duration: hour }, { title: 'B', duration: hour }],
                onDemand: { isOnDemand: false, paused: false, modulo: 1 },
            }
            records.set(81, copy(oldLinear))
            const enablePathRoot = { type: 'root', children: [], parent: null }
            const enablePathApp = renderer.createApp(require('../web/vue/channel'), {
                visible: true, channels: [oldLinear], channel: oldLinear,
                dizquetv: { getAllFillersInfo: async () => [] },
                onDone: async result => channelService.saveChannel(result.number, result, { allowRenumber: true }),
            })
            enablePathApp.mount(enablePathRoot)
            await nextTick()
            findButton(enablePathRoot, 'On-demand').props.onClick()
            await nextTick()
            const pathLabel = findElement(enablePathRoot, node => node.type === 'label' &&
                (node.children || []).some(child => typeof child.text === 'string' && child.text.includes('On-Demand')))
            pathLabel.children.find(child => child.type === 'input').props.onChange({ target: { checked: true } })
            await nextTick()
            findButton(enablePathRoot, 'Update Channel').props.onClick()
            await new Promise(resolve => setTimeout(resolve, 0))
            assert.strictEqual(records.get(81).programs[0].title, 'B')
            assert.strictEqual(records.get(81).onDemand.playedOffset, 600000)
            enablePathApp.unmount()
            cache.clear()
        } finally {
            global.Date = RealDate
        }
        console.log('Vue channel editor data preservation tests passed.')
    }).catch(error => {
        console.error(error)
        process.exitCode = 1
    })
}

run()
