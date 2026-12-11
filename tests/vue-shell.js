const assert = require('assert')
const http = require('http')
const axios = require('axios')
const vue = require('vue')
const { createClients, createShell, createChildComponents, initI18n, mountShell } = require('../web/vue/shell')
const { parseHash, createRouter, ROUTES } = require('../web/vue/shell/router')
const Version = require('../web/vue/shell/version')
const { CHANNEL_CHILD_CONTRACT } = require('../web/vue/channel')
const PlexLibrary = require('../web/vue/plex-library')

function host() {
    const root = { children: [] }
    const renderer = vue.createRenderer({
        createElement: tag => ({ tag, props: {}, children: [], style: {}, addEventListener() {}, removeEventListener() {} }),
        createText: text => ({ text }),
        createComment: text => ({ comment: text }),
        setText: (node, text) => { node.text = text },
        setElementText: (node, text) => { node.children = [{ text, parent: node }] },
        patchProp: (node, key, old, value) => { node.props[key] = value },
        insert(node, parent, anchor) {
            if (node.parent) {
                const index = node.parent.children.indexOf(node)
                if (index >= 0) node.parent.children.splice(index, 1)
            }
            node.parent = parent
            const index = anchor ? parent.children.indexOf(anchor) : -1
            parent.children.splice(index < 0 ? parent.children.length : index, 0, node)
        },
        remove(node) {
            if (!node.parent) return
            const index = node.parent.children.indexOf(node)
            if (index >= 0) node.parent.children.splice(index, 1)
            node.parent = null
        },
        parentNode: node => node.parent,
        nextSibling: node => node.parent && node.parent.children[node.parent.children.indexOf(node) + 1]
    })
    return { root, renderer }
}

function nodes(node) { return [node, ...(node.children || []).flatMap(nodes)] }
function text(node) { return (node.text || '') + (node.children || []).map(text).join('') }
async function settle() {
    await new Promise(resolve => setTimeout(resolve, 25))
    await vue.nextTick()
}

async function run() {
    assert.deepStrictEqual(ROUTES, ['/guide', '/channels', '/library', '/player', '/browser-tv', '/settings', '/version', '/filler', '/custom-shows'])
    assert.deepStrictEqual(parseHash('#!/settings?x=1#plex'), { path: '/settings', anchor: 'plex', redirect: false })
    assert.strictEqual(parseHash('#!/unknown').redirect, true)
    assert.strictEqual(parseHash('#!/').redirect, true)
    assert.strictEqual(parseHash('').path, '/guide')
    const navigationWindow = new EventTarget()
    navigationWindow.location = { hash: '#!/channels', replace(hash) { this.hash = hash } }
    const navigations = []
    const pending = []
    const router = createRouter(navigationWindow, route => navigations.push(route.path))
    navigationWindow.addEventListener('dizquetv-before-navigate', event => {
        event.preventDefault()
        pending.push(event.detail)
    })
    const navigate = hash => {
        navigationWindow.location.hash = hash
        navigationWindow.dispatchEvent(new Event('hashchange'))
    }
    navigate('#!/guide')
    navigate('#!/settings')
    pending[0].proceed()
    assert.deepStrictEqual(navigations, ['/channels'], 'An older blocked navigation won the race')
    pending[1].cancel()
    assert.strictEqual(navigationWindow.location.hash, '#!/channels')
    navigate('#!/channels')
    pending[1].proceed()
    assert.strictEqual(navigations.at(-1), '/channels', 'Back navigation accepted an obsolete destination')
    navigate('#!/guide')
    const lastPending = pending.at(-1)
    router.dispose()
    lastPending.proceed()
    assert.strictEqual(navigations.at(-1), '/channels', 'Disposed router accepted a late navigation')
    let initConfig
    const newTranslations = {
        use() { return this },
        init(config, callback) { initConfig = config; callback(new Error('locale unavailable')) }
    }
    assert.strictEqual(await initI18n(newTranslations), newTranslations)
    assert.strictEqual(initConfig.backend.loadPath, '/locales/{{lng}}/{{ns}}.json')
    assert.deepStrictEqual(initConfig.ns, ['main'])
    assert.strictEqual(initConfig.fallbackLng, 'en')

    const calls = []
    const server = http.createServer((req, res) => {
        let body = ''
        req.on('data', chunk => { body += chunk })
        req.on('end', () => {
            calls.push({ method: req.method, url: req.url, body, headers: req.headers })
            if (req.url === '/api/plex-settings' && req.method === 'PUT') {
                res.writeHead(400, { 'Content-Type': 'application/json' })
                return res.end(JSON.stringify('synthetic error'))
            }
            const values = {
                '/api/channelNumbers': [], '/api/fillers': [], '/api/shows': [],
                '/api/version': { dizquetv: 'backend-fixture', ffmpeg: 'ffmpeg-fixture', nodejs: 'node-fixture' },
                '/api/guide/status': { lastUpdate: Date.now(), channelNumbers: [] },
                '/api/xmltv-settings': {}, '/api/settings/cache': { ready: true },
                '/api/plex-servers': []
            }
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(values[req.url] === undefined ? {} : values[req.url]))
        })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
        const request = axios.create({ baseURL: `http://127.0.0.1:${server.address().port}`, proxy: false })
        const clients = createClients({ request })
        const ports = createChildComponents(clients)
        assert.deepStrictEqual(Object.keys(ports).sort(), Object.keys(CHANNEL_CHILD_CONTRACT).sort())
        for (const [name, contract] of Object.entries(CHANNEL_CHILD_CONTRACT)) {
            assert(ports[name], `missing channel child ${name}`)
            if (name === 'plexLibrary') {
                for (const prop of contract.props) assert(prop in PlexLibrary.props, `PlexLibrary must accept ${prop}`)
                assert(PlexLibrary.emits.includes('finish'))
                continue
            }
            for (const prop of contract.props) {
                assert(prop in ports[name].props, `${name} must accept ${prop}`)
            }
            for (const event of contract.emits || []) {
                assert(ports[name].emits.includes(event), `${name} must emit ${event}`)
            }
        }
        assert.deepStrictEqual(await clients.dizquetv.getVersion(), { dizquetv: 'backend-fixture', ffmpeg: 'ffmpeg-fixture', nodejs: 'node-fixture' })
        await clients.dizquetv.addChannel({ number: 5, $$hashKey: 'ignored' })
        assert.strictEqual(calls.at(-1).body, '{"number":5}')
        assert.match(calls.at(-1).headers['content-type'], /application\/json/)
        await assert.rejects(clients.dizquetv.updatePlexSettings({}), error => error.status === 400 && error.data === 'synthetic error')
        assert.deepStrictEqual(await clients.dizquetv.getAllSettings(), { ready: true })
        const rejected = createClients({ request: () => Promise.reject(new Error('offline')) })
        await assert.rejects(rejected.dizquetv.getAllSettings(), /offline/)
        await assert.rejects(rejected.dizquetv.putSetting('key', 1), /offline/)
        const configurations = []
        const configured = createClients({ request: async config => {
            configurations.push(config)
            return { status: 204, data: {} }
        } })
        const upload = { syntheticFormData: true }
        await configured.dizquetv.uploadImage(upload)
        assert.strictEqual(configurations[0].data, upload)
        assert.strictEqual(configurations[0].headers['Content-Type'], undefined)
        await assert.rejects(configured.dizquetv.getAllSettings(), /204/)

        const listeners = new Set()
        const resizeListeners = new Set()
        const browser = {
            location: { hash: '#!/library', href: 'http://localhost/#!/library', replace(value) { this.hash = value } },
            addEventListener(type, cb) { (type === 'hashchange' ? listeners : resizeListeners).add(cb) },
            removeEventListener(type, cb) { (type === 'hashchange' ? listeners : resizeListeners).delete(cb) }
        }
        const locales = new Map()
        const translations = {
            isInitialized: true, t: key => `translated:${key}`,
            on(event, cb) {
                if (!locales.has(event)) locales.set(event, new Set())
                locales.get(event).add(cb)
            },
            off(event, cb) {
                const handlers = locales.get(event)
                if (handlers) {
                    handlers.delete(cb)
                    if (!handlers.size) locales.delete(event)
                }
            }
        }
        const previousWindow = global.window
        global.window = browser
        const { root, renderer } = host()
        const previousEventSource = global.EventSource
        const sources = []
        global.EventSource = class {
            constructor(url) { this.url = url; this.handlers = {}; this.closed = false; sources.push(this) }
            addEventListener(name, callback) { this.handlers[name] = callback }
            close() { this.closed = true }
        }
        const app = await mountShell(root, { window: browser, clients, i18next: translations, createApp: renderer.createApp })
        async function navigate(hash) {
            browser.location.hash = hash
            browser.location.href = `http://localhost/${hash}`
            for (const listener of listeners) listener()
            await settle()
        }
        try {
            assert(text(root).includes('translated:topMenu.guide'))
            assert(nodes(root).some(n => n.props && n.props.href === '#!/filler'))
            assert(nodes(root).some(n => n.props && n.props.href === '/api/channels.m3u'))
            const community = nodes(root).find(n => n.props?.class?.includes('community-links'))
            assert.deepStrictEqual(nodes(community).filter(n => n.tag === 'a').map(n => [n.props.href, n.props['aria-label']]), [
                ['https://github.com/MikeKemmerer/dizquetv', 'Git Repository'],
                ['https://www.reddit.com/r/dizqueTV', 'Subreddit']
            ])
            assert.strictEqual(sources.length, 1)
            assert.strictEqual(sources[0].url, 'api/events')
            sources[0].handlers.xmltv({ data: JSON.stringify({ level: 'info', message: 'synthetic toast' }) })
            await vue.nextTick()
            assert(text(root).includes('synthetic toast'))
            await navigate('#!/channels')
            assert(text(root).includes('Channels'))
            const add = nodes(root).find(n => n.props && n.props['aria-label'] === 'Create channel')
            add.props.onClick()
            await settle()
            assert(text(root).includes('Create Channel'))
            await navigate('#!/filler')
            assert(text(root).includes('Filler Lists'))
            await navigate('#!/custom-shows')
            assert(text(root).includes('Custom Shows'))
            await navigate('#!/settings#xmltv')
            assert(text(root).includes('XMLTV'))
            await navigate('#!/settings?source=test#hdhr')
            const hdhr = nodes(root).find(n => n.tag === 'button' && text(n) === 'HDHR')
            assert(hdhr && hdhr.props.class.includes('active'))
            await navigate('#!/player')
            assert(nodes(root).some(n => n.props && n.props.value === 'No channels found.'))
            await navigate('#!/version')
            const ui = nodes(root).find(n => n.props && n.props.id === 'bundled-ui-version')
            assert(ui)
            assert(text(root).includes('backend-fixture'))
            assert(text(ui).includes(require('../package.json').version))
            await navigate('#!/guide')
            assert(!nodes(root).some(n => n.props && n.props.id === 'bundled-ui-version'))
            await navigate('#!/invalid')
            assert.strictEqual(browser.location.hash, '#!/guide')
            assert.strictEqual(sources.length, 1)
        } finally {
            app.unmount()
            global.window = previousWindow
            global.EventSource = previousEventSource
        }
        assert.strictEqual(listeners.size, 0)
        assert.strictEqual(resizeListeners.size, 0)
        assert.strictEqual(locales.size, 0)
        assert.strictEqual(sources[0].closed, true)

        browser.location.hash = '#!/settings#hdhr'
        const deepHost = host()
        const guideCalls = calls.filter(call => call.url === '/api/guide/status').length
        const deepApp = await mountShell(deepHost.root, {
            window: browser, clients, i18next: translations, createApp: deepHost.renderer.createApp,
            Notifications: { render: () => vue.h('span') }
        })
        await settle()
        const initialHdhr = nodes(deepHost.root).find(n => n.tag === 'button' && text(n) === 'HDHR')
        assert(initialHdhr && initialHdhr.props.class.includes('active'))
        assert.strictEqual(calls.filter(call => call.url === '/api/guide/status').length, guideCalls)
        deepApp.unmount()

        const versionHost = host()
        const failedApp = versionHost.renderer.createApp(Version, { dizquetv: { getVersion: () => Promise.reject(new Error('offline')) } })
        failedApp.mount(versionHost.root)
        await settle()
        assert(nodes(versionHost.root).some(n => n.props && n.props.role === 'alert'))
        failedApp.unmount()
        const deferredHost = host()
        let resolveVersion
        const versionPromise = new Promise(resolve => { resolveVersion = resolve })
        const deferredApp = deferredHost.renderer.createApp(Version, { dizquetv: { getVersion: () => versionPromise } })
        deferredApp.mount(deferredHost.root)
        const ui = nodes(deferredHost.root).find(n => n.props && n.props.id === 'bundled-ui-version')
        resolveVersion({ dizquetv: 'backend', ffmpeg: 'ffmpeg', nodejs: 'node' })
        await versionPromise
        await vue.nextTick()
        assert.strictEqual(text(ui), require('../package.json').version)
        deferredApp.unmount()
        assert.strictEqual(typeof createShell, 'function')
    } finally {
        await new Promise(resolve => server.close(resolve))
    }
    console.log('Vue shell tests passed')
}

run().catch(error => { console.error(error); process.exitCode = 1 })
