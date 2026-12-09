const assert = require('assert')
const http = require('http')
const vm = require('vm')
const path = require('path')
const esbuild = require('esbuild')
const express = require('express')
const i18next = require('i18next')
const middleware = require('i18next-http-middleware/cjs')
const configureServerI18n = require('../src/services/configure-server-i18n')

async function serverTests() {
    const translations = i18next.createInstance()
    const initialized = configureServerI18n(translations)
    // The application configures i18next before starting Express without awaiting it.
    assert.strictEqual(translations.isInitialized, true)
    assert.strictEqual(translations.t('event.server_started'), 'Server Started')
    await initialized
    assert.strictEqual(translations.t('api.plex_server_not_found'), 'Plex server not found.')
    assert.strictEqual(translations.t('tvGuide.xmltv_updated', { t: '12:34' }), 'XMLTV updated at server time 12:34')
    assert.strictEqual(translations.t('tvGuide.xmltv_updated', { t: '<test>' }), 'XMLTV updated at server time &lt;test&gt;')
    assert.strictEqual(translations.t('missing.fixture'), 'missing.fixture')

    const app = express()
    app.use(middleware.handle(translations, {}))
    app.get('/fixture', (req, res) => res.json({
        language: req.language,
        message: req.t('tvGuide.xmltv_updated', { t: req.query.time }),
        missing: req.t('missing.fixture')
    }))
    const server = http.createServer(app)
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
        function request(language, time) {
            return new Promise((resolve, reject) => {
                const path = `/fixture?time=${encodeURIComponent(time)}`
                const req = http.get({ host: '127.0.0.1', port: server.address().port, path, headers: { 'Accept-Language': language } }, res => {
                    let body = ''
                    res.setEncoding('utf8')
                    res.on('data', chunk => { body += chunk })
                    res.on('end', () => {
                        try { resolve({ status: res.statusCode, body: JSON.parse(body) }) } catch (error) { reject(error) }
                    })
                })
                req.on('error', reject)
            })
        }
        const [english, unsupported] = await Promise.all([
            request('en-US,en;q=0.9', 'first'),
            request('fr-FR,fr;q=0.9', '<second>')
        ])
        assert.deepStrictEqual(english, {
            status: 200, body: { language: 'en', message: 'XMLTV updated at server time first', missing: 'missing.fixture' }
        })
        assert.deepStrictEqual(unsupported, {
            status: 200, body: { language: 'en', message: 'XMLTV updated at server time &lt;second&gt;', missing: 'missing.fixture' }
        })
        assert.strictEqual(translations.language, 'en')
    } finally {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
}

function createHost(vue) {
    const root = { children: [] }
    const renderer = vue.createRenderer({
        createElement: tag => ({ tag, props: {}, children: [] }),
        createText: text => ({ text }),
        createComment: text => ({ text }),
        setText: (node, text) => { node.text = text },
        setElementText: (node, text) => { node.children = [{ text, parent: node }] },
        patchProp: (node, key, old, value) => { node.props[key] = value },
        insert(node, parent, anchor) {
            if (node.parent) {
                const previous = node.parent.children.indexOf(node)
                if (previous >= 0) node.parent.children.splice(previous, 1)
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

function text(node) {
    return (node.text || '') + (node.children || []).map(text).join('')
}

async function browserTests() {
    const result = await esbuild.build({
        stdin: {
            contents: "module.exports = { shell: require('./web/vue/shell'), i18next: require('i18next'), vue: require('vue') }",
            resolveDir: path.resolve(__dirname, '..')
        },
        bundle: true,
        platform: 'browser',
        conditions: ['browser'],
        mainFields: ['browser', 'main'],
        alias: { vue: 'vue/dist/vue.esm-bundler.js' },
        define: {
            __VUE_OPTIONS_API__: 'true',
            __VUE_PROD_DEVTOOLS__: 'false',
            __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false'
        },
        format: 'iife',
        globalName: 'bundledModules',
        write: false
    })
    const bundle = result.outputFiles[0].text

    const requests = []
    let releaseEnglish
    let failEnglish = false
    const englishReady = new Promise(resolve => { releaseEnglish = resolve })
    const fixtures = {
        '/locales/en/main.json': {
            topMenu: { guide: 'Fixture Guide', channels: 'Fixture Channels' },
            greeting: 'Hello {{name}}',
            fallbackOnly: 'English fallback'
        },
        '/locales/fr/main.json': { topMenu: { guide: 'Guide français' }, greeting: 'Bonjour {{name}}' }
    }
    const listeners = new Set()
    const browser = {
        location: { hash: '#!/channels', replace(hash) { this.hash = hash } },
        addEventListener(type, cb) { if (type === 'hashchange') listeners.add(cb) },
        removeEventListener(type, cb) { if (type === 'hashchange') listeners.delete(cb) }
    }
    const fetch = async url => {
        requests.push(url)
        if (url === '/locales/en/main.json') await englishReady
        const data = failEnglish && url === '/locales/en/main.json' ? undefined : fixtures[url]
        return {
            ok: !!data, status: data ? 200 : 404, statusText: data ? 'OK' : 'Not Found',
            text: async () => JSON.stringify(data)
        }
    }
    const context = vm.createContext({ window: browser, fetch, console, setTimeout, clearTimeout, URL, URLSearchParams })
    vm.runInContext(bundle, context)
    const { shell, vue, i18next: bundledI18next } = context.bundledModules
    const translations = bundledI18next.createInstance()

    let finished = false
    const initializing = shell.initI18n(translations).then(result => { finished = true; return result })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.strictEqual(finished, false, 'initialization must wait for the locale response')
    assert.deepStrictEqual(requests, ['/locales/en/main.json'])
    releaseEnglish()
    assert.strictEqual(await initializing, translations)
    assert.strictEqual(translations.isInitialized, true)
    assert.strictEqual(translations.t('topMenu.guide'), 'Fixture Guide')
    assert.strictEqual(translations.t('greeting', { name: '<Alice>' }), 'Hello &lt;Alice&gt;')
    assert.strictEqual(translations.t('unknown.key'), 'unknown.key')
    assert.strictEqual(await shell.initI18n(translations), translations)
    assert.strictEqual(requests.length, 1, 'reinitializing must not reload the locale')

    const { root, renderer } = createHost(vue)
    const app = await shell.mountShell(root, {
        window: browser, i18next: translations, clients: {}, createApp: renderer.createApp,
        Channels: { render: () => vue.h('span') },
        Notifications: { render: () => vue.h('span') }
    })
    try {
        assert.strictEqual(browser.i18next, translations)
        assert(text(root).includes('Fixture Guide'))
        assert.strictEqual(listeners.size, 1)
        await translations.changeLanguage('fr')
        await vue.nextTick()
        assert(requests.includes('/locales/fr/main.json'))
        assert.strictEqual(translations.t('greeting', { name: 'Alice' }), 'Bonjour Alice')
        assert.strictEqual(translations.t('fallbackOnly'), 'English fallback')
        assert(text(root).includes('Guide français'), 'languageChanged must rerender the shell')
        assert(text(root).includes('Fixture Channels'), 'missing French keys must fall back to English')
        await translations.changeLanguage('de')
        await vue.nextTick()
        assert(requests.includes('/locales/de/main.json'))
        assert.strictEqual(translations.t('topMenu.guide'), 'Fixture Guide')
        assert(text(root).includes('Fixture Guide'))
    } finally {
        app.unmount()
    }
    assert.strictEqual(listeners.size, 0)

    failEnglish = true
    const unavailable = bundledI18next.createInstance()
    assert.strictEqual(await shell.initI18n(unavailable), unavailable)
    assert.strictEqual(unavailable.isInitialized, true)
    assert.strictEqual(unavailable.t('topMenu.guide'), 'topMenu.guide')
}

async function run() {
    await serverTests()
    await browserTests()
    console.log('i18next compatibility tests passed')
}

run().catch(error => {
    console.error(error)
    process.exitCode = 1
})
