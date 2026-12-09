const assert = require('assert')
const { createRenderer, h, nextTick } = require('vue')
const ChannelsRoute = require('../web/vue/channels')
const ChannelEditor = require('../web/vue/channel')

function deferred() {
    let resolve, reject
    const promise = new Promise((yes, no) => { resolve = yes; reject = no })
    return { promise, resolve, reject }
}

function mount(props, provided = {}) {
    const root = { children: [] }
    const renderer = createRenderer({
        createElement: tag => ({ tag, children: [], props: {} }),
        createText: text => ({ text }),
        createComment: comment => ({ comment }),
        setText(node, text) { node.text = text },
        setElementText(node, text) { node.children = [{ text }] },
        patchProp(node, key, previous, value) { node.props[key] = value },
        insert(node, parent, anchor) {
            if (node.parent) {
                const index = node.parent.children.indexOf(node)
                if (index >= 0) node.parent.children.splice(index, 1)
            }
            node.parent = parent
            const index = parent.children.indexOf(anchor)
            if (index < 0) parent.children.push(node)
            else parent.children.splice(index, 0, node)
        },
        remove(node) {
            if (!node.parent) return
            const index = node.parent.children.indexOf(node)
            if (index >= 0) node.parent.children.splice(index, 1)
        },
        parentNode: node => node.parent,
        nextSibling(node) {
            return node.parent && node.parent.children[node.parent.children.indexOf(node) + 1]
        },
    })
    const app = renderer.createApp(ChannelsRoute, props)
    Object.entries(provided).forEach(([key, value]) => app.provide(key, value))
    return { vm: app.mount(root), root, unmount: () => app.unmount() }
}

const settle = async () => {
    await new Promise(resolve => setImmediate(resolve))
    await nextTick()
}
const descendants = node => [node, ...(node.children || []).flatMap(descendants)]
const text = node => node.text !== undefined ? node.text : (node.children || []).map(text).join('')

function fixture() {
    const source = {
        number: 7, name: 'Synthetic Seven', icon: '', stealth: true,
        startTime: '2024-01-01T00:00:00.000Z',
        extension: { keep: ['metadata'] },
    }
    const programs = [{ title: 'Synthetic episode', duration: 60000, custom: { keep: true } }]
    const calls = []
    const api = {
        getChannelNumbers: async () => [7],
        getChannelDescription: async number => ({ number, name: source.name, icon: source.icon, stealth: source.stealth }),
        getChannelProgramless: async () => source,
        getChannelPrograms: async () => programs,
        addChannel: async channel => { calls.push(['add', channel]) },
        updateChannel: async channel => { calls.push(['update', channel]) },
        removeChannel: async channel => { calls.push(['remove', channel.number]) },
    }
    return { source, programs, calls, api }
}

let editorProps
const StubEditor = {
    props: ['channel', 'channels', 'visible', 'dizquetv', 'plex', 'resolutionOptions', 'getShowData', 'commonProgramTools', 'childComponents', 'onDone'],
    setup(props) {
        editorProps = props
        return () => h('div', 'Synthetic editor')
    },
}

async function run() {
    assert.strictEqual(ChannelsRoute.name, 'ChannelsRoute')
    const f = fixture()
    const tools = { synthetic: true }
    const getShowData = () => ({})
    const children = { programConfig: StubEditor }
    const plex = { synthetic: true }
    const resolutionOptions = [{ id: 'fixture', description: 'Synthetic resolution' }]
    const host = mount({ channelEditor: StubEditor, confirmDelete: async () => false }, {
        dizquetv: f.api, plex, resolutionOptions, commonProgramTools: tools, getShowData, childComponents: children,
    })
    const vm = host.vm
    assert.strictEqual(vm.state.loading, true, 'initial loading is observable')
    await settle()
    assert.strictEqual(vm.state.loading, false)
    assert.strictEqual(vm.state.channels[0].pending, false)
    assert.ok(text(host.root).includes('(Stealth)'))
    assert.ok(descendants(host.root).some(node => node.tag === 'tr' && String(node.props.class).includes('stealth-channel')))
    assert.ok(text(host.root).includes('Synthetic Seven'))

    await vm.selectChannel(0)
    await nextTick()
    assert.strictEqual(editorProps.dizquetv, f.api)
    assert.strictEqual(editorProps.plex, plex)
    assert.strictEqual(editorProps.resolutionOptions, resolutionOptions)
    assert.strictEqual(editorProps.commonProgramTools, tools)
    assert.strictEqual(editorProps.getShowData, getShowData)
    assert.strictEqual(editorProps.childComponents, children)
    assert.strictEqual(editorProps.visible, true)
    assert.ok(editorProps.channel.startTime instanceof Date)
    editorProps.channel.extension.keep.push('draft only')
    editorProps.channel.programs[0].custom.keep = false
    editorProps.channels[0].name = 'Mutated draft summary'
    assert.deepStrictEqual(f.source.extension.keep, ['metadata'])
    assert.strictEqual(f.programs[0].custom.keep, true)
    assert.strictEqual(vm.state.channels[0].name, 'Synthetic Seven')
    await editorProps.onDone()
    assert.strictEqual(vm.state.editorVisible, false)
    assert.deepStrictEqual(f.calls, [], 'cancel causes no writes')
    assert.strictEqual(vm.state.channels[0].pending, false)

    await vm.selectChannel(-1)
    await nextTick()
    assert.strictEqual(editorProps.channel, null, 'new editor creates its own defaults')
    const newChannel = { number: 9, name: 'New Synthetic', programs: [{ custom: 'preserve' }] }
    await editorProps.onDone(newChannel)
    assert.deepStrictEqual(f.calls.shift(), ['add', newChannel])
    assert.strictEqual(vm.state.editorVisible, false)
    await vm.selectChannel(0)
    await vm.onChannelConfigDone({ ...f.source, programs: f.programs })
    assert.strictEqual(f.calls.shift()[0], 'update')
    assert.strictEqual(f.calls.length, 0, 'unchanged number does not delete')

    await vm.selectChannel(0)
    const renumbered = { ...f.source, number: 12, programs: f.programs }
    const write = deferred()
    f.api.updateChannel = async value => { f.calls.push(['update', value]); await write.promise }
    const saving = vm.onChannelConfigDone(renumbered)
    assert.deepStrictEqual(f.calls.map(call => call[0]), ['update'], 'delete waits for successful update')
    assert.strictEqual(vm.state.busy, true)
    await vm.onChannelConfigDone(undefined)
    assert.strictEqual(vm.state.editorVisible, true, 'cancel cannot dismiss an in-flight save')
    write.resolve()
    await saving
    assert.deepStrictEqual(f.calls.map(call => call[0]), ['update', 'remove'])
    assert.deepStrictEqual(f.calls[1], ['remove', 7], 'renumber deletes the original number, not the new one')
    assert.strictEqual(vm.state.loading, false, 'successful renumber refreshes the listing')
    f.calls.length = 0

    await vm.selectChannel(0)
    f.api.updateChannel = async () => { throw new Error('synthetic write failure') }
    await assert.rejects(vm.onChannelConfigDone(renumbered), /synthetic write failure/)
    assert.strictEqual(vm.state.editorVisible, true)
    assert.strictEqual(vm.state.busy, false)
    assert.deepStrictEqual(f.calls, [], 'failed update never deletes original')
    assert.match(vm.state.error, /Unable to save channel/)
    f.api.updateChannel = async value => { f.calls.push(['update', value]) }
    f.api.removeChannel = async () => { throw new Error('synthetic cleanup failure') }
    await assert.rejects(vm.onChannelConfigDone(renumbered), /previous number could not be removed/)
    assert.strictEqual(vm.state.editorVisible, true)
    assert.match(vm.state.error, /Channel saved/)
    await assert.rejects(vm.onChannelConfigDone({ ...renumbered, number: '12' }), /previous number could not be removed/)
    f.calls.length = 0
    f.api.removeChannel = async value => { f.calls.push(['remove', value.number]) }
    await vm.onChannelConfigDone({ ...renumbered, number: 13 })
    assert.deepStrictEqual(f.calls.map(call => call[0]), ['update', 'remove', 'remove'])
    assert.deepStrictEqual(f.calls.slice(1), [['remove', 7], ['remove', '12']], 'retry cleans up each logical number only once, including numeric/string API values')

    f.calls.length = 0
    await vm.removeChannel(0)
    assert.deepStrictEqual(f.calls, [], 'declined async confirmation never deletes')
    host.unmount()

    const deletion = fixture()
    const confirmed = mount({ dizquetv: deletion.api, channelEditor: StubEditor, confirmDelete: () => true })
    await settle()
    const deleteButton = descendants(confirmed.root).find(node => node.props && node.props['aria-label'] === 'Delete channel 7')
    let stopped = false
    deleteButton.props.onClick({ stopPropagation() { stopped = true } })
    await settle()
    assert.strictEqual(stopped, true)
    assert.deepStrictEqual(deletion.calls, [['remove', 7]])
    assert.strictEqual(confirmed.vm.state.editorVisible, false, 'delete does not bubble into edit')
    deletion.api.removeChannel = async () => { throw new Error('synthetic delete failure') }
    await confirmed.vm.removeChannel(0)
    assert.match(confirmed.vm.state.error, /Unable to delete channel/)
    assert.strictEqual(confirmed.vm.state.channels[0].pending, false)
    deletion.api.getChannelPrograms = async () => { throw new Error('synthetic program failure') }
    await confirmed.vm.selectChannel(0)
    assert.match(confirmed.vm.state.error, /Unable to open channel/)
    assert.strictEqual(confirmed.vm.state.editorVisible, false)
    assert.strictEqual(confirmed.vm.state.channels[0].pending, false)

    const priorRows = confirmed.vm.state.channels
    deletion.api.getChannelNumbers = async () => { throw new Error('synthetic list failure') }
    await confirmed.vm.refreshChannels()
    assert.strictEqual(confirmed.vm.state.channels, priorRows, 'list failure preserves prior descriptions')
    assert.match(confirmed.vm.state.error, /Unable to load channels/)
    assert.strictEqual(confirmed.vm.state.loading, false)
    deletion.api.getChannelNumbers = async () => [7, 2]
    deletion.api.getChannelDescription = async number => {
        if (number === 7) throw new Error('synthetic description failure')
        return { number, name: 'Synthetic Two', icon: 'https://fixture.invalid/icon.png' }
    }
    await confirmed.vm.refreshChannels()
    assert.deepStrictEqual(confirmed.vm.state.channels.map(row => row.number), [2, 7])
    assert.strictEqual(confirmed.vm.state.channels[0].name, 'Synthetic Two')
    assert.match(confirmed.vm.state.channels[1].error, /Unable to load channel/)
    assert.strictEqual(confirmed.vm.state.channels[1].pending, false)
    await confirmed.vm.selectChannel(1)
    assert.strictEqual(confirmed.vm.state.editorVisible, false, 'failed description is not treated as create')
    await nextTick()
    deletion.api.getChannelDescription = async number => ({ number, name: 'Recovered', icon: '' })
    const retry = descendants(confirmed.root).find(node => node.tag === 'button' && text(node) === 'Retry channel')
    retry.props.onClick({ stopPropagation() {} })
    await settle()
    assert.strictEqual(confirmed.vm.state.channels[1].error, '')
    deletion.api.getChannelNumbers = async () => []
    await confirmed.vm.refreshChannels()
    await nextTick()
    assert.match(text(confirmed.root), /No channels found/)
    confirmed.unmount()

    const stale = fixture()
    const oldRequest = deferred()
    stale.api.getChannelNumbers = () => oldRequest.promise
    const race = mount({ dizquetv: stale.api, channelEditor: StubEditor })
    stale.api.getChannelNumbers = async () => [8]
    await race.vm.refreshChannels()
    oldRequest.resolve([99])
    await settle()
    assert.deepStrictEqual(race.vm.state.channels.map(row => row.number), [8], 'late refresh cannot replace newer rows')
    const lateDescription = deferred()
    stale.api.getChannelDescription = () => lateDescription.promise
    const loading = race.vm.refreshChannels()
    await Promise.resolve()
    race.unmount()
    lateDescription.resolve({ number: 8, name: 'Too late' })
    await loading
    assert.notStrictEqual(race.vm.state.channels[0].name, 'Too late', 'unmount ignores late responses')

    // Exercise the real editor, not just its documented callback shape.
    const real = fixture()
    Object.assign(real.api, {
        getAllFillersInfo: async () => [],
        getChannels: async () => [],
        getFfmpegSettings: async () => ({}),
    })
    assert.strictEqual(ChannelsRoute.props.channelEditor.default(), ChannelEditor)
    const integration = mount({ dizquetv: real.api })
    await settle()
    await integration.vm.selectChannel(-1)
    await settle()
    const cancel = descendants(integration.root).find(node => node.tag === 'button' && text(node) === 'Cancel')
    assert.ok(cancel, 'standalone channel editor mounts from route')
    await cancel.props.onClick()
    await settle()
    assert.strictEqual(integration.vm.state.editorVisible, false)
    assert.deepStrictEqual(real.calls, [], 'real editor cancel performs no writes')
    await integration.vm.selectChannel(0)
    await settle()
    const properties = descendants(integration.root).find(node => node.tag === 'button' && text(node) === 'Properties')
    properties.props.onClick()
    await nextTick()
    const numberInput = descendants(integration.root).find(node => node.tag === 'input' && node.props.id === 'channelNumber')
    numberInput.props.onInput({ target: { value: '14' } })
    await nextTick()
    const update = descendants(integration.root).find(node => node.tag === 'button' && text(node) === 'Update Channel')
    await update.props.onClick()
    await settle()
    assert.deepStrictEqual(real.calls.map(call => call[0]), ['update', 'remove'], 'real editor callback and done event must not double-write')
    assert.strictEqual(Number(real.calls[0][1].number), 14)
    assert.deepStrictEqual(real.calls[1], ['remove', 7])
    assert.deepStrictEqual(real.calls[0][1].extension, real.source.extension, 'real editor save preserves unknown channel metadata')
    assert.strictEqual(real.calls[0][1].programs[0].custom.keep, true)
    assert.strictEqual(real.source.number, 7, 'real editor renumber does not mutate API-owned source')
    assert.strictEqual(integration.vm.state.editorVisible, false)
    integration.unmount()
    console.log('Vue channels route tests passed.')
}

run().catch(error => {
    console.error(error)
    process.exitCode = 1
})
