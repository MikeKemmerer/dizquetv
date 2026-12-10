const assert = require('assert')
const vue = require('vue')
const Version = require('../web/vue/shell/version')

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

function find(item, predicate) {
    if (predicate(item)) return item
    for (const child of item.children) {
        const match = find(child, predicate)
        if (match) return match
    }
    return null
}

async function checkVersion(mount) {
    let resolveVersion
    const request = new Promise((resolve) => { resolveVersion = resolve })
    const root = node('root')
    const destroy = mount({ getVersion: () => request }, root)

    const ui = find(root, (item) => item.props.id === 'bundled-ui-version')
    assert(ui)
    assert.equal(ui.text, require('../package.json').version)
    assert(find(root, (item) => item.text === 'dizqueTV-backend'))

    resolveVersion({ dizquetv: 'synthetic-backend', ffmpeg: 'synthetic-ffmpeg', nodejs: 'synthetic-node' })
    await request
    await vue.nextTick()
    for (const text of ['synthetic-backend', 'synthetic-ffmpeg', 'synthetic-node']) {
        assert(find(root, (item) => item.text === text))
    }
    assert.strictEqual(ui.text, require('../package.json').version)
    destroy()
    assert.deepStrictEqual(root.children, [])

    const failureRoot = node('root')
    const destroyFailure = mount({ getVersion: () => Promise.reject(new Error('synthetic failure')) }, failureRoot)
    await new Promise(resolve => setImmediate(resolve))
    await vue.nextTick()
    assert(find(failureRoot, (item) => item.props.role === 'alert'))
    assert.equal(find(failureRoot, (item) => item.props.class === 'loader'), null)
    destroyFailure()

    const refreshRoot = node('root')
    let finishInstalled
    const slowInstalled = new Promise(resolve => { finishInstalled = resolve })
    let installedCalls = 0
    const refreshes = []
    const destroyRefresh = mount({
        getVersion: async () => ++installedCalls === 1 ? {} : slowInstalled,
        getVersionUpdates: async refresh => {
            refreshes.push(refresh)
            return { rows: [], checkedAt: 0 }
        },
    }, refreshRoot)
    const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await vue.nextTick() }
    await flush()
    const button = find(refreshRoot, item => item.type === 'button')
    assert.equal(button.text, 'Check now')
    button.props.onClick()
    await flush()
    assert.equal(button.props['aria-disabled'], 'true', 'A slow installed-version lookup left refresh available')
    assert(!button.props.disabled, 'A pending refresh must remain keyboard focusable')
    button.props.onClick()
    assert.deepEqual(refreshes, [false, true])
    assert.equal(installedCalls, 2)
    finishInstalled({})
    await flush()
    assert.equal(button.text, 'Check now')
    destroyRefresh()
}

async function run() {
    await checkVersion((dizquetv, root) => {
        const app = renderer.createApp(Version, { dizquetv })
        app.mount(root)
        return () => app.unmount()
    })
    console.log('Vue version checks passed')
}

run().catch((error) => { console.error(error); process.exitCode = 1 })
