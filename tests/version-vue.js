const assert = require('assert')
const Module = require('module')
const vue = require('vue')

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

const originalLoad = Module._load
let directive
try {
    Module._load = function (request, parent, isMain) {
        if (request === 'vue') return { ...vue, createApp: renderer.createApp }
        return originalLoad.call(this, request, parent, isMain)
    }
    directive = require('../web/version-vue')
} finally {
    Module._load = originalLoad
}

function find(item, predicate) {
    if (predicate(item)) return item
    for (const child of item.children) {
        const match = find(child, predicate)
        if (match) return match
    }
    return null
}

async function run() {
    let resolveVersion
    const request = new Promise((resolve) => { resolveVersion = resolve })
    let destroy
    const root = node('root')
    directive({ getVersion: () => request }).link({
        $on: (event, callback) => { assert.strictEqual(event, '$destroy'); destroy = callback }
    }, [root])

    const ui = find(root, (item) => item.props.id === 'uiversion')
    assert(ui)
    assert(find(ui, (item) => item.props.class === 'loader'))
    assert(find(root, (item) => item.text === 'dizqueTV-backend'))

    // The independently loaded version.js owns the UI version cell.
    ui.children = []
    ui.text = 'synthetic-ui'
    resolveVersion({ dizquetv: 'synthetic-backend', ffmpeg: 'synthetic-ffmpeg', nodejs: 'synthetic-node' })
    await request
    await vue.nextTick()
    for (const text of ['synthetic-backend', 'synthetic-ffmpeg', 'synthetic-node']) {
        assert(find(root, (item) => item.text === text))
    }
    assert.strictEqual(ui.text, 'synthetic-ui')
    destroy()
    assert.deepStrictEqual(root.children, [])

    const failureRoot = node('root')
    let destroyFailure
    directive({ getVersion: () => Promise.reject(new Error('synthetic failure')) }).link({
        $on: (event, callback) => { destroyFailure = callback }
    }, [failureRoot])
    await vue.nextTick()
    assert(find(failureRoot, (item) => item.props.class === 'loader'))
    destroyFailure()
    console.log('Vue version checks passed')
}

run().catch((error) => { console.error(error); process.exitCode = 1 })
