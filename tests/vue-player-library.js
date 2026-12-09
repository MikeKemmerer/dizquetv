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
let routes
try {
    Module._load = function (request, parent, isMain) {
        if (request === 'vue') return { ...vue, createApp: renderer.createApp }
        return originalLoad.call(this, request, parent, isMain)
    }
    routes = require('../web/vue/routes')
} finally {
    Module._load = originalLoad
}

function findAll(item, predicate, result = []) {
    if (predicate(item)) result.push(item)
    for (const child of item.children) findAll(child, predicate, result)
    return result
}

function find(item, predicate) {
    return findAll(item, predicate)[0] || null
}

function textContent(item) {
    return item.text + item.children.map(textContent).join('')
}

async function settle() {
    await new Promise((resolve) => setImmediate(resolve))
    await vue.nextTick()
}

async function run() {
    global.window = { location: { href: 'http://localhost/#!/player' } }
    const requested = []
    const dizquetv = {
        getChannelNumbers: async () => [12, 2],
        getChannelDescription: async (number) => {
            requested.push(number)
            return { name: `Synthetic ${number}`, icon: `icon-${number}` }
        }
    }
    const root = node('root')
    let destroy
    routes.playerDirective(dizquetv).link({
        $on(event, callback) {
            assert.strictEqual(event, '$destroy')
            destroy = callback
        }
    }, [root])

    assert(find(root, (item) => item.props.class === 'loader'))
    await settle()
    assert.deepStrictEqual(requested.sort((a, b) => a - b), [2, 12])
    const channelSelect = find(root, (item) => item.type === 'select' && item.props.id === 'channel')
    assert(channelSelect)
    assert.deepStrictEqual(channelSelect.children.map((option) => option.props.value), ['', '2', '12'])
    channelSelect.props.onChange({ target: { value: '12' } })
    await vue.nextTick()
    assert.strictEqual(find(root, (item) => item.type === 'input' && item.props.value === 'http://localhost/video?channel=12') !== null, true)
    assert.strictEqual(find(root, (item) => item.type === 'a' && item.props.href === './media-player/12.m3u') !== null, true)

    const endpointSelect = find(root, (item) => item.type === 'select' && item.props.id === 'endpoint')
    endpointSelect.props.onChange({ target: { value: 'm3u8' } })
    await vue.nextTick()
    assert(find(root, (item) => item.type === 'input' && item.props.value === 'http://localhost/m3u8?channel=12'))
    assert(find(root, (item) => item.type === 'a' && item.props.href === './media-player/fast/12.m3u'))
    endpointSelect.props.onChange({ target: { value: 'radio' } })
    await vue.nextTick()
    assert(find(root, (item) => item.type === 'input' && item.props.value === 'http://localhost/radio?channel=12'))
    assert(find(root, (item) => item.type === 'a' && item.props.href === './media-player/radio/12.m3u'))
    destroy()
    assert.deepStrictEqual(root.children, [])

    for (const [href, base] of [
        ['https://example.test/#!/player?filter=one#details', 'https://example.test/'],
        ['https://example.test/?hostQuery=one#!/player?filter=two', 'https://example.test/'],
        ['https://example.test/dizquetv/#!/player?filter=one', 'https://example.test/dizquetv/'],
        ['https://example.test/dizquetv/index.html?hostQuery=one#!/player#details', 'https://example.test/dizquetv/']
    ]) {
        global.window.location.href = href
        const deepRoot = node('root')
        let destroyDeep
        routes.playerDirective(dizquetv).link({ $on: (_, callback) => { destroyDeep = callback } }, [deepRoot])
        await settle()
        find(deepRoot, item => item.type === 'select' && item.props.id === 'channel')
            .props.onChange({ target: { value: '12' } })
        const select = find(deepRoot, item => item.type === 'select' && item.props.id === 'endpoint')
        for (const [endpoint, playlist] of [
            ['video', './media-player/12.m3u'],
            ['m3u8', './media-player/fast/12.m3u'],
            ['radio', './media-player/radio/12.m3u']
        ]) {
            select.props.onChange({ target: { value: endpoint } })
            await vue.nextTick()
            const expected = `${base}${endpoint}?channel=12`
            assert(find(deepRoot, item => item.type === 'input' && item.props.value === expected), `${href}: ${expected}`)
            assert(find(deepRoot, item => item.type === 'a' && item.props.href === playlist))
            assert.strictEqual(new URL(playlist, href).href, new URL(playlist, base).href)
        }
        destroyDeep()
    }

    const libraryRoot = node('root')
    let destroyLibrary
    routes.libraryDirective(dizquetv).link({
        $on(event, callback) {
            assert.strictEqual(event, '$destroy')
            destroyLibrary = callback
        }
    }, [libraryRoot])
    assert(find(libraryRoot, (item) => item.type === 'a' && item.props.href === '#!/filler'))
    assert(find(libraryRoot, (item) => item.type === 'a' && item.props.href === '#!/custom-shows'))
    assert(textContent(libraryRoot).includes('Filler lists are collections of videos'))
    assert(textContent(libraryRoot).includes('Custom Shows are sequences of videos'))
    destroyLibrary()
    assert.deepStrictEqual(libraryRoot.children, [])

    const emptyRoot = node('root')
    routes.playerDirective({
        getChannelNumbers: async () => [],
        getChannelDescription: async () => { throw new Error('No channels should be requested') }
    }).link({ $on: () => {} }, [emptyRoot])
    await settle()
    assert(find(emptyRoot, (item) => item.type === 'input' && item.props.value === 'No channels found.'))
    assert.strictEqual(find(emptyRoot, (item) => item.type === 'a'), null)

    console.log('Vue player and library checks passed')
}

run().catch((error) => {
    console.error(error)
    process.exitCode = 1
})
