const assert = require('assert')
const vue = require('vue')
const { Guide } = require('../web/vue/routes')

function node(type, text = '') {
    return { type, text, children: [], parent: null, props: {} }
}

const renderer = vue.createRenderer({
    createElement: (type) => node(type),
    createText: (text) => node('#text', text),
    createComment: (text) => node('#comment', text),
    setText: (item, text) => { item.text = text },
    setElementText: (item, text) => { item.text = text; item.children = [] },
    parentNode: (item) => item.parent,
    nextSibling: (item) => {
        if (!item.parent) return null
        const siblings = item.parent.children
        return siblings[siblings.indexOf(item) + 1] || null
    },
    insert: (item, parent, anchor) => {
        if (item.parent) {
            const siblings = item.parent.children
            siblings.splice(siblings.indexOf(item), 1)
        }
        item.parent = parent
        const index = anchor ? parent.children.indexOf(anchor) : -1
        parent.children.splice(index < 0 ? parent.children.length : index, 0, item)
    },
    remove: (item) => {
        if (item.parent) item.parent.children.splice(item.parent.children.indexOf(item), 1)
        item.parent = null
    },
    patchProp: (item, key, oldValue, value) => { item.props[key] = value }
})

function findAll(item, predicate, result = []) {
    if (predicate(item)) result.push(item)
    for (const child of item.children) findAll(child, predicate, result)
    return result
}

function find(item, predicate) {
    return findAll(item, predicate)[0] || null
}

async function settle() {
    await new Promise((resolve) => setImmediate(resolve))
    await vue.nextTick()
    await new Promise((resolve) => setImmediate(resolve))
    await vue.nextTick()
}

async function run() {
    const originalWindow = global.window
    const originalTimeout = global.setTimeout
    const originalClearTimeout = global.clearTimeout
    const originalInterval = global.setInterval
    const originalClearInterval = global.clearInterval
    const timeouts = new Map()
    const intervals = new Map()
    let timerId = 0
    global.setTimeout = (callback, delay) => {
        const id = ++timerId
        timeouts.set(id, { callback, delay })
        return id
    }
    global.clearTimeout = (id) => timeouts.delete(id)
    global.setInterval = (callback, delay) => {
        const id = ++timerId
        intervals.set(id, { callback, delay })
        return id
    }
    global.clearInterval = (id) => intervals.delete(id)

    try {
        let initialized = false
        let locale = 'es'
        const listeners = new Map()
        const i18next = {
            on(event, listener) {
                if (!listeners.has(event)) listeners.set(event, new Set())
                listeners.get(event).add(listener)
            },
            off(event, listener) {
                if (listeners.has(event)) listeners.get(event).delete(listener)
            },
            emit(event) {
                for (const listener of listeners.get(event) || []) listener()
            },
            t(key, values) {
                if (!initialized) return key
                if (key === 'guide.title') return locale === 'es' ? 'Guía' : 'Guide FR'
                if (key === 'guide.attempt_to_play_channel') {
                    return locale === 'es' ? `Reproducir ${values.title}` : `Lire ${values.title}`
                }
                return key
            }
        }
        global.window = { i18next }

        let resolveInitialStatus
        let delayedStatusCalls = 0
        const delayedLineups = []
        const delayedRoot = node('root')
        const delayedApp = renderer.createApp(Guide, {
            dizquetv: {
                getGuideStatus: () => {
                    delayedStatusCalls++
                    return new Promise((resolve) => { resolveInitialStatus = resolve })
                },
                getChannelLineup: async (number, from, to) => {
                    delayedLineups.push({ number, from, to })
                    return {
                        number,
                        name: `Synthetic ${number}`,
                        programs: []
                    }
                }
            }
        })
        delayedApp.mount(delayedRoot)
        await settle()
        assert.strictEqual(delayedStatusCalls, 1)
        const earlyZoomButton = find(delayedRoot, (item) => item.type === 'button' && item.props.title === 'Zoom in')
        earlyZoomButton.props.onClick()
        await settle()
        assert.strictEqual(delayedStatusCalls, 1)
        assert.deepStrictEqual(delayedLineups, [])
        resolveInitialStatus({ lastUpdate: Date.now(), channelNumbers: [7, 9] })
        await settle()
        assert.deepStrictEqual(delayedLineups.map((request) => request.number), [7, 9])
        assert(delayedLineups.every(({ from, to }) => to - from === 100 * 60 * 1000))
        assert.strictEqual(find(delayedRoot, (item) => item.type === 'td' && item.props.title === '7 - Synthetic 7') !== null, true)
        delayedApp.unmount()
        assert.deepStrictEqual(delayedRoot.children, [])

        const statusTime = Date.now()
        const requests = []
        let statusCalls = 0
        const dizquetv = {
            getGuideStatus: async () => {
                statusCalls++
                return { lastUpdate: statusTime, channelNumbers: [2, 12] }
            },
            getChannelLineup: async (number, from, to) => {
                requests.push({ number, from, to })
                return {
                    number,
                    name: `Synthetic ${number}`,
                    icon: `synthetic-${number}.png`,
                    programs: [{
                        start: new Date(from.getTime() - 60000).toISOString(),
                        stop: new Date(to.getTime() + 60000).toISOString(),
                        title: `Synthetic program ${number}`,
                        sub: { season: 2, episode: 3, title: 'Synthetic episode' }
                    }]
                }
            }
        }
        const root = node('root')
        const app = renderer.createApp(Guide, { dizquetv })
        app.mount(root)
        await settle()

        assert.strictEqual(statusCalls, 1)
        assert.strictEqual(requests.length, 2)
        assert.deepStrictEqual(requests.map((request) => request.number), [2, 12])
        assert(requests.every(({ from, to }) => to - from === 190 * 60 * 1000))
        assert(find(root, (item) => item.type === 'h5' && item.text === 'Guide'))
        assert.strictEqual(listeners.get('initialized').size, 1)
        assert.strictEqual(listeners.get('languageChanged').size, 1)

        initialized = true
        i18next.emit('initialized')
        await vue.nextTick()
        assert(find(root, (item) => item.type === 'h5' && item.text === 'Guía'))

        assert(find(root, (item) => item.type === 'td' && item.props.title === '2 - Synthetic 2'))
        assert(find(root, (item) => item.text === 'Synthetic program 2'))
        assert(find(root, (item) => item.text === 'S02 · E03'))
        assert(find(root, (item) => item.text === 'Synthetic episode'))
        assert(find(root, (item) => item.type === 'div' && item.props.class === 'tv-guide-now'))

        const channelRow = find(root, (item) => item.type === 'tr' && item.props.onMouseover)
        channelRow.props.onMouseover()
        await vue.nextTick()
        const playLink = find(root, (item) => item.type === 'a' && item.props.href === '/media-player/2.m3u')
        assert(playLink)
        assert.strictEqual(playLink.props.title, 'Reproducir 2 - Synthetic 2')
        locale = 'fr'
        i18next.emit('languageChanged')
        await vue.nextTick()
        assert(find(root, (item) => item.type === 'h5' && item.text === 'Guide FR'))
        assert.strictEqual(find(root, (item) => item.type === 'a' && item.props.href === '/media-player/2.m3u').props.title, 'Lire 2 - Synthetic 2')
        assert(find(root, (item) => item.type === 'th' && item.props.class === 'hour odd'))

        const earlierButton = find(root, (item) => item.type === 'button' && item.props.title === 'Earlier')
        const beforeBack = requests[0].from.getTime()
        earlierButton.props.onClick()
        await settle()
        assert.strictEqual(requests.length, 4)
        assert(requests[2].from.getTime() < beforeBack)

        const zoomInButton = find(root, (item) => item.type === 'button' && item.props.title === 'Zoom in')
        zoomInButton.props.onClick()
        await settle()
        assert.strictEqual(requests.length, 6)
        assert(requests[4].to - requests[4].from === 100 * 60 * 1000)

        assert(Array.from(timeouts.values()).some((timer) => timer.delay === 60000))
        assert(Array.from(intervals.values()).some((timer) => timer.delay === 10000))
        const poll = Array.from(timeouts.values()).find((timer) => timer.delay === 60000)
        poll.callback()
        await settle()
        assert.strictEqual(statusCalls, 2)

        app.unmount()
        assert.deepStrictEqual(root.children, [])
        assert.strictEqual(timeouts.size, 0)
        assert.strictEqual(intervals.size, 0)
        assert.strictEqual(listeners.get('initialized').size, 0)
        assert.strictEqual(listeners.get('languageChanged').size, 0)
        console.log('Vue guide checks passed')
    } finally {
        if (typeof originalWindow === 'undefined') delete global.window
        else global.window = originalWindow
        global.setTimeout = originalTimeout
        global.clearTimeout = originalClearTimeout
        global.setInterval = originalInterval
        global.clearInterval = originalClearInterval
    }
}

run().catch((error) => {
    console.error(error)
    process.exitCode = 1
})
