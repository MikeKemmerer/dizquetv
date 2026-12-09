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
    assert(find(root, (x) => x.props.class === 'list-group-item list-group-item-secondary' && text(x).includes('Collection')))
    assert(find(root, (x) => x.props.class === 'list-group-item list-group-item-video' && text(x).includes('Film')))
    assert(find(root, (x) => x.props.class === 'fa fa-plus-circle btn'))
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
    assert(find(root, (x) => x.props.class === 'flex-container library-item-hover w_images'))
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
    await testMetadataAndOrdering()
    await testSourceAndErrors()
    await testExternalHide()
    await testSelectionFailureAndLimit()
    await testQueuedSourceSwitch()
    await testLazyLifecycle()
    await testInterruptedSources()
    await testInitializationRetry()
    console.log('Vue Plex library checks passed')
}

async function testInitializationRetry() {
    const root = node('root')
    const stalePlaylist = deferred()
    const visible = vue.ref(true)
    let serverCalls = 0
    let playlistCalls = 0
    const props = {
        plex: {
            getLibrary: async () => [{ key: 'library', type: 'show', title: 'Library' }],
            getPlaylists: async () => ++playlistCalls === 1 ? stalePlaylist.promise : [{ key: 'fresh', title: 'Fresh Playlist' }]
        },
        dizquetv: {
            getPlexServers: async () => {
                if (++serverCalls === 1) throw new Error('synthetic failure')
                return [{ name: 'Synthetic' }]
            }
        },
        commonProgramTools: { getProgramDisplayTitle: (item) => item.title }
    }
    const app = renderer.createApp({ setup: () => () => vue.h(PlexLibrary, { ...props, visible: visible.value }) })
    app.mount(root)
    await settle()
    assert(text(root).includes('Unable to load Plex servers.'))
    find(root, (x) => x.type === 'button' && x.props.title === 'Refresh').props.onClick()
    await settle()
    visible.value = false
    await vue.nextTick()
    visible.value = true
    await settle()
    stalePlaylist.resolve([{ key: 'stale', title: 'Stale Playlist' }])
    await settle()
    browse(root, 'Playlists').props.onClick()
    await settle()
    assert(text(root).includes('Fresh Playlist'))
    assert(!text(root).includes('Stale Playlist'))
    assert.strictEqual(serverCalls, 2)
    assert.strictEqual(playlistCalls, 2)
    app.unmount()
}

async function testLazyLifecycle() {
    const root = node('root')
    const visible = vue.ref([false, false])
    const firstServers = deferred()
    const calls = []
    let serverCalls = 0
    const props = {
        plex: {
            getLibrary: async () => { calls.push('library'); return [{ key: 'library', type: 'movie', title: 'Library' }] },
            getPlaylists: async () => { calls.push('playlists'); return [] },
            getNested: async () => [{ key: 'movie', type: 'movie', title: 'Movie' }]
        },
        dizquetv: {
            getPlexServers: async () => {
                calls.push('servers')
                return ++serverCalls === 1 ? firstServers.promise : [{ name: 'Synthetic' }]
            }
        },
        commonProgramTools: { getProgramDisplayTitle: (item) => item.title }
    }
    const app = renderer.createApp({
        setup: () => () => vue.h('div', visible.value.map((shown, index) =>
            vue.h(PlexLibrary, { ...props, key: index, visible: shown })))
    })
    app.mount(root)
    await settle()
    assert.deepStrictEqual(calls, [], 'hidden instances do not fetch')
    visible.value = [true, false]
    await settle()
    assert.deepStrictEqual(calls, ['servers'])
    visible.value = [false, false]
    await vue.nextTick()
    visible.value = [true, false]
    await settle()
    assert.deepStrictEqual(calls, ['servers', 'servers', 'library', 'playlists'])
    firstServers.resolve([{ name: 'Stale' }])
    await settle()
    assert(!text(root).includes('Stale'))
    assert(text(root).includes('Plex - Synthetic'))
    browse(root, 'Library').props.onClick()
    await settle()
    find(root, (x) => x.type === 'button' && text(x).includes('Movie')).props.onClick()
    await settle()
    visible.value = [false, false]
    await vue.nextTick()
    visible.value = [true, false]
    await settle()
    assert.deepStrictEqual(calls, ['servers', 'servers', 'library', 'playlists'], 'completed source stays cached on reopen')
    assert(text(root).includes('Select media items from your plex library above.'))
    assert(text(root).includes('Movie'), 'browse state remains available')
    find(root, (x) => x.type === 'button' && x.props.title === 'Refresh').props.onClick()
    await settle()
    assert.deepStrictEqual(calls.slice(-2), ['library', 'playlists'])
    assert(!text(root).includes('Movie'), 'refresh reloads source and clears cached expansion')
    visible.value = [false, true]
    await settle()
    assert.deepStrictEqual(calls.slice(-3), ['servers', 'library', 'playlists'], 'second instance initializes independently')
    app.unmount()
}

async function testInterruptedSources() {
    const root = node('root')
    const visible = vue.ref(true)
    const firstLibrary = deferred()
    const firstShows = deferred()
    const calls = []
    let libraryCalls = 0
    let showCalls = 0
    const props = {
        plex: {
            getLibrary: async () => {
                calls.push('library')
                return ++libraryCalls === 1 ? firstLibrary.promise : [{ key: 'library', type: 'show', title: 'Fresh Library' }]
            },
            getPlaylists: async () => { calls.push('playlists'); return [] }
        },
        dizquetv: {
            getPlexServers: async () => { calls.push('servers'); return [{ name: 'Synthetic' }] },
            getAllShowsInfo: async () => {
                calls.push('shows')
                return ++showCalls === 1 ? firstShows.promise : [{ id: 'fresh', name: 'Fresh Show', count: 1 }]
            }
        },
        commonProgramTools: { getProgramDisplayTitle: (item) => item.title }
    }
    const app = renderer.createApp({ setup: () => () => vue.h(PlexLibrary, { ...props, visible: visible.value }) })
    app.mount(root)
    await settle()
    visible.value = false
    await vue.nextTick()
    visible.value = true
    await settle()
    assert.deepStrictEqual(calls, ['servers', 'library', 'library', 'playlists'])
    firstLibrary.resolve([{ key: 'stale', type: 'show', title: 'Stale Library' }])
    await settle()
    assert.strictEqual(calls.filter((call) => call === 'playlists').length, 1, 'closed load does not continue to playlists')
    assert(!text(root).includes('Stale Library'))
    assert(text(root).includes('Fresh Library'))
    find(root, (x) => x.type === 'select' && x.props.id === 'source-selector').props.onChange({ target: { value: '1' } })
    await settle()
    visible.value = false
    await vue.nextTick()
    visible.value = true
    await settle()
    firstShows.resolve([{ id: 'stale', name: 'Stale Show', count: 1 }])
    await settle()
    assert(text(root).includes('Fresh Show'))
    assert(!text(root).includes('Stale Show'))
    assert.strictEqual(showCalls, 2)
    find(root, (x) => x.type === 'button' && x.props.title === 'Refresh').props.onClick()
    await settle()
    assert.strictEqual(showCalls, 3, 'refresh reloads the current custom source')
    app.unmount()
}

async function testQueuedSourceSwitch() {
    const root = node('root')
    const held = deferred()
    const completed = []
    const app = renderer.createApp(PlexLibrary, {
        visible: true,
        plex: {
            getLibrary: async (server) => [{ key: server.name, type: 'show', title: server.name + ' Library' }],
            getPlaylists: async () => [],
            getNested: async (server, item) => {
                if (item.key === server.name) return [{ key: 'show', type: 'show', title: server.name + ' Show' }]
                return server.name === 'First' ? held.promise : [{ key: 'second', type: 'movie', title: 'Second Movie' }]
            }
        },
        dizquetv: { getPlexServers: async () => [{ name: 'First' }, { name: 'Second' }] },
        commonProgramTools: { getProgramDisplayTitle: (item) => item.title },
        onFinish: (items) => completed.push(items)
    })
    app.mount(root)
    await settle()
    browse(root, 'First Library').props.onClick()
    await settle()
    button(root, 'Add First Show').props.onClick()
    await settle()
    find(root, (x) => x.type === 'select' && x.props.id === 'source-selector').props.onChange({ target: { value: '1' } })
    await settle()
    browse(root, 'Second Library').props.onClick()
    await settle()
    button(root, 'Add Second Show').props.onClick()
    held.resolve([{ key: 'first', type: 'movie', title: 'First Movie' }])
    await settle()
    button(root, 'Done').props.onClick()
    assert.deepStrictEqual(completed[0].map((item) => [item.title, item.serverKey]), [
        ['First Movie', 'First'], ['Second Movie', 'Second']
    ])
    app.unmount()
}

async function testSelectionFailureAndLimit() {
    const root = node('root')
    const completed = []
    let fail = true
    const app = renderer.createApp(PlexLibrary, {
        visible: true, limit: 1,
        plex: {
            getLibrary: async () => [{ key: 'library', type: 'show', title: 'Library' }],
            getPlaylists: async () => [],
            getNested: async (server, item) => {
                if (item.key === 'library') return [{ key: 'show', type: 'show', title: 'Show' }]
                if (fail) throw new Error('synthetic failure')
                return [{ key: 'movie', type: 'movie', title: 'Movie' }]
            }
        },
        dizquetv: { getPlexServers: async () => [{ name: 'Synthetic' }] },
        commonProgramTools: { getProgramDisplayTitle: (item) => item.title },
        onFinish: (items, position) => completed.push([items, position])
    })
    app.mount(root)
    await settle()
    browse(root, 'Library').props.onClick()
    await settle()
    button(root, 'Add Show').props.onClick()
    await settle()
    assert(text(root).includes('Unable to add selected content.'))
    assert(!button(root, 'Done').props.disabled)
    fail = false
    button(root, 'Add Show').props.onClick()
    button(root, 'Add Show').props.onClick()
    await settle()
    button(root, 'Done').props.onClick()
    await vue.nextTick()
    assert(text(root).includes('Please select only one clip.'))
    assert.strictEqual(completed.length, 0)
    all(root, (x) => x.props['aria-label'] === 'Remove')[0].props.onClick()
    button(root, 'Done').props.onClick()
    assert.deepStrictEqual(completed[0][0].map((item) => item.title), ['Movie'])
    assert.strictEqual(completed[0][1], 'end')
    app.unmount()
}

async function testMetadataAndOrdering() {
    const root = node('root')
    const completed = []
    const server = { name: 'Synthetic', accessToken: 'synthetic-token' }
    const artwork = 'http://synthetic.invalid/art?X-Plex-Token=synthetic-token'
    const calls = []
    const movie = { key: 'movie', type: 'movie', title: 'Movie', year: 2001, icon: artwork, server, file: '/synthetic/movie', plexFile: '/library/movie', duration: 123, summary: 'Summary' }
    const episode = { key: 'episode', type: 'episode', title: 'Episode', showTitle: 'Show', season: 2, episode: 3, icon: artwork, episodeIcon: artwork, seasonIcon: artwork, showIcon: artwork, server, ratingKey: '42' }
    const track = { key: 'track', type: 'track', title: 'Track', server, showTitle: 'Album', episode: 1, durationStr: '00:01' }
    const nested = {
        library: [
            { key: 'genre', type: 'genre', title: 'Genre' },
            { key: 'movies', type: 'collection', collectionType: 'movie', title: 'Movies' },
            { key: 'shows', type: 'collection', collectionType: 'show', title: 'Shows' },
            movie, { key: 'show', type: 'show', title: 'Show' },
            { key: 'artist', type: 'artist', title: 'Artist' }
        ],
        movies: [movie],
        shows: [{ key: 'show', type: 'show', title: 'Show' }],
        show: [{ key: 'season', type: 'season', title: 'Season 2' }],
        season: [episode],
        artist: [{ key: 'album', type: 'album', title: 'Album' }],
        album: [track],
        playlist: [track, movie, episode]
    }
    const app = renderer.createApp(PlexLibrary, {
        visible: true,
        plex: {
            getLibrary: async () => [{ key: 'library', type: 'show', title: 'Library', icon: artwork }],
            getPlaylists: async () => [{ key: 'playlist', title: 'Playlist', icon: artwork }],
            getNested: async (s, item, library, errors) => {
                calls.push([s.name, item.key, library])
                if (item.key === 'album') errors.push('Synthetic track warning')
                return nested[item.key].map((x) => ({ ...x }))
            }
        },
        dizquetv: { getPlexServers: async () => [server] },
        commonProgramTools: { getProgramDisplayTitle: (item) => item.title },
        onFinish: (items) => completed.push(items)
    })
    app.mount(root)
    await settle()
    browse(root, 'Library').props.onClick()
    await settle()
    browse(root, 'Shows').props.onClick()
    await settle()
    assert(text(root).includes('Show - Season 2'))
    assert(calls.some((call) => call[1] === 'show' && call[2] === false))
    button(root, 'Add Library').props.onClick()
    await settle()
    assert.deepStrictEqual(calls.filter((call) => call[1] === 'library'), [['Synthetic', 'library', true]])
    assert(!calls.some((call) => call[1] === 'genre' || call[1] === 'movies'))
    assert(text(root).includes('Synthetic track warning'))
    browse(root, 'Playlists').props.onClick()
    await settle()
    button(root, 'Add Playlist').props.onClick()
    await settle()
    button(root, 'Done').props.onClick()
    assert.deepStrictEqual(completed[0].map((item) => item.title), ['Movie', 'Episode', 'Track', 'Track', 'Movie', 'Episode'])
    assert(completed[0].every((item) => item.serverKey === 'Synthetic' && !('server' in item)))
    assert.strictEqual(completed[0][0].icon, artwork)
    assert.strictEqual(completed[0][0].file, '/synthetic/movie')
    assert.strictEqual(completed[0][0].plexFile, '/library/movie')
    assert.strictEqual(completed[0][0].summary, 'Summary')
    assert.strictEqual(completed[0][1].episodeIcon, artwork)
    assert.strictEqual(completed[0][1].seasonIcon, artwork)
    assert.strictEqual(completed[0][1].showIcon, artwork)
    assert.strictEqual(completed[0][1].ratingKey, '42')
    assert.strictEqual(movie.server, server, 'selection must not mutate service data')
    app.unmount()
}

async function testSourceAndErrors() {
    const root = node('root')
    const slow = deferred()
    const servers = [{ name: 'First' }, { name: 'Second' }]
    let firstLoads = 0
    let failBrowse = true
    const app = renderer.createApp(PlexLibrary, {
        visible: true,
        plex: {
            getLibrary: async (server) => {
                if (server.name === 'First' && ++firstLoads === 1) return slow.promise
                return [{ key: server.name, title: server.name + ' Library', type: 'movie' }]
            },
            getPlaylists: async () => [],
            getNested: async (server, item) => {
                if (failBrowse) throw new Error('synthetic failure')
                return [{ key: 'movie', title: server.name + ' Movie', type: 'movie' }]
            }
        },
        dizquetv: {
            getPlexServers: async () => servers,
            getAllShowsInfo: async () => { throw new Error('synthetic failure') }
        },
        commonProgramTools: { getProgramDisplayTitle: (item) => item.title }
    })
    app.mount(root)
    await settle()
    const source = find(root, (x) => x.type === 'select' && x.props.id === 'source-selector')
    source.props.onChange({ target: { value: '1' } })
    await settle()
    assert(text(root).includes('Second Library'))
    slow.resolve([{ key: 'old', title: 'Stale Library', type: 'movie' }])
    await settle()
    assert(!text(root).includes('Stale Library'))
    browse(root, 'Second Library').props.onClick()
    await settle()
    assert(text(root).includes('Unable to browse item: Second Library'))
    failBrowse = false
    browse(root, 'Second Library').props.onClick()
    await settle()
    assert(text(root).includes('Second Movie'))
    source.props.onChange({ target: { value: '2' } })
    await settle()
    assert(text(root).includes('Unable to load source.'))
    app.unmount()
}

async function testExternalHide() {
    const root = node('root')
    const first = deferred()
    const second = deferred()
    const visible = vue.ref(true)
    let calls = 0
    const completed = []
    const props = {
        plex: {
            getLibrary: async () => [{ key: 'library', type: 'show', title: 'Library' }],
            getPlaylists: async () => [],
            getNested: async (server, item) => item.key === 'library'
                ? [{ key: 'show', type: 'show', title: 'Show' }]
                : (++calls === 1 ? first.promise : second.promise)
        },
        dizquetv: { getPlexServers: async () => [{ name: 'Synthetic' }] },
        commonProgramTools: { getProgramDisplayTitle: (item) => item.title },
        onFinish: (items) => completed.push(items)
    }
    const app = renderer.createApp({ setup: () => () => vue.h(PlexLibrary, { ...props, visible: visible.value }) })
    app.mount(root)
    await settle()
    browse(root, 'Library').props.onClick()
    await settle()
    button(root, 'Add Show').props.onClick()
    await settle()
    visible.value = false
    await vue.nextTick()
    visible.value = true
    await vue.nextTick()
    button(root, 'Add Show').props.onClick()
    await settle()
    assert.strictEqual(calls, 2)
    first.resolve([{ key: 'old', type: 'movie', title: 'Old' }])
    await settle()
    assert(button(root, 'Done').props.disabled)
    assert(!text(root).includes('Old'))
    second.resolve([{ key: 'new', type: 'movie', title: 'New' }])
    await settle()
    button(root, 'Done').props.onClick()
    assert.deepStrictEqual(completed[0].map((item) => item.title), ['New'])
    app.unmount()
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
