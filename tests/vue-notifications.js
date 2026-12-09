const assert = require('assert')
const vue = require('vue')
const Notifications = require('../web/vue/notifications')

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
        if (item.parent) item.parent.children.splice(item.parent.children.indexOf(item), 1)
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

async function run() {
    const original = {
        EventSource: global.EventSource,
        setTimeout: global.setTimeout,
        clearTimeout: global.clearTimeout,
        now: Date.now
    }
    let now = 0
    let nextTimer = 0
    const timers = new Map()
    const sources = []
    global.setTimeout = (callback, delay) => {
        const id = ++nextTimer
        timers.set(id, { callback, at: now + delay })
        return id
    }
    global.clearTimeout = (id) => timers.delete(id)
    Date.now = () => now
    global.EventSource = class {
        constructor(url) {
            this.url = url
            this.listeners = {}
            this.closed = 0
            sources.push(this)
        }
        addEventListener(type, callback) { this.listeners[type] = callback }
        close() { this.closed++ }
        emit(type, data) { this.listeners[type]({ data: JSON.stringify(data) }) }
    }

    async function advance(amount) {
        const target = now + amount
        for (;;) {
            let first = null
            for (const [id, timer] of timers) {
                if (timer.at <= target && (!first || timer.at < first.timer.at)) first = { id, timer }
            }
            if (!first) break
            now = first.timer.at
            timers.delete(first.id)
            first.timer.callback()
            await vue.nextTick()
        }
        now = target
        await vue.nextTick()
    }

    const root = node('root')
    const app = renderer.createApp(Notifications)
    const toastNodes = () => findAll(root, (item) => item.type === 'div' &&
        typeof item.props.class === 'string' && item.props.class.split(' ').includes('dizque-toast'))
    const texts = (item) => findAll(item, (child) => child.text !== '').map((child) => child.text)
    const hasClass = (item, name) => item.props.class.split(' ').includes(name)
    try {
        app.mount(root)
        assert.strictEqual(sources.length, 1)
        const first = sources[0]
        assert.strictEqual(first.url, 'api/events')
        assert.deepStrictEqual(Object.keys(first.listeners).sort(), ['heartbeat', 'lifecycle', 'settings-update', 'xmltv'])
        assert.deepStrictEqual(root.children[0].props.style, {
            position: 'fixed', top: '30px', right: '30px', width: '400px', zIndex: 1000000
        })

        first.emit('settings-update', { message: '<b>settings</b>', level: 'warning' })
        await vue.nextTick()
        let toast = toastNodes()[0]
        assert.deepStrictEqual(texts(toast), ['Settings Update', '×', '<b>settings</b>'])
        assert(hasClass(toast, 'bg-warning') && hasClass(toast, 'about-to-fade-in'))
        const button = findAll(toast, (item) => item.type === 'button')[0]
        assert.strictEqual(button.props['aria-label'], 'Close')
        assert.strictEqual(button.props['data-dismiss'], 'toast')
        assert.strictEqual(findAll(button, (item) => item.type === 'span')[0].props['aria-hidden'], 'true')

        await advance(99)
        assert(hasClass(toastNodes()[0], 'about-to-fade-in'))
        await advance(1)
        assert(hasClass(toastNodes()[0], 'fade-in'))
        await advance(899)
        assert(hasClass(toastNodes()[0], 'fade-in'))
        await advance(1)
        assert(!hasClass(toastNodes()[0], 'fade-in'))
        assert(hasClass(toastNodes()[0], 'bg-warning'))

        first.emit('xmltv', { message: 'guide', level: 'success' })
        first.emit('lifecycle', { message: 'server', level: 'danger' })
        await vue.nextTick()
        assert.deepStrictEqual(toastNodes().map(texts), [
            ['Settings Update', '×', '<b>settings</b>'],
            ['TV Guide', '×', 'guide'],
            ['Server', '×', 'server']
        ])
        assert(hasClass(toastNodes()[1], 'bg-success'))
        assert(hasClass(toastNodes()[2], 'bg-danger'))
        toastNodes()[1].props.onClick()
        await vue.nextTick()
        assert.deepStrictEqual(toastNodes().map(texts), [
            ['Settings Update', '×', '<b>settings</b>'],
            ['Server', '×', 'server']
        ])

        await advance(4000)
        first.emit('heartbeat', {})
        await advance(4999)
        assert.strictEqual(sources.length, 1)
        assert(!hasClass(toastNodes()[0], 'fade-out'))
        await advance(1)
        assert(hasClass(toastNodes()[0], 'fade-out'))
        assert(!hasClass(toastNodes()[1], 'fade-out'))
        await advance(1000)
        assert.deepStrictEqual(toastNodes().map(texts), [['Server', '×', 'server']])
        assert(hasClass(toastNodes()[0], 'fade-out'))
        await advance(1000)
        assert.strictEqual(toastNodes().length, 0)

        await advance(2999)
        assert.strictEqual(sources.length, 1)
        await advance(1)
        assert.strictEqual(first.closed, 1)
        assert.strictEqual(sources.length, 2)
        const second = sources[1]
        first.emit('heartbeat', {})
        first.emit('lifecycle', { message: 'stale', level: 'warning' })
        await vue.nextTick()
        assert.strictEqual(toastNodes().length, 0)
        await advance(9999)
        assert.strictEqual(sources.length, 2)
        await advance(1)
        assert.strictEqual(second.closed, 1)
        assert.strictEqual(sources.length, 3)

        const third = sources[2]
        third.emit('xmltv', { message: 'pending', level: 'info' })
        await vue.nextTick()
        const close = findAll(toastNodes()[0], (item) => item.type === 'button')[0]
        for (let item = close; item; item = item.parent) {
            if (item.props.onClick) item.props.onClick()
        }
        await vue.nextTick()
        assert.strictEqual(toastNodes().length, 0)
        assert.strictEqual(timers.size, 1)
        third.emit('xmltv', { message: 'pending on teardown', level: 'info' })
        await vue.nextTick()
        const callbacks = Array.from(timers.values(), (timer) => timer.callback)
        assert.strictEqual(timers.size, 2)
        app.unmount()
        assert.strictEqual(third.closed, 1)
        assert.strictEqual(timers.size, 0)
        third.emit('heartbeat', {})
        third.emit('lifecycle', { message: 'after unmount', level: 'danger' })
        for (const callback of callbacks) callback()
        await vue.nextTick()
        assert.strictEqual(sources.length, 3)
        assert.strictEqual(timers.size, 0)
        assert.deepStrictEqual(root.children, [])
        console.log('Vue notifications tests passed')
    } finally {
        global.EventSource = original.EventSource
        global.setTimeout = original.setTimeout
        global.clearTimeout = original.clearTimeout
        Date.now = original.now
    }
}

run().catch((error) => {
    console.error(error)
    process.exitCode = 1
})
