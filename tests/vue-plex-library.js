const assert = require('assert')
const vue = require('vue')
const PlexLibrary = require('../web/vue/plex-library')

function node(type, text = '') { return { type, text, props: {}, children: [], parent: null } }
const renderer = vue.createRenderer({
    createElement: (type) => node(type),
    createText: (text) => node('#text', text),
    createComment: (text) => node('#comment', text),
    setText: (n, text) => { n.text = text },
    setElementText: (n, text) => { n.text = text; n.children = [] },
    parentNode: (n) => n.parent,
    nextSibling: (n) => n.parent && n.parent.children[n.parent.children.indexOf(n) + 1],
    insert: (n, parent, anchor) => {
        if (n.parent) n.parent.children.splice(n.parent.children.indexOf(n), 1)
        n.parent = parent
        const index = anchor ? parent.children.indexOf(anchor) : -1
        parent.children.splice(index < 0 ? parent.children.length : index, 0, n)
    },
    remove: (n) => { if (n.parent) n.parent.children.splice(n.parent.children.indexOf(n), 1); n.parent = null },
    patchProp: (n, key, old, value) => { n.props[key] = value }
})
function all(n, predicate) {
    return (predicate(n) ? [n] : []).concat(...n.children.map((child) => all(child, predicate)))
}
function find(n, predicate) { return all(n, predicate)[0] }
function button(n, label) { return find(n, (x) => x.type === 'button' && (x.text === label || x.props['aria-label'] === label)) }
function text(n) { return n.text + n.children.map(text).join('') }
function browse(n, label) { return find(n, (x) => x.type === 'button' && text(x).includes(label) && x.props.onClick && x.props['aria-expanded'] !== undefined) }
async function settle() {
    for (let i = 0; i < 4; i++) { await new Promise((resolve) => setImmediate(resolve)); await vue.nextTick() }
}
function deferred() {
    let resolve, reject
    const promise = new Promise((yes, no) => { resolve = yes; reject = no })
    return { promise, resolve, reject }
}

async function run() {
    const server = { name: 'Synthetic server', accessToken: 'synthetic-only' }
    const calls = []
    const data = {
        library: [
            { key: 'collection', title: 'Collection', type: 'collection', collectionType: 'show' },
            { key: 'genre', title: 'Genre', type: 'genre' },
            { key: 'show', title: 'Series', type: 'show' },
            { key: 'movie', title: 'Film', year: 2000, type: 'movie', durationStr: '01:00', server }
        ],
        collection: [{ key: 'show', title: 'Series', type: 'show' }],
        show: [{ key: 'season', title: 'Season 1', type: 'season' }],
        season: [
            { key: 'ep1', title: 'One', type: 'episode', showTitle: 'Series', season: 1, episode: 1, episodeIcon: 'episode.jpg', durationStr: '00:20', server },
            { key: 'ep2', title: 'Two', type: 'episode', showTitle: 'Series', season: 1, episode: 2, server }
        ],
        playlist: [{ key: 'track', title: 'Song', type: 'track', server }]
    }
    let held = null
    let fail = false
    const plex = {
        getLibrary: async (s) => { assert.strictEqual(s.name, server.name); return [{ key: 'library', title: 'TV', type: 'show', icon: 'library.jpg' }] },
        getPlaylists: async () => [{ key: 'playlist', title: 'Mix' }],
        getNested: async (s, item, includeCollections, errors) => {
            calls.push([s.name, item.key, includeCollections, errors])
            if (held && item.key === 'season') return held.promise
            if (fail) throw new Error('synthetic failure')
            return (data[item.key] || []).map((x) => ({ ...x }))
        }
    }
    const dizquetv = {
        getPlexServers: async () => [server],
        getAllShowsInfo: async () => [{ id: 'custom', name: 'Custom', count: 2 }],
        getShow: async () => ({ id: 'custom', name: 'Custom', content: [{ title: 'Custom A' }, { title: 'Custom B' }] })
    }
    const root = node('root')
    const finished = []
    const visibility = []
    const props = {
        plex, dizquetv, commonProgramTools: { getProgramDisplayTitle: (item) => item.title },
        visible: true, height: 240, positionChoice: true, limit: 3,
        onFinish: (items, position) => finished.push([items, position]),
        'onUpdate:visible': (value) => visibility.push(value)
    }
    const app = renderer.createApp(PlexLibrary, props)
    app.mount(root)
    await settle()
    assert(text(root).includes('Plex - Synthetic server'))
    assert.strictEqual(find(root, (x) => x.type === 'ul' && x.props.class.includes('plex-panel')).props.style.height, '240px')
    browse(root, 'TV').props.onClick()
    await settle()
    assert.strictEqual(calls[0][2], true)
    assert(text(root).includes('Film (2000)'))
    browse(root, 'Collection').props.onClick()
    await settle()
    assert(text(root).includes('Series - Season 1'))
    browse(root, 'Series - Season 1').props.onClick()
    await settle()
    assert(text(root).includes('Series - S01E01 - One'))
    assert(text(root).includes('00:20'))
    const thumbnailToggle = find(root, (x) => x.type === 'input' && x.props.type === 'checkbox')
    thumbnailToggle.props.onChange({ target: { checked: true } })
    await vue.nextTick()
    assert(find(root, (x) => x.type === 'img' && x.props.src === 'episode.jpg' && x.props.loading === 'lazy'))
    button(root, 'Add TV').props.onClick()
    await settle()
    assert.strictEqual(calls.filter((call) => call[1] === 'library').length, 1)
    assert.strictEqual(calls.filter((call) => call[1] === 'genre').length, 0)
    assert(text(root).includes('One') && text(root).includes('Two') && text(root).includes('Film'))
    const up = all(root, (x) => x.props['aria-label'] === 'Move up')
    up[2].props.onClick()
    await vue.nextTick()
    find(root, (x) => x.type === 'select' && x.props.id === 'position-selector').props.onChange({ target: { value: 'current' } })
    button(root, 'Done').props.onClick()
    assert.deepStrictEqual(finished[0][0].map((x) => x.title), ['One', 'Film', 'Two'])
    assert(finished[0][0].every((x) => x.serverKey === server.name && !('server' in x)))
    assert.strictEqual(finished[0][1], 'current')
    assert.deepStrictEqual(visibility, [false])

    await vue.nextTick()
    browse(root, 'Playlists').props.onClick()
    await settle()
    button(root, 'Add Mix').props.onClick()
    await settle()
    assert(text(root).includes('Song'))
    const source = find(root, (x) => x.type === 'select' && x.props.id === 'source-selector')
    source.props.onChange({ target: { value: '1' } })
    await settle()
    button(root, 'Custom (2)').props.onClick()
    await settle()
    button(root, 'Custom (2)').props.onClick()
    await settle()
    button(root, 'Done').props.onClick()
    await vue.nextTick()
    assert(text(root).includes('Please select at most 3 clips.'))
    button(root, 'Cancel').props.onClick()
    assert.deepStrictEqual(finished[1], [[], undefined])
    await vue.nextTick()
    assert(!text(root).includes('Please select at most'))
    button(root, 'Custom (2)').props.onClick()
    await settle()
    button(root, 'Done').props.onClick()
    assert.deepStrictEqual(finished[2][0].map((x) => [x.title, x.customShowId, x.customShowName, x.customOrder]), [
        ['Custom A', 'custom', 'Custom', 0], ['Custom B', 'custom', 'Custom', 1]
    ])
    for (let i = 0; i < 6; i++) button(root, 'Custom (2)').props.onClick()
    await settle()
    assert(text(root).includes('12 elements added in total. Only the last 10 elements are displayed:'))
    let rows = all(root, (x) => x.type === 'li' && x.props.draggable)
    assert.strictEqual(rows.length, 10)
    rows[0].props.onDragstart({ dataTransfer: { setData: () => {} }, stopPropagation: () => {} })
    rows[2].props.onDrop({
        preventDefault: () => {}, stopPropagation: () => {},
        currentTarget: { getBoundingClientRect: () => ({ top: 0, height: 20 }) }, clientY: 19
    })
    await vue.nextTick()
    rows = all(root, (x) => x.type === 'li' && x.props.draggable)
    assert.deepStrictEqual(rows.slice(0, 3).map((x) => text(x).slice(0, 8)), ['Custom B', 'Custom A', 'Custom A'])
    all(root, (x) => x.props['aria-label'] === 'Remove')[0].props.onClick()
    await vue.nextTick()
    assert(text(root).includes('11 elements added in total.'))
    button(root, 'Cancel').props.onClick()

    source.props.onChange({ target: { value: '0' } })
    await settle()
    browse(root, 'TV').props.onClick()
    await settle()
    held = deferred()
    button(root, 'Add Series').props.onClick()
    await settle()
    assert(button(root, 'Done').props.disabled)
    button(root, 'Cancel').props.onClick()
    held.resolve(data.season)
    await settle()
    assert(text(root).includes('Select media items from your plex library above.'))
    held = null
    fail = true
    browse(root, 'Genre').props.onClick()
    await settle()
    assert(text(root).includes('Unable to browse item: Genre'))
    app.unmount()

    const empty = node('root')
    const emptyApp = renderer.createApp(PlexLibrary, { ...props, dizquetv: { getPlexServers: async () => [] } })
    emptyApp.mount(empty)
    await settle()
    assert(text(empty).includes('Configure your Plex Server(s)'))
    button(empty, 'Cancel').props.onClick()
    assert.deepStrictEqual(finished[finished.length - 1], [[], undefined])
    emptyApp.unmount()
    await testScrollingAndDragging()
    await testCancelledLoadIsolation()
    await testBulkSelection()
    console.log('Vue Plex library checks passed')
}

async function testCancelledLoadIsolation() {
    const root = node('root')
    const first = deferred()
    const second = deferred()
    let nestedCalls = 0
    const completed = []
    const app = renderer.createApp(PlexLibrary, {
        visible: true,
        plex: {
            getLibrary: async () => [{ key: 'library', type: 'show', title: 'Library' }],
            getPlaylists: async () => [],
            getNested: async (server, item) => {
                if (item.key === 'library') return [{ key: 'show', type: 'show', title: 'Show' }]
                return ++nestedCalls === 1 ? first.promise : second.promise
            }
        },
        dizquetv: { getPlexServers: async () => [{ name: 'Synthetic' }] },
        commonProgramTools: { getProgramDisplayTitle: (item) => item.title },
        onFinish: (items) => completed.push(items)
    })
    app.mount(root)
    await settle()
    browse(root, 'Library').props.onClick()
    await settle()
    button(root, 'Add Show').props.onClick()
    await settle()
    assert(button(root, 'Done').props.disabled)
    button(root, 'Cancel').props.onClick()
    await vue.nextTick()
    assert(!button(root, 'Done').props.disabled, 'cancel clears pending work')
    button(root, 'Add Show').props.onClick()
    await settle()
    assert.strictEqual(nestedCalls, 2, 'new session does not share a stalled nested load')
    assert(button(root, 'Done').props.disabled)
    first.resolve([{ type: 'movie', title: 'Old', key: 'old' }])
    await settle()
    assert(button(root, 'Done').props.disabled, 'old completion cannot decrement new pending work')
    assert(!text(root).includes('Old'))
    second.resolve([{ type: 'movie', title: 'New', key: 'new' }])
    await settle()
    assert(!button(root, 'Done').props.disabled)
    button(root, 'Done').props.onClick()
    assert.deepStrictEqual(completed.map((items) => items.map((item) => item.title)), [[], ['New']])
    app.unmount()
}

async function testBulkSelection() {
    const root = node('root')
    const count = 300
    const app = renderer.createApp(PlexLibrary, {
        visible: true,
        plex: {
            getLibrary: async () => [{ key: 'library', type: 'show', title: 'Library' }],
            getPlaylists: async () => [],
            getNested: async (server, item) => item.key === 'library'
                ? [{ key: 'show', type: 'show', title: 'Show' }]
                : Array.from({ length: count }, (_, i) => ({ key: String(i), type: 'movie', title: 'Bulk ' + i }))
        },
        dizquetv: { getPlexServers: async () => [{ name: 'Synthetic' }] },
        commonProgramTools: { getProgramDisplayTitle: (item) => item.title }
    })
    app.mount(root)
    await settle()
    browse(root, 'Library').props.onClick()
    await settle()
    const originalSlice = Array.prototype.slice
    let fullCopies = 0
    Array.prototype.slice = function (start, end) {
        if (this.length > 10 && this[0] && this[0].title === 'Bulk 0' &&
            (start === undefined || start === 0) && end === undefined) fullCopies++
        return originalSlice.apply(this, arguments)
    }
    try {
        button(root, 'Add Show').props.onClick()
        await settle()
        assert(!button(root, 'Done').props.disabled)
        assert(text(root).includes(`${count} elements added in total.`))
        assert.strictEqual(all(root, (item) => item.type === 'li' && item.props.draggable).length, 10)
        assert.strictEqual(fullCopies, 0, 'incremental selection must not repeatedly copy the entire list')
    } finally {
        Array.prototype.slice = originalSlice
        app.unmount()
    }
}

async function testScrollingAndDragging() {
    const root = node('root')
    const finished = []
    let count = 0
    const app = renderer.createApp(PlexLibrary, {
        plex: { getLibrary: async () => [], getPlaylists: async () => [] },
        dizquetv: {
            getPlexServers: async () => [{ name: 'Synthetic' }],
            getAllShowsInfo: async () => [{ id: 'list', name: 'Synthetic list', count: 1 }],
            getShow: async () => ({ id: 'list', name: 'Synthetic list', content: [{ title: String(count++) }] })
        },
        commonProgramTools: { getProgramDisplayTitle: (item) => item.title },
        visible: true,
        onFinish: (items) => finished.push(items)
    })
    app.mount(root)
    await settle()
    find(root, (x) => x.type === 'select' && x.props.id === 'source-selector').props.onChange({ target: { value: '1' } })
    await settle()
    const list = find(root, (x) => x.type === 'ul' && x.props.onScroll)
    list.clientHeight = 100
    list.scrollHeight = 200
    list.scrollTop = 100
    list.props.onScroll({ currentTarget: list })
    list.scrollHeight = 300
    button(root, 'Synthetic list (1)').props.onClick()
    await settle()
    assert.strictEqual(list.scrollTop, 300, 'attached list scrolls after selection')
    list.scrollTop = 50
    list.props.onScroll({ currentTarget: list })
    list.scrollHeight = 400
    button(root, 'Synthetic list (1)').props.onClick()
    await settle()
    assert.strictEqual(list.scrollTop, 50, 'user scrolling away disables glue')
    list.scrollTop = 299
    list.props.onScroll({ currentTarget: list })
    list.scrollHeight = 500
    for (let i = 0; i < 10; i++) button(root, 'Synthetic list (1)').props.onClick()
    await settle()
    assert.strictEqual(list.scrollTop, 500, 'scrolling within one pixel reattaches glue')

    const rows = () => all(root, (x) => x.type === 'li' && x.props.draggable)
    const transfer = { setData: () => {} }
    const event = (y) => ({
        clientY: y, currentTarget: { getBoundingClientRect: () => ({ top: 0, height: 20 }) },
        dataTransfer: transfer, preventDefault: () => {}, stopPropagation: () => {}
    })
    let items = rows()
    assert.deepStrictEqual(items.map((item) => text(item).split('↑')[0]), ['2', '3', '4', '5', '6', '7', '8', '9', '10', '11'])
    items[2].props.onDragstart({ dataTransfer: transfer, stopPropagation: () => {} })
    items[0].props.onDragover(event(2))
    await vue.nextTick()
    assert(find(root, (x) => x.props.class === 'dndPlaceholder'))
    rows()[0].props.onDrop(event(2))
    await vue.nextTick()
    assert.deepStrictEqual(rows().slice(0, 3).map((item) => text(item).split('↑')[0]), ['4', '2', '3'])

    items = rows()
    items[0].props.onDragstart({ dataTransfer: transfer, stopPropagation: () => {} })
    items[1].props.onDrop(event(18))
    await vue.nextTick()
    assert.deepStrictEqual(rows().slice(0, 3).map((item) => text(item).split('↑')[0]), ['2', '4', '3'])
    items = rows()
    items[0].props.onDragstart({ dataTransfer: transfer, stopPropagation: () => {} })
    list.props.onDragover({ preventDefault: () => {}, stopPropagation: () => {}, dataTransfer: transfer })
    list.props.onDrop({ preventDefault: () => {}, stopPropagation: () => {} })
    await vue.nextTick()
    assert.strictEqual(text(rows()[9]).split('↑')[0], '2')
    items = rows()
    items[0].props.onDragstart({ dataTransfer: transfer, stopPropagation: () => {} })
    items[1].props.onDragover(event(2))
    items[0].props.onDragend()
    await vue.nextTick()
    assert(!find(root, (x) => x.props.class === 'dndPlaceholder'))
    button(root, 'Done').props.onClick()
    assert.deepStrictEqual(finished[0].map((item) => item.title), ['0', '1', '4', '3', '5', '6', '7', '8', '9', '10', '11', '2'])
    app.unmount()
}

run().catch((error) => { console.error(error); process.exitCode = 1 })
