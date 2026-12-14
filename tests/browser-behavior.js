const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { build } = require('esbuild')
const unzipper = require('unzipper')

const root = path.resolve(__dirname, '..')
const syntheticToken = 'synthetic-token-not-a-credential'
const movie = {
    type: 'movie', title: 'Synthetic Film', key: '/library/metadata/1',
    ratingKey: '1', thumb: '/poster', duration: 3600000, year: 2020,
    Media: [{ Part: [{ key: '/synthetic/media', file: '/synthetic/film.mkv' }] }]
}

async function assertTextContrast(locator, property = 'color', minimum = 4.5) {
    const result = await locator.evaluate((element, property) => {
        const context = document.createElement('canvas').getContext('2d')
        function luminance(color) {
            context.fillStyle = color
            context.fillRect(0, 0, 1, 1)
            const values = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map(value => {
                value /= 255
                return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
            })
            return values[0] * 0.2126 + values[1] * 0.7152 + values[2] * 0.0722
        }
        const foreground = luminance(getComputedStyle(element)[property])
        let surface = element
        if (document.documentElement.dataset.theme === 'dark') {
            while (surface && getComputedStyle(surface).backgroundColor === 'rgba(0, 0, 0, 0)') surface = surface.parentElement
        } else if (!element.classList.contains('btn-primary')) surface = null
        const background = surface ? luminance(getComputedStyle(surface).backgroundColor) : 1
        return { ratio: (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05),
            foreground: getComputedStyle(element)[property], background: surface ? getComputedStyle(surface).backgroundColor : 'white' }
    }, property)
    assert(result.ratio >= minimum, `New status or control ${property} has insufficient contrast: ${JSON.stringify(result)}`)
}

async function run() {
    // Chromium and Playwright get an owned scratch directory and never touch app data.
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dizquetv-browser-test-'))
    const previousTmp = process.env.TMPDIR
    process.env.TMPDIR = scratch
    const { chromium } = require('playwright')
    let server, context
    const channels = new Map()
    const writes = []
    const guideRequests = []
    const plexRequests = []
    const unexpected = []
    const blocked = []
    const pageErrors = []
    let externalRevision = 0
    let updateMode = 'current'
    let fillerDecisionMode = 'empty'
    let sourceMode = 'disabled', failSourceSave = false, sourceChecks = 0
    const generatorJobs = []
    let fillerInUse = false, clipDeletes = 0
    let generatorInputs = 0
    let exposeGenreSample = false
    let releaseLogo
    const delayedLogo = new Promise(resolve => { releaseLogo = resolve })
    try {
        const bundle = await build({
            entryPoints: [path.join(root, 'web/app.js')], bundle: true, write: false,
            platform: 'browser', conditions: ['browser'], mainFields: ['browser', 'main'],
            alias: { vue: 'vue/dist/vue.esm-bundler.js' },
            define: {
                __VUE_OPTIONS_API__: 'true', __VUE_PROD_DEVTOOLS__: 'false',
                __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false'
            }
        })
        const archives = await Promise.all(['bootstrap-4.4.1-dist', 'fontawesome-free-5.15.4-web']
            .map(name => unzipper.Open.file(path.join(root, 'resources', `${name}.zip`))))
        let origin
        server = http.createServer(async (req, res) => {
            const url = new URL(req.url, origin)
            const send = (status, data, type = 'application/json') => {
                res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' })
                res.end(type === 'application/json' && !Buffer.isBuffer(data) ? JSON.stringify(data) : data)
            }
            const pathname = url.pathname
            try {
                if (pathname === '/bundle.js') return send(200, bundle.outputFiles[0].contents, 'text/javascript')
                if (pathname === '/version.js') return send(200, '', 'text/javascript')
                if (pathname === '/api/events') { res.writeHead(204); return res.end() }
                if (pathname === '/api/instance') return send(200, {
                    id: 'synthetic-instance', name: 'Synthetic test instance', version: '2.0.0-beta.8',
                })
                const sourcePath = pathname.match(/^\/api\/channel-sources\/(\d+)(?:\/([^/]+)\/check)?$/)
                if (sourcePath) {
                    if (sourceMode === 'disabled') return send(503, { error: 'SOURCE_API_DISABLED' })
                    if (sourceMode === 'offline') return send(503, { error: 'SOURCE_UNAVAILABLE' })
                    if (req.method !== (sourcePath[2] ? 'POST' : 'GET')) {
                        unexpected.push(`${req.method} ${pathname}: unexpected source mutation`)
                        return send(405, {})
                    }
                    const number = Number(sourcePath[1]), channel = channels.get(number)
                    if (!channel) return send(404, { error: 'SOURCE_NOT_FOUND' })
                    if (sourcePath[2]) {
                        let text = ''
                        for await (const chunk of req) text += chunk
                        const { expected } = JSON.parse(text)
                        if (expected.revision !== `revision-${writes.length}-${externalRevision}`) return send(409, { error: 'SOURCE_CONFLICT' })
                        sourceChecks++; externalRevision++
                        return send(200, { sourceId: sourcePath[2], added: 2 })
                    }
                    return send(200, {
                        id: `synthetic-${number}`, revision: `revision-${writes.length}-${externalRevision}`, instance: 'synthetic-instance',
                        sources: (channel._followedSources?.sources || []).map(source => ({
                            ...source, initialized: sourceChecks > 0, checking: false,
                            lastAttempt: sourceChecks ? 1704067200000 : null, lastSuccess: sourceChecks ? 1704067200000 : null,
                            nextCheckAt: null, counts: { imported: sourceChecks * 2, queued: sourceChecks * 2, unaired: sourceChecks * 2 },
                        })), automation: { configured: Boolean(channel._sourceAutomation),
                            enabled: Boolean(channel._sourceAutomation?.enabled), waitingForSources: !sourceChecks,
                            pending: null },
                    })
                }
                const fillerDecisionPath = pathname.match(/^\/api\/channel-editor\/(\d+)\/filler-decision$/)
                if (fillerDecisionPath) {
                    if (req.method !== 'GET') {
                        unexpected.push(`${req.method} ${pathname}: unexpected filler diagnostic mutation`)
                        return send(405, {})
                    }
                    if (fillerDecisionMode === 'error') return send(503, {})
                    return send(200, {
                        id: `synthetic-${fillerDecisionMode === 'wrong-channel' ? 99 : fillerDecisionPath[1]}`,
                        instance: 'synthetic-instance',
                        decision: fillerDecisionMode === 'empty' ? null : {
                            at: 1704067200000, windowMs: 75000, outcome: 'clip', title: 'Synthetic station ID',
                            reasons: [{ title: 'Synthetic promo', reason: 'clip-cooldown', value: 45000 },
                                { title: 'Other ID', reason: 'weighted-draw' }],
                        },
                    })
                }
                const editorPath = pathname.match(/^\/api\/channel-editor\/(\d+)$/)
                const channelSettings = pathname.match(/^\/api\/channel-editor\/(\d+)\/(hard-breaks|generated)$/)
                if (channelSettings && req.method === 'PUT') {
                    const channel = channels.get(Number(channelSettings[1]))
                    let text = ''
                    for await (const chunk of req) text += chunk
                    const payload = JSON.parse(text)
                    if (!channel || payload.expected.revision !== `revision-${writes.length}-${externalRevision}`) {
                        return send(409, { error: 'Reopen the channel to load the latest settings.' })
                    }
                    externalRevision++
                    if (channelSettings[2] === 'hard-breaks') channel._hardBreaks = payload.rules && { rules: payload.rules }
                    else channel._generatedChannel = payload.definition
                    return send(200, { revision: `revision-${writes.length}-${externalRevision}` })
                }
                if (pathname === '/api/generated-channels/music') {
                    const profile = url.searchParams.get('profile')
                    const homeProfile = url.searchParams.get('homeProfile')
                    if (url.searchParams.get('server') === 'home') {
                        if (homeProfile) return send(200, [{ id: '7', name: `Home songs ${homeProfile}` }])
                        return send(200, [{ id: 'connected', name: 'Owner' }, { id: '2', name: 'Second user' },
                            { id: '4', name: 'Protected user' }, { id: '5', name: 'Unshared user', unavailable: true }])
                    }
                    if (profile === 'primary') return send(200, [{ id: '7', name: 'Primary songs' }])
                    if (profile === 'shared') return send(200, [{ id: '7', name: 'Shared songs' }])
                    return send(200, [{ id: 'primary', name: 'Primary server' }, { id: 'shared', name: 'Shared server' },
                        { id: 'home', name: 'Home server', homeProfiles: true }])
                }
                if (pathname === '/api/generated-channels/weather/locations' && req.method === 'POST') {
                    let body = ''
                    for await (const chunk of req) body += chunk
                    const { query } = JSON.parse(body)
                    if (query === 'Offline') return send(502, { error: 'Location lookup is unavailable. Try again or enter coordinates manually.' })
                    if (query === 'Springfield') return send(200, [
                        { name: 'Springfield, Illinois', latitude: 39.8, longitude: -89.6 },
                        { name: 'Springfield, Missouri', latitude: 37.2, longitude: -93.3 },
                    ])
                    if (query === '02108') return send(200, [{ name: 'Boston, Massachusetts', latitude: 42.36, longitude: -71.06 }])
                    return send(200, [])
                }
                if (editorPath) {
                    const number = Number(editorPath[1]), channel = channels.get(number) || null
                    return send(200, { channel, id: channel ? `synthetic-${number}` : null,
                        revision: channel ? `revision-${writes.length}-${externalRevision}` : null, instance: 'synthetic-instance' })
                }
                if (pathname === '/api/channel-recovery') return send(200, [])
                if (/^\/api\/channel-recovery\/[^/]+$/.test(pathname)) return send(200, {
                    versions: [{ revision: 'saved-fixture', savedAt: '2024-01-01T00:00:00Z', name: 'Historical synthetic channel', programs: 1 }],
                })
                if (pathname === '/api/channel-recovery/synthetic-7/saved-fixture') return send(200, {
                    ...channels.get(7), name: 'Historical synthetic channel',
                    ...(channels.get(7)._sourceAutomation ? { _sourceAutomation: {
                        ...channels.get(7)._sourceAutomation,
                        recipe: { ...channels.get(7)._sourceAutomation.recipe, seed: 'Historical recipe is not current' },
                    } } : {}),
                })
                if (pathname === '/api/version') return send(200, {
                    dizquetv: '2.0.0-beta.999', nodejs: 'v24.11.0', ffmpeg: '7.1',
                })
                if (pathname === '/api/version/updates') {
                    if (updateMode === 'error') return send(503, { error: 'Synthetic provider failure' })
                    if (url.searchParams.get('refresh') === '1') updateMode = 'stale'
                    return send(200, { checkedAt: 1704067200000, failed: updateMode === 'stale', rows: [
                        { name: 'dizqueTV', installed: '2.0.0-beta.999', latest: '2.0.0-beta.1000', status: 'update',
                            url: 'https://github.com/MikeKemmerer/dizquetv/releases' },
                        { name: 'Node.js', status: 'managed' }, { name: 'FFmpeg', status: 'managed' },
                        { name: 'synthetic-ranged-package', installed: '1.0.0', latest: '1.1.0',
                            status: updateMode === 'stale' ? 'failed' : 'update', stale: updateMode === 'stale',
                            checkedAt: 1704067100000, detail: updateMode === 'stale' ? 'Synthetic provider rate limit' : '',
                            required: '^1.0.0', url: 'https://www.npmjs.com/package/synthetic-ranged-package' },
                        { name: 'synthetic-fixed-package', status: 'managed' },
                    ] })
                }
                const logo = pathname.match(/^\/synthetic-logo\/(portrait|wide|square|delayed|broken)\.svg$/)
                if (logo) {
                    if (logo[1] === 'broken') return send(404, '')
                    if (logo[1] === 'delayed') await delayedLogo
                    const [width, height] = {
                        portrait: [200, 3000], wide: [2400, 160],
                        square: [1024, 1024], delayed: [600, 900]
                    }[logo[1]]
                    return send(200, `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="navy"/></svg>`, 'image/svg+xml')
                }
                if (pathname === '/api/channelNumbers') return send(200, [...channels.keys()])
                if (pathname === '/api/ffmpeg-settings') return send(200, { targetResolution: '1920x1080' })
                if (pathname === '/api/fillers') return send(200, [])
                if (pathname === '/api/filler-generator/jobs') return send(200, generatorJobs)
                if (generatorJobs.some(job => pathname === `/api/filler-generator/clips/${job.id}/usage`)) {
                    return send(200, { revision: fillerInUse ? 'used' : 'unused',
                        lists: fillerInUse ? [{ id: 'list-1', name: 'Evening filler' }] : [],
                        channels: fillerInUse ? [{ number: 7, name: 'Evening channel', fallback: 1 }] : [] })
                }
                if (req.method === 'DELETE' && generatorJobs.some(job => pathname === `/api/filler-generator/clips/${job.id}`)) {
                    clipDeletes++
                    if (req.headers['x-filler-usage-revision'] !== (fillerInUse ? 'used' : 'unused')) {
                        return send(409, { error: 'FILLER_USAGE_CHANGED' })
                    }
                    generatorJobs.splice(generatorJobs.findIndex(job => pathname.endsWith(job.id)), 1)
                    return send(204)
                }
                if (req.method === 'GET' && process.env.FILLER_CLIP_FIXTURE_PATH &&
                    generatorJobs.some(job => pathname === `/api/filler-generator/clips/${job.id}`)) {
                    return send(200, fs.readFileSync(process.env.FILLER_CLIP_FIXTURE_PATH), 'video/mp4')
                }
                if (pathname === '/api/filler-generator/inputs/audio' && req.method === 'POST') {
                    for await (const _ of req) { /* Synthetic fixture only. */ }
                    return send(201, { id: `clip-${++generatorInputs}`, name: req.headers['x-filler-name'],
                        duration: req.headers['x-filler-name'] === 'Second.wav' ? 190000 : 1275,
                        peaks: Array.from({ length: 120 }, (_, index) => 20 + index % 70) })
                }
                if (pathname === '/api/filler-generator/inputs/clip-2' && req.method === 'GET') {
                    const wav = Buffer.alloc(44 + 16000 * 190)
                    wav.write('RIFF', 0)
                    wav.writeUInt32LE(wav.length - 8, 4)
                    wav.write('WAVEfmt ', 8)
                    wav.writeUInt32LE(16, 16)
                    wav.writeUInt16LE(1, 20)
                    wav.writeUInt16LE(1, 22)
                    wav.writeUInt32LE(8000, 24)
                    wav.writeUInt32LE(16000, 28)
                    wav.writeUInt16LE(2, 32)
                    wav.writeUInt16LE(16, 34)
                    wav.write('data', 36)
                    wav.writeUInt32LE(wav.length - 44, 40)
                    const start = Number(req.headers.range?.match(/^bytes=(\d+)-$/)?.[1] || 0)
                    res.writeHead(206, { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes',
                        'Content-Range': `bytes ${start}-${wav.length - 1}/${wav.length}`, 'Content-Length': wav.length - start })
                    return res.end(wav.subarray(start))
                }
                if (/^\/api\/filler-generator\/jobs\/[0-9a-f-]+$/.test(pathname) && req.method === 'POST') {
                    let body = ''
                    for await (const chunk of req) body += chunk
                    const recipe = JSON.parse(body)
                    generatorJobs.push({ ...recipe, id: pathname.split('/').at(-1), state: 'ready' })
                    return send(202, generatorJobs.at(-1))
                }
                if (pathname === '/api/guide/now-next') {
                    if (url.searchParams.has('channel')) {
                        const sampledAt = Date.now()
                        return send(200, { sampledAt, updatedAt: sampledAt - 1000, freshUntil: sampledAt + 3600000,
                            timeZone: 'America/Los_Angeles',
                            channels: url.searchParams.get('channel') === '7'
                                ? { 7: { now: { title: 'Synthetic on air', episodeTitle: 'The Mystery Clock',
                                    summary: 'A clock stops at midnight.', start: new Date(sampledAt - 900000).toISOString(),
                                    stop: new Date(sampledAt + 2700000).toISOString() } } }
                                : {} })
                    }
                    return send(200, { updatedAt: Date.now(), channels: { 7: {
                        now: { title: 'Synthetic on air', episodeTitle: 'The Mystery Clock' }, next: { title: 'Synthetic up next' },
                    } } })
                }
                if (pathname === '/api/channel-editor/7/media-check' && req.method === 'POST') {
                    for await (const _ of req) { /* Synthetic fixture only. */ }
                    return send(200, { total: 1, next: null, results: [{ position: 1, title: 'Synthetic diagnostic movie',
                        media: 'metadata-only', durationDifference: 2000, englishFullSubtitles: false }] })
                }
                if (['/api/browser-tv/7', '/api/browser-tv/37'].includes(pathname) && process.env.BROWSER_TV_FIXTURE_PATH) {
                    return send(200, fs.readFileSync(process.env.BROWSER_TV_FIXTURE_PATH),
                        'video/mp4; codecs="avc1.42C01F, mp4a.40.2"')
                }
                if (pathname === '/api/plex-servers') {
                    return send(200, [{ _id: 'synthetic-record', name: 'Synthetic Plex', uri: origin, accessToken: syntheticToken }])
                }
                if ((pathname === '/api/channel' || pathname === '/api/channel-editor') && ['POST', 'PUT'].includes(req.method)) {
                    let body = ''
                    for await (const chunk of req) {
                        body += chunk
                        if (body.length > 1000000) throw new Error('Request body too large')
                    }
                    const payload = JSON.parse(body)
                    const channel = pathname === '/api/channel-editor' ? payload.channel : payload
                    if (payload.generatedDefinition) {
                        assert.equal(pathname, '/api/channel-editor')
                        assert.equal(payload.expected.id, null)
                        assert.deepEqual(channel.programs, [])
                        channel._generatedChannel = payload.generatedDefinition
                        channel.programs = [{ isOffline: true, duration: 86400000 }]
                    }
                    if (pathname === '/api/channel-editor' && payload.expected.id &&
                        payload.expected.revision !== `revision-${writes.length}-${externalRevision}`) {
                        return send(409, { error: 'Synthetic newer saved revision' })
                    }
                    if (payload.sourceEdits) {
                        if (failSourceSave) { failSourceSave = false; return send(500, { error: 'SOURCE_OPERATION_FAILED' }) }
                        const previous = channels.get(Number(channel._originalChannelNumber ?? channel.number))
                        const sources = structuredClone(previous?._followedSources?.sources || [])
                        for (const addition of payload.sourceEdits.add) sources.push({
                            ...addition.source, id: addition.id, paused: false, imported: [], queue: [], seeded: [], catalog: [],
                        })
                        for (const pause of payload.sourceEdits.pause) sources.find(source => source.id === pause.id).paused = pause.paused
                        channel._followedSources = { version: 1, sources }
                        channel._sourceAutomation = { ...previous?._sourceAutomation,
                            recipe: payload.sourceEdits.recipe || previous?._sourceAutomation?.recipe,
                            enabled: payload.sourceEdits.enabled ?? previous?._sourceAutomation?.enabled,
                            horizonDays: payload.sourceEdits.horizonDays ?? previous?._sourceAutomation?.horizonDays }
                    }
                    writes.push({ method: pathname === '/api/channel-editor' ? payload.expected.id ? 'PUT' : 'POST' : req.method,
                        channel: structuredClone(channel), ...(payload.sourceEdits ? { sourceEdits: structuredClone(payload.sourceEdits) } : {}) })
                    if (channel._originalChannelNumber !== undefined && Number(channel._originalChannelNumber) !== Number(channel.number)) {
                        channels.delete(Number(channel._originalChannelNumber))
                    }
                    channels.set(Number(channel.number), structuredClone(channel))
                    return send(200, channel)
                }
                const channelPath = pathname.match(/^\/api\/channel\/(description|programless|programs)\/(\d+)$/)
                if (channelPath) {
                    const channel = channels.get(Number(channelPath[2]))
                    if (!channel) return send(404, { error: 'Missing synthetic channel' })
                    if (channelPath[1] === 'programs') return send(200, channel.programs)
                    if (channelPath[1] === 'description') {
                        return send(200, { number: channel.number, name: channel.name, icon: channel.icon })
                    }
                    const { programs, ...rest } = channel
                    return send(200, rest)
                }
                if (pathname === '/api/guide/status') {
                    return send(200, { lastUpdate: 1, channelNumbers: [...channels.keys()] })
                }
                const guidePath = pathname.match(/^\/api\/guide\/channels\/(\d+)$/)
                if (guidePath) {
                    const channel = channels.get(Number(guidePath[1]))
                    const from = new Date(url.searchParams.get('dateFrom'))
                    const to = new Date(url.searchParams.get('dateTo'))
                    guideRequests.push({ from: from.getTime(), to: to.getTime() })
                    return send(200, {
                        number: channel.number, name: channel.name, icon: channel.icon,
                        programs: [{ start: new Date(from.getTime() - 60000).toISOString(),
                            stop: new Date(to.getTime() + 60000).toISOString(), title: movie.title }]
                    })
                }
                const plex = {
                    '/library/sections': { Directory: [{ key: '1', title: 'Synthetic Movies', composite: '/art', type: 'movie' },
                        ...(sourceMode === 'disabled' ? [] : [{ key: '2', title: 'Synthetic Series', type: 'show' }])] },
                    '/library/sections/1/genre': { Directory: exposeGenreSample ? [{
                        title: 'Adventure', type: 'genre', fastKey: '/library/sections/1/all?genre=1'
                    }] : [] },
                    '/library/sections/2/genre': { Directory: [] },
                    '/playlists': { Metadata: [] },
                    '/library/sections/1/all': { librarySectionID: '1', viewGroup: 'movie', Metadata: [movie] },
                    '/library/sections/1/collections': { Metadata: [] }
                }
                if (Object.hasOwn(plex, pathname)) {
                    plexRequests.push(pathname)
                    assert.equal(req.headers['x-plex-token'], syntheticToken)
                    return send(200, { MediaContainer: plex[pathname] })
                }
                const archived = archives.flatMap(archive => archive.files)
                    .find(entry => entry.type === 'File' && entry.path === pathname.slice(1))
                if (archived) {
                    const type = pathname.endsWith('.css') ? 'text/css' : 'application/octet-stream'
                    return send(200, await archived.buffer(), type)
                }
                const resource = {
                    '/custom.css': 'default-custom.css', '/favicon.svg': 'favicon.svg',
                    '/images/dizquetv.png': 'dizquetv.png'
                }[pathname]
                if (resource) {
                    return send(200, fs.readFileSync(path.join(root, 'resources', resource)),
                        pathname.endsWith('.css') ? 'text/css' : 'application/octet-stream')
                }
                const relative = pathname === '/' ? 'index.html' : pathname.slice(1)
                const base = path.join(root, 'web/public')
                const file = path.resolve(base, relative)
                if (file.startsWith(base + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
                    const ext = path.extname(file)
                    const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }[ext] || 'application/octet-stream'
                    return send(200, fs.readFileSync(file), type)
                }
                unexpected.push(`${req.method} ${pathname}`)
                return send(404, { error: 'Unexpected request' })
            } catch (error) {
                unexpected.push(`${req.method} ${pathname}: ${error.message}`)
                if (!res.headersSent) send(500, { error: 'Fixture error' })
                else res.destroy()
            }
        })
        await new Promise((resolve, reject) => {
            server.once('error', reject)
            server.listen(0, '127.0.0.1', resolve)
        })
        origin = `http://127.0.0.1:${server.address().port}`
        const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined
        context = await chromium.launchPersistentContext(path.join(scratch, 'profile'), {
            headless: true, executablePath, timeout: 30000, serviceWorkers: 'block',
            args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
        })
        context.setDefaultTimeout(10000)
        context.setDefaultNavigationTimeout(15000)
        await context.route('**/*', route => {
            const url = route.request().url()
            if (new URL(url).origin === origin) return route.continue()
            blocked.push(url)
            return route.abort()
        })
        const page = context.pages()[0] || await context.newPage()
        page.on('pageerror', error => pageErrors.push(error.message))
        await page.goto(`${origin}/#!/channels`)
        await page.getByText('No channels found.', { exact: false }).waitFor()
        await page.getByRole('button', { name: 'Create channel' }).click()
        const editor = page.locator('.modal').filter({ hasText: 'Create Channel' }).first()
        await editor.locator('#channelNumber').fill('7')
        await editor.locator('#channelName').fill('Synthetic Channel')
        assert.equal(await editor.getByRole('button', { name: 'Add Channel' }).isDisabled(), true)
        await editor.getByRole('button', { name: 'Generated TV', exact: true }).press('Enter')
        await editor.getByRole('button', { name: 'Add generated channel' }).waitFor()
        await editor.getByRole('button', { name: 'Programming', exact: true }).click()
        await editor.getByRole('button', { name: '+', exact: true }).click()
        const library = page.getByRole('dialog', { name: 'Library' })
        await library.locator('.plex-panel button').filter({ hasText: 'Synthetic Movies' }).first().click()
        await library.locator('.plex-panel button').filter({ hasText: 'Synthetic Film (2020)' }).first().click()
        await library.getByText('Selected Items').waitFor()
        await library.locator('ul').filter({ hasText: 'Synthetic Film' }).last().waitFor()
        await library.getByRole('button', { name: 'Done', exact: true }).click()
        await editor.getByText('Total: 1', { exact: true }).waitFor()
        await editor.getByRole('button', { name: 'Add Channel', exact: true }).click()
        await page.getByRole('button', { name: 'Synthetic Channel', exact: true }).waitFor()
        assert.equal(writes.length, 1)
        assert.equal(writes[0].method, 'POST')
        assert.equal(Number(writes[0].channel.number), 7)
        assert.equal(writes[0].channel.programs[0].title, movie.title)
        assert.equal(writes[0].channel.programs[0].serverKey, 'Synthetic Plex')
        assert.equal(writes[0].channel.programs[0].file, '/synthetic/film.mkv')
        assert.equal(writes[0].sourceEdits, undefined, 'Add once unexpectedly saved a Follow')

        await page.reload()
        await page.getByRole('button', { name: 'Synthetic Channel', exact: true }).click()
        const edit = page.locator('.modal').filter({ hasText: 'Update Channel' }).first()
        await edit.getByRole('button', { name: 'Properties', exact: true }).click()
        assert.equal(await edit.locator('#channelName').inputValue(), 'Synthetic Channel')
        await edit.locator('#channelName').fill('Synthetic Edited')
        await edit.getByRole('button', { name: 'Programming', exact: true }).click()
        await edit.getByText('Total: 1', { exact: true }).waitFor()
        await edit.getByText('Synthetic Film', { exact: false }).first().waitFor()
        await edit.getByRole('button', { name: 'Update Channel', exact: true }).click()
        await page.getByRole('button', { name: 'Synthetic Edited', exact: true }).waitFor()
        assert.equal(writes.length, 2)
        assert.equal(writes[1].method, 'PUT')
        assert.equal(writes[1].channel.name, 'Synthetic Edited')
        assert.equal(writes[1].channel.programs[0].title, movie.title)
        await page.reload()
        await page.getByRole('button', { name: 'Synthetic Edited', exact: true }).waitFor()

        await page.goto(`${origin}/#!/guide`)
        await page.getByText('Synthetic Film', { exact: true }).first().waitFor()
        const row = page.locator('tr').filter({ has: page.locator('td[title="7 - Synthetic Edited"]') })
        await row.hover()
        assert.equal(await row.locator('a.play-channel').getAttribute('href'), '/media-player/7.m3u')
        assert.equal(guideRequests[0].to - guideRequests[0].from, 190 * 60000)
        await Promise.all([
            page.waitForResponse(response => response.url().includes('/api/guide/channels/7')),
            page.getByTitle('Zoom in').first().click()
        ])
        assert(guideRequests.some(request => request.to - request.from === 100 * 60000))

        await page.goto(`${origin}/#!/player`)
        await page.locator('select#channel').selectOption('7')
        assert(await page.getByRole('heading', { name: 'Browser TV' }).evaluate(heading =>
            Boolean(heading.compareDocumentPosition(document.querySelector('label[for="endpoint"]')) &
                Node.DOCUMENT_POSITION_FOLLOWING)))
        assert.equal(await page.getByLabel('URL to play:').count(), 1)
        const urlInput = page.locator('input[readonly]').last()
        assert.equal(await urlInput.inputValue(), `${origin}/video?channel=7`)
        assert.equal(await page.locator('a.player-button').getAttribute('href'), './media-player/7.m3u')
        for (const [endpoint, suffix] of [['m3u8', 'fast/'], ['radio', 'radio/']]) {
            await page.locator('select#endpoint').selectOption(endpoint)
            assert.equal(await urlInput.inputValue(), `${origin}/${endpoint}?channel=7`)
            assert.equal(await page.locator('a.player-button').getAttribute('href'), `./media-player/${suffix}7.m3u`)
        }
        channels.get(7).icon = '/synthetic-logo/portrait.svg'
        for (const [index, shape] of ['wide', 'square', 'delayed', 'broken', null].entries()) {
            const number = index + 8
            channels.set(number, {
                ...structuredClone(channels.get(7)), number,
                name: `Synthetic Channel ${number} with a deliberately long descriptive name`,
                icon: shape ? `/synthetic-logo/${shape}.svg` : ''
            })
        }
        await page.goto(`${origin}/#!/guide`, { waitUntil: 'domcontentloaded' })
        const guideRows = page.locator('.guide-channel-row')
        await page.waitForFunction(() => document.querySelectorAll('.guide-channel-row .guide-program').length === 6)
        const heights = () => guideRows.evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height))
        const beforeImages = await heights()
        assert(Math.max(...beforeImages) - Math.min(...beforeImages) < 1,
            `Rows differ before images finish loading: ${JSON.stringify(await guideRows.evaluateAll(rows =>
                rows.map(row => ({ height: row.getBoundingClientRect().height,
                    identity: row.querySelector('.guide-identity').getBoundingClientRect().height,
                    logo: row.querySelector('.guide-logo').getBoundingClientRect().height,
                    image: row.querySelector('img')?.getBoundingClientRect().height,
                    program: row.querySelector('.guide-program').getBoundingClientRect().height }))))}`)
        assert.equal(await page.locator('img[src$="/delayed.svg"]').evaluate(img => img.complete), false)
        releaseLogo()
        await page.waitForFunction(() => [...document.querySelectorAll('.guide-logo img')].every(img => img.complete))
        assert.deepEqual(await heights(), beforeImages, 'Image load changed guide row heights')
        assert.equal(await page.locator('img[src$="/broken.svg"]').evaluate(img => img.naturalWidth), 0)
        assert.equal(await page.locator('.guide-logo img').evaluateAll(images =>
            images.every(img => getComputedStyle(img).objectFit === 'contain')), true)

        async function assertFits(target) {
            assert.equal(await target.evaluate(() =>
                document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), true,
            'The page scrolls sideways')
        }
        for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 720 }]) {
            await page.setViewportSize(viewport)
            await assertFits(page)
            const rowHeights = await heights()
            assert(rowHeights.every(height => Math.abs(height - 64) < 1), 'Logo changed the normal guide row height')
            const controls = await page.locator('.guide-controls button').evaluateAll(buttons =>
                buttons.map(button => {
                    const rect = button.getBoundingClientRect()
                    return { width: rect.width, height: rect.height, name: button.getAttribute('aria-label') }
                }))
            assert(controls.every(button => button.width >= 24 && button.height >= 24 && button.name))
            const scroller = page.getByRole('region', { name: 'Tv Guide', exact: true })
            assert.equal(await scroller.getAttribute('tabindex'), '0')
            if (viewport.width < 768) {
                const marker = page.locator('.tv-guide-now')
                const before = await marker.boundingBox()
                const distance = await scroller.evaluate(element => {
                    element.scrollLeft += 80
                    return element.scrollLeft
                })
                const after = await marker.boundingBox()
                assert(distance > 0 && Math.abs(before.x - after.x - distance) < 1,
                    'Current-time marker detached from horizontally scrolling guide')
                await scroller.evaluate(element => { element.scrollLeft = 0 })
            }
        }
        const largerText = await page.addStyleTag({ content: 'html { font-size: 200%; }' })
        await assertFits(page)
        assert((await heights()).every(height => Math.abs(height - 128) < 1),
            'Guide rows do not scale uniformly with enlarged text')
        await largerText.evaluate(element => element.remove())
        await Promise.all([
            page.waitForResponse(response => response.url().includes('/api/guide/channels/7')),
            page.getByRole('button', { name: 'Zoom in', exact: true }).first().click()
        ])
        assert((await heights()).every(height => Math.abs(height - 64) < 1))

        const originalPrograms = channels.get(7).programs
        channels.get(7).programs = Array.from({ length: 1000 }, (_, index) => ({
            ...structuredClone(originalPrograms[0]), title: `Synthetic Film ${index}`
        }))
        const savedToolChannel = structuredClone(channels.get(7))
        const toolPreferences = await page.evaluate(() => {
            const keys = ['channel-tools', 'channel-tools-position', 'channel-programming-advanced-tools']
            const before = Object.fromEntries(keys.map(key => [key, localStorage.getItem(key)]))
            localStorage.setItem('channel-tools', 'on')
            localStorage.setItem('channel-tools-position', 'right')
            localStorage.setItem('channel-programming-advanced-tools', 'hide')
            return before
        })
        await page.setViewportSize({ width: 1280, height: 900 })
        await page.goto(`${origin}/#!/channels`)
        await page.getByRole('button', { name: 'Synthetic Edited', exact: true }).click()
        const toolsEditor = page.locator('.channel-editor-dialog')
        await toolsEditor.getByRole('button', { name: 'Programming', exact: true }).click()
        await toolsEditor.getByText('Total: 1000', { exact: true }).waitFor()
        const programViewport = toolsEditor.locator('.programming-panes')
        const viewportNode = await programViewport.elementHandle()
        await programViewport.evaluate(element => {
            element.scrollTop = 240
            element.dispatchEvent(new Event('scroll'))
        })

        async function assertToolPlacement(position, stacked = false) {
            const layout = await toolsEditor.evaluate(element => {
                const list = element.querySelector('.programming-panes')
                const tools = element.querySelector('.tools-pane')
                const box = item => {
                    const rect = item.getBoundingClientRect()
                    return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
                }
                return {
                    list: box(list), tools: box(tools),
                    toolsFirst: tools.parentElement.firstElementChild === tools,
                    toolsFit: tools.scrollWidth <= tools.clientWidth + 1,
                    dialogFits: element.scrollWidth <= element.clientWidth + 1,
                    content: box(element.querySelector('.modal-content')),
                    footer: box(element.querySelector('.modal-footer')), width: innerWidth, height: innerHeight
                }
            })
            assert(layout.toolsFit && layout.dialogFits &&
                layout.tools.left >= 0 && layout.tools.right <= layout.width &&
                layout.content.top >= 0 && layout.content.bottom <= layout.height &&
                layout.footer.top >= 0 && layout.footer.bottom <= layout.height,
            `Programming tools overflow the editor: ${JSON.stringify(layout)}`)
            assert.equal(layout.toolsFirst, position === 'left', 'Tool keyboard order differs from placement')
            assert(stacked
                ? (position === 'left' ? layout.tools.bottom <= layout.list.top : layout.list.bottom <= layout.tools.top)
                : (position === 'left' ? layout.tools.right <= layout.list.left : layout.list.right <= layout.tools.left),
            `Tools do not follow the ${position} preference: ${JSON.stringify(layout)}`)
        }

        for (const position of ['right', 'left', 'right', 'left']) {
            if (!await toolsEditor.getByRole('button', { name: `Tools: ${position}`, exact: true }).count()) {
                await toolsEditor.getByRole('button', { name: /^Tools: / }).click()
            }
            await assertToolPlacement(position)
            await toolsEditor.getByRole('button', { name: 'More Tools', exact: true }).click()
            await assertToolPlacement(position)
            const lastTool = toolsEditor.getByRole('button', { name: 'Remove All', exact: true })
            await lastTool.scrollIntoViewIfNeeded()
            assert(await toolsEditor.locator('.tools-pane').evaluate(element => element.scrollTop > 0),
                'Expanded tools are not independently scrollable')
            await toolsEditor.getByRole('button', { name: 'Less Tools', exact: true }).click()
            assert.equal(await viewportNode.evaluate(element =>
                element === document.querySelector('.programming-panes') && element.scrollTop === 240), true,
            'Switching tool position or expansion reset the virtualized program list')
        }
        for (const viewport of [{ width: 1920, height: 900 }, { width: 1920, height: 600 }]) {
            await page.setViewportSize(viewport)
            for (const position of ['left', 'right']) {
                if (!await toolsEditor.getByRole('button', { name: `Tools: ${position}`, exact: true }).count()) {
                    await toolsEditor.getByRole('button', { name: /^Tools: / }).click()
                }
                for (const expanded of [false, true]) {
                    const toggle = expanded ? 'More Tools' : 'Less Tools'
                    if (await toolsEditor.getByRole('button', { name: toggle, exact: true }).count()) {
                        await toolsEditor.getByRole('button', { name: toggle, exact: true }).click()
                    }
                    await toolsEditor.locator('.tools-pane').evaluate(element => { element.scrollTop = 0 })
                    await assertToolPlacement(position)
                    const wide = await toolsEditor.evaluate(element => {
                        const tools = element.querySelector('.tools-pane')
                        const pane = tools.getBoundingClientRect()
                        const buttons = [...tools.querySelectorAll('.channel-tool > button')]
                        const first = buttons[0].getBoundingClientRect()
                        return {
                            editorWidth: element.getBoundingClientRect().width,
                            toolsWidth: pane.width,
                            firstActionVisible: first.top >= pane.top && first.bottom <= pane.bottom,
                            toolCount: buttons.length,
                            sections: [...tools.querySelectorAll('section')].map(section => section.getAttribute('aria-label')),
                            compactRows: [...tools.querySelectorAll('.channel-tool-row')]
                                .every(row => row.getBoundingClientRect().height <= 40),
                        }
                    })
                    assert(wide.editorWidth > 1500 && wide.toolsWidth > 700 &&
                        wide.compactRows && wide.firstActionVisible,
                    `Programming workbench lost its compact control rows: ${JSON.stringify(wide)}`)
                    assert.deepEqual(wide.sections, ['Add', 'Arrange', 'Timing', 'Remove'])
                    assert.equal(wide.toolCount, expanded ? 30 : 20)
                    if (expanded) {
                        for (const [action, label] of [
                            ['Block Shuffle', 'Episodes per show block'],
                            ['Replicate', 'Replicas'],
                            ['Replicate & Shuffle', 'Shuffled replicas'],
                            ['Pad Times', 'Padding interval'],
                            ['Add Breaks', 'Min break (sec)'],
                            ['Reruns', 'Start hour'],
                            ['Restrict Hours', 'End hour'],
                            ['Channel at Night', 'Target channel'],
                            ['Rewind', 'Slide amount'],
                        ]) {
                            const group = toolsEditor.locator('.channel-tool').filter({
                                has: page.getByRole('button', { name: action, exact: true }),
                            })
                            assert.equal(await group.getByLabel(label).count(), 1,
                                `${action} lost its associated setting`)
                        }
                        assert.equal(await toolsEditor.locator('.tools-pane input, .tools-pane select').count(), 17)
                        const count = toolsEditor.getByLabel('Episodes per show block', { exact: true })
                        await count.fill('3')
                        await toolsEditor.getByRole('button', { name: /^Tools: / }).click()
                        assert.equal(await count.inputValue(), '3', 'Moving tools lost an edited option')
                        await count.fill('1')
                        await toolsEditor.getByRole('button', { name: /^Tools: / }).click()
                    }
                    await toolsEditor.getByRole('button', { name: 'Remove All', exact: true })
                        .scrollIntoViewIfNeeded()
                }
            }
        }
        await page.setViewportSize({ width: 1280, height: 900 })
        if (await toolsEditor.getByRole('button', { name: 'Tools: right', exact: true }).count()) {
            await toolsEditor.getByRole('button', { name: /^Tools: / }).click()
        }
        if (await toolsEditor.getByRole('button', { name: 'Less Tools', exact: true }).count()) {
            await toolsEditor.getByRole('button', { name: 'Less Tools', exact: true }).click()
        }
        await toolsEditor.getByRole('button', { name: 'More Tools', exact: true }).click()
        await toolsEditor.getByRole('button', { name: 'Cancel', exact: true }).click()
        await page.goto(`${origin}/#!/guide`)
        await page.goto(`${origin}/#!/channels`)
        await page.getByRole('button', { name: 'Synthetic Edited', exact: true }).click()
        await toolsEditor.getByRole('button', { name: 'Programming', exact: true }).click()
        await toolsEditor.getByRole('button', { name: 'Tools: left', exact: true }).waitFor()
        await toolsEditor.getByRole('button', { name: 'Less Tools', exact: true }).waitFor()
        for (const viewport of [
            { width: 1280, height: 600 }, { width: 390, height: 844 }, { width: 320, height: 720 }
        ]) {
            await page.setViewportSize(viewport)
            for (const position of ['left', 'right']) {
                if (!await toolsEditor.getByRole('button', { name: `Tools: ${position}`, exact: true }).count()) {
                    await toolsEditor.getByRole('button', { name: /^Tools: / }).click()
                }
                await assertToolPlacement(position, viewport.width < 768)
                const lastTool = toolsEditor.getByRole('button', { name: 'Remove All', exact: true })
                await lastTool.scrollIntoViewIfNeeded()
                assert.equal(await lastTool.evaluate(element => {
                    const button = element.getBoundingClientRect()
                    const body = element.closest('.modal-body').getBoundingClientRect()
                    return button.top >= body.top && button.bottom <= body.bottom
                }), true, 'Expanded tools cannot be reached inside the visible editor')
            }
        }
        await page.setViewportSize({ width: 1920, height: 900 })
        await toolsEditor.getByLabel('Find in programming').fill('Synthetic Film 999')
        await toolsEditor.getByRole('button', { name: 'Next', exact: true }).click()
        assert((await toolsEditor.locator('[data-program-index]:focus .title').textContent()).includes('Synthetic Film 999'))
        await toolsEditor.getByLabel('Find in programming').fill('')
        await page.evaluate(() => {
            window.originalRandom = Math.random
            window.previewRandomCalls = 0
            Math.random = () => { window.previewRandomCalls++; return 0 }
        })
        await toolsEditor.getByRole('button', { name: 'Random Shuffle', exact: true }).click()
        const randomReview = page.getByRole('dialog', { name: 'Random Shuffle', exact: true })
        await randomReview.waitFor()
        assert.equal(await randomReview.getByRole('button', { name: 'Keep editing', exact: true })
            .evaluate(element => element === document.activeElement), true, 'Preview did not focus the safe action')
        await randomReview.getByRole('button', { name: 'Keep editing', exact: true }).click()
        await randomReview.waitFor({ state: 'hidden' })
        assert.equal(await toolsEditor.getByRole('button', { name: 'Random Shuffle', exact: true })
            .evaluate(element => element === document.activeElement), true, 'Closing a preview lost invoker focus')
        await toolsEditor.getByRole('button', { name: 'Random Shuffle', exact: true }).click()
        await randomReview.waitFor()
        await assertTextContrast(randomReview.getByRole('button', { name: 'Apply to draft', exact: true }))
        const previewRandomCalls = await page.evaluate(() => window.previewRandomCalls)
        assert(previewRandomCalls >= 1000)
        assert((await randomReview.locator('ol').textContent()).includes('Synthetic Film 1'))
        await page.evaluate(() => { Math.random = () => { window.previewRandomCalls++; return 0.99 } })
        await randomReview.getByRole('button', { name: 'Apply to draft', exact: true }).click()
        assert.equal(await page.evaluate(() => window.previewRandomCalls), previewRandomCalls,
            'Applying a randomized preview reran its random calculation')
        await page.getByText('Unsaved changes - draft saved in this browser', { exact: true }).waitFor()
        const shuffled = await page.evaluate(async () => {
            const db = await new Promise(resolve => {
                const request = indexedDB.open('dizquetv-channel-drafts', 1)
                request.onsuccess = () => resolve(request.result)
            })
            try {
                return await new Promise(resolve => {
                    const request = db.transaction('drafts').objectStore('drafts').getAll()
                    request.onsuccess = () => resolve(request.result.find(draft =>
                        draft.value.programs.length === 1000 && draft.value.programs[0].title === 'Synthetic Film 1')
                        .value.programs.map(program => program.title))
                })
            } finally { db.close() }
        })
        assert.deepEqual(shuffled, Array.from({ length: 1000 }, (_, index) => `Synthetic Film ${(index + 1) % 1000}`))
        await toolsEditor.getByRole('button', { name: 'Undo', exact: true }).click()
        await page.evaluate(() => { Math.random = window.originalRandom; delete window.originalRandom })
        const replicas = toolsEditor.getByRole('group', { name: 'Replicate', exact: true })
            .getByLabel('Replicas', { exact: true })
        await replicas.fill('2')
        await replicas.focus()
        await page.keyboard.press('Tab')
        const replicate = toolsEditor.getByRole('button', { name: 'Replicate', exact: true })
        assert.equal(await replicate.evaluate(element => element === document.activeElement), true,
            'Tool parameter keyboard order no longer leads to its action')
        await page.keyboard.press('Enter')
        const review = page.getByRole('dialog', { name: 'Replicate', exact: true })
        await review.waitFor()
        await toolsEditor.getByText('Total: 1000', { exact: true }).waitFor()
        await review.getByRole('button', { name: 'Apply to draft', exact: true }).click()
        await toolsEditor.getByText('Total: 2000', { exact: true }).waitFor()
        await toolsEditor.getByRole('button', { name: 'Cancel', exact: true }).click()
        await page.getByRole('dialog', { name: 'Keep your unsaved changes?' })
            .getByRole('button', { name: 'Discard changes', exact: true }).click()
        await page.setViewportSize({ width: 320, height: 720 })
        assert.deepEqual(channels.get(7), savedToolChannel, 'Tool layout changes modified saved programming')
        assert.equal(writes.length, 2, 'Tool layout changes wrote channel data')
        channels.get(7).programs = originalPrograms
        await page.evaluate(before => {
            for (const [key, value] of Object.entries(before)) {
                if (value === null) localStorage.removeItem(key)
                else localStorage.setItem(key, value)
            }
        }, toolPreferences)
        await page.goto(`${origin}/#!/guide`)

        await page.goto(`${origin}/#!/channels`)
        await page.getByRole('button', { name: 'Synthetic Edited', exact: true }).click()
        const phoneEditor = page.locator('.channel-editor-dialog')
        await phoneEditor.getByRole('button', { name: 'Properties', exact: true }).click()
        await phoneEditor.locator('#channelName').fill('Unsaved phone draft')
        await phoneEditor.getByRole('button', { name: 'Programming', exact: true }).click()
        await phoneEditor.getByRole('button', { name: 'Tools', exact: true }).click()
        assert.equal(await phoneEditor.evaluate(element => {
            const rect = element.getBoundingClientRect()
            return rect.left >= 0 && rect.right <= innerWidth &&
                element.scrollWidth <= element.clientWidth + 1
        }), true, 'Expanded editor overflows the phone viewport')
        const cancel = phoneEditor.getByRole('button', { name: 'Cancel', exact: true })
        await cancel.focus()
        await page.keyboard.press('Tab')
        await page.keyboard.press('Shift+Tab')
        assert.equal(await cancel.evaluate(element =>
            element === document.activeElement && getComputedStyle(element).outlineStyle !== 'none'), true)
        const cancelBox = await cancel.boundingBox()
        assert(cancelBox.y >= 0 && cancelBox.y + cancelBox.height <= 720)
        await cancel.click()
        await page.getByRole('dialog', { name: 'Keep your unsaved changes?' })
            .getByRole('button', { name: 'Discard changes', exact: true }).click()
        assert.equal(writes.length, 2, 'Cancelling a phone edit changed saved data')
        await page.getByRole('button', { name: 'Synthetic Edited', exact: true }).waitFor()
        await assertFits(page)

        await page.setViewportSize({ width: 1280, height: 720 })
        await page.getByRole('button', { name: 'Synthetic Edited', exact: true }).click()
        const recoverEditor = page.locator('.channel-editor-dialog')
        const writesBeforeDecision = writes.length
        await recoverEditor.getByRole('button', { name: 'Flex', exact: true }).click()
        const diagnostic = recoverEditor.getByRole('region', { name: 'Latest filler decision' })
        await diagnostic.getByText('No decision yet', { exact: true }).waitFor()
        const refreshDecision = diagnostic.getByRole('button', { name: 'Refresh decision' })
        fillerDecisionMode = 'ready'
        await refreshDecision.click()
        await diagnostic.getByText('Selected: Synthetic station ID', { exact: true }).waitFor()
        const reasons = diagnostic.getByText('Why other clips were skipped', { exact: true })
        await reasons.focus()
        await page.keyboard.press('Enter')
        await diagnostic.getByText('Clip cooldown: 45 sec left at selection.', { exact: true }).waitFor()
        await diagnostic.getByText('Eligible, not selected in the weighted draw.', { exact: true }).waitFor()
        assert(await reasons.evaluate(element => element === document.activeElement))
        await page.setViewportSize({ width: 320, height: 720 })
        assert(await diagnostic.evaluate(element => {
            const rect = element.getBoundingClientRect()
            return rect.left >= 0 && rect.right <= innerWidth && element.scrollWidth <= element.clientWidth
        }), 'Expanded filler reasons overflow the phone editor')
        await page.setViewportSize({ width: 1280, height: 720 })
        fillerDecisionMode = 'error'
        await refreshDecision.click()
        await diagnostic.getByText('Could not refresh. Showing the previous result.', { exact: true }).waitFor()
        assert(await diagnostic.getByText('Selected: Synthetic station ID', { exact: true }).isVisible())
        fillerDecisionMode = 'wrong-channel'
        await refreshDecision.click()
        await diagnostic.getByText('This editor no longer matches the saved channel.', { exact: true }).waitFor()
        assert.equal(await diagnostic.getByText('Selected: Synthetic station ID', { exact: true }).count(), 0)
        assert.equal(writes.length, writesBeforeDecision)
        const breakDisclosure = recoverEditor.getByText('Scheduled breaks', { exact: true })
        await breakDisclosure.focus()
        await page.keyboard.press('Enter')
        const breakSettings = recoverEditor.getByRole('form', { name: 'Scheduled breaks' })
        await breakSettings.getByLabel('Enable scheduled breaks').check()
        await breakSettings.getByRole('button', { name: 'Add daily break' }).click()
        await breakSettings.getByLabel('Start time').fill('13:05')
        await breakSettings.getByRole('button', { name: 'Save break settings' }).click()
        await breakSettings.getByRole('status').getByText('Break schedule saved.').waitFor()
        assert.deepEqual(channels.get(7)._hardBreaks.rules.wallClock, [{ minute: 785, duration: 15000 }])
        await breakSettings.getByLabel('Enable scheduled breaks').uncheck()
        await breakSettings.getByRole('button', { name: 'Save break settings' }).click()
        await breakSettings.getByRole('status').getByText('Scheduled breaks disabled.').waitFor()
        await recoverEditor.getByRole('button', { name: 'Generated TV', exact: true }).press('Enter')
        const generatedSettings = recoverEditor.getByRole('form', { name: 'Generated channel' })
        await generatedSettings.waitFor()
        const writesBeforeGenerated = writes.length
        assert(await generatedSettings.locator('option[value=sports]').isDisabled())
        await generatedSettings.getByLabel('Source', { exact: true }).selectOption('guide')
        await generatedSettings.getByRole('button', { name: 'Save channel source' }).click()
        await generatedSettings.getByRole('status').getByText('Generated channel saved.').waitFor()
        assert.equal(channels.get(7)._generatedChannel.type, 'guide')
        await generatedSettings.getByLabel('Source', { exact: true }).selectOption('weather')
        await generatedSettings.getByLabel('US city or ZIP code').fill('Offline')
        const [failedLookup] = await Promise.all([
            page.waitForResponse(response => response.url().endsWith('/api/generated-channels/weather/locations')),
            generatedSettings.getByRole('button', { name: 'Find locations' }).click(),
        ])
        assert.equal(failedLookup.status(), 502)
        await generatedSettings.getByText('Location lookup is unavailable.', { exact: false }).waitFor()
        await generatedSettings.getByRole('button', { name: 'Enter coordinates manually' }).click()
        await generatedSettings.getByLabel('Location name').fill('Synthetic location')
        await generatedSettings.getByLabel('Latitude').fill('40')
        await generatedSettings.getByLabel('Longitude').fill('-75')
        await page.setViewportSize({ width: 320, height: 720 })
        assert(await generatedSettings.evaluate(element => element.scrollWidth <= element.clientWidth + 1))
        await generatedSettings.getByRole('button', { name: 'Save channel source' }).click()
        await generatedSettings.getByRole('status').getByText('Generated channel saved.').waitFor()
        assert.equal(channels.get(7)._generatedChannel.locations[0].longitude, -75)
        const background = generatedSettings.getByRole('group', { name: 'Background music (optional)' })
        const plexServer = background.getByLabel('Plex server connection')
        const order = generatedSettings.getByRole('group', { name: 'Playback order' })
        assert.equal(await order.count(), 0)
        await plexServer.selectOption('shared')
        await background.getByLabel('Audio playlist').selectOption({ label: 'Shared songs' })
        await order.getByRole('radio', { name: 'Playlist order' }).press('ArrowDown')
        assert(await order.getByRole('radio', { name: 'Shuffle each loop' }).isChecked())
        assert.equal(channels.get(7)._generatedChannel.playbackOrder, undefined)
        for (const type of ['weather', 'guide']) {
            await generatedSettings.getByLabel('Source', { exact: true }).selectOption(type)
            await generatedSettings.getByRole('button', { name: 'Save channel source' }).press('Enter')
            await generatedSettings.getByRole('status').getByText('Generated channel saved.').waitFor()
            assert.equal(channels.get(7)._generatedChannel.type, type)
            assert.equal(channels.get(7)._generatedChannel.playbackOrder, 'shuffle')
        }
        await order.getByRole('radio', { name: 'Playlist order' }).check()
        await plexServer.selectOption('')
        await generatedSettings.getByLabel('Source', { exact: true }).selectOption('weatherstar')
        const weatherstarZip = generatedSettings.getByLabel('WeatherStar US ZIP code')
        await weatherstarZip.fill('02108')
        assert.equal(await generatedSettings.getByLabel('US city or ZIP code').count(), 0)
        assert.equal(await plexServer.inputValue(), '')
        assert.equal(channels.get(7)._generatedChannel.type, 'guide')
        await generatedSettings.getByRole('button', { name: 'Save channel source' }).press('Enter')
        await generatedSettings.getByRole('status').getByText('Generated channel saved.').waitFor()
        assert.deepEqual(channels.get(7)._generatedChannel, { type: 'weatherstar', zip: '02108' })
        await plexServer.selectOption('shared')
        await background.getByLabel('Audio playlist').selectOption({ label: 'Shared songs' })
        assert.equal(channels.get(7)._generatedChannel.music, undefined)
        await generatedSettings.getByRole('button', { name: 'Save channel source' }).press('Enter')
        await generatedSettings.getByRole('status').getByText('Generated channel saved.').waitFor()
        assert.deepEqual(channels.get(7)._generatedChannel,
            { type: 'weatherstar', zip: '02108', music: { id: 'shared', playlist: '7' } })
        await plexServer.selectOption('')
        await generatedSettings.getByRole('button', { name: 'Save channel source' }).press('Enter')
        await generatedSettings.getByRole('status').getByText('Generated channel saved.').waitFor()
        assert.deepEqual(channels.get(7)._generatedChannel, { type: 'weatherstar', zip: '02108' })
        await generatedSettings.getByLabel('Source', { exact: true }).selectOption('music')
        const profile = generatedSettings.getByLabel('Plex server connection')
        const playlist = generatedSettings.getByLabel('Audio playlist')
        assert(await playlist.isDisabled())
        await profile.selectOption('primary')
        await playlist.selectOption({ label: 'Primary songs' })
        await profile.selectOption('shared')
        await playlist.getByRole('option', { name: 'Shared songs' }).waitFor({ state: 'attached' })
        assert.equal(await playlist.inputValue(), '')
        await playlist.selectOption({ label: 'Shared songs' })
        const linear = generatedSettings.getByRole('radio', { name: 'Playlist order' })
        assert(await linear.isChecked())
        await linear.press('ArrowDown')
        assert(await generatedSettings.getByRole('radio', { name: 'Shuffle each loop' }).isChecked())
        assert.equal(channels.get(7)._generatedChannel.type, 'weatherstar')
        await generatedSettings.getByRole('button', { name: 'Save channel source' }).press('Enter')
        await generatedSettings.getByRole('status').getByText('Generated channel saved.').waitFor()
        assert.deepEqual(channels.get(7)._generatedChannel, {
            type: 'music', visual: 'waveform', playbackOrder: 'shuffle', music: { id: 'shared', playlist: '7' },
        })
        await profile.selectOption('home')
        const homeProfile = generatedSettings.getByLabel('Plex Home profile')
        assert(await homeProfile.getByRole('option', { name: /Unshared user/ }).isDisabled())
        await homeProfile.selectOption('2')
        await playlist.selectOption({ label: 'Home songs 2' })
        await homeProfile.selectOption('4')
        await playlist.getByRole('option', { name: 'Home songs 4' }).waitFor({ state: 'attached' })
        assert.equal(await playlist.inputValue(), '')
        await playlist.selectOption({ label: 'Home songs 4' })
        await generatedSettings.getByRole('button', { name: 'Save channel source' }).press('Enter')
        await generatedSettings.getByRole('status').getByText('Generated channel saved.').waitFor()
        assert.deepEqual(channels.get(7)._generatedChannel.music, { id: 'home', profile: '4', playlist: '7' })
        await generatedSettings.getByLabel('Source', { exact: true }).selectOption('')
        await generatedSettings.getByRole('button', { name: 'Save channel source' }).click()
        await generatedSettings.getByRole('status').getByText('Saved programming restored.').waitFor()
        assert.equal(writes.length, writesBeforeGenerated)
        await page.setViewportSize({ width: 1280, height: 720 })
        await recoverEditor.getByRole('button', { name: 'Properties', exact: true }).click()
        await recoverEditor.locator('#channelName').fill('Browser-only synthetic draft')
        await page.getByText('Unsaved changes - draft saved in this browser', { exact: true }).waitFor()
        const storedDrafts = await page.evaluate(async () => {
            const db = await new Promise((resolve, reject) => {
                const request = indexedDB.open('dizquetv-channel-drafts', 1)
                request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error)
            })
            try {
                return await new Promise((resolve, reject) => {
                    const request = db.transaction('drafts').objectStore('drafts').getAll()
                    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error)
                })
            } finally { db.close() }
        })
        assert(storedDrafts.some(draft => draft.value.name === 'Browser-only synthetic draft'))
        assert.equal(storedDrafts.length, 1, 'Save or Discard left an unrelated draft behind')
        assert(!JSON.stringify(storedDrafts).includes(syntheticToken), 'Draft persistence stored a Plex credential')
        await page.evaluate(() => { location.hash = '#!/guide' })
        await page.getByRole('dialog', { name: 'Keep your unsaved changes?' })
            .getByRole('button', { name: 'Return to editing', exact: true }).click()
        await page.waitForFunction(() => location.hash === '#!/channels')
        assert.equal(await recoverEditor.locator('#channelName').inputValue(), 'Browser-only synthetic draft')
        await recoverEditor.getByRole('button', { name: 'Cancel', exact: true }).click()
        await page.getByRole('dialog', { name: 'Keep your unsaved changes?' })
            .getByRole('button', { name: 'Keep draft', exact: true }).click()
        externalRevision++
        await page.getByRole('button', { name: 'Synthetic Edited', exact: true }).click()
        await recoverEditor.getByRole('button', { name: /^Recover drafts/ }).click()
        await page.getByRole('dialog', { name: 'Browser drafts', exact: true })
            .getByRole('button', { name: 'Compare draft', exact: true }).first().click()
        await page.getByRole('dialog', { name: 'Recover browser draft', exact: true })
            .getByRole('button', { name: 'Apply to draft', exact: true }).click()
        await recoverEditor.getByRole('button', { name: 'Properties', exact: true }).click()
        assert.equal(await recoverEditor.locator('#channelName').inputValue(), 'Browser-only synthetic draft')
        await recoverEditor.getByRole('button', { name: 'Undo', exact: true }).click()
        assert.equal(await recoverEditor.locator('#channelName').inputValue(), 'Synthetic Edited')
        await recoverEditor.getByRole('button', { name: 'Redo', exact: true }).click()
        await page.getByText('Unsaved changes - draft saved in this browser', { exact: true }).waitFor()
        await recoverEditor.getByRole('button', { name: 'Update Channel', exact: true }).click()
        await recoverEditor.getByRole('button', { name: 'Compare latest saved version', exact: true }).click()
        const conflictReview = page.getByRole('dialog', { name: 'Review edits against newer saved version', exact: true })
        await conflictReview.waitFor()
        assert.equal(writes.length, 2, 'A stale draft overwrote the newer saved revision')
        await conflictReview.getByRole('button', { name: 'Keep these edits against latest', exact: true }).click()
        assert.equal(await recoverEditor.locator('#channelName').inputValue(), 'Browser-only synthetic draft')
        await page.getByText('Unsaved changes - draft saved in this browser', { exact: true }).waitFor()
        const otherTab = await context.newPage()
        otherTab.on('pageerror', error => pageErrors.push(error.message))
        await otherTab.goto(`${origin}/#!/channels`)
        await otherTab.getByRole('button', { name: 'Synthetic Edited', exact: true }).click()
        const otherEditor = otherTab.locator('.channel-editor-dialog')
        await otherEditor.getByRole('button', { name: 'Properties', exact: true }).click()
        await otherEditor.locator('#channelName').fill('Other tab preserved draft')
        await otherTab.getByText('Unsaved changes - draft saved in this browser', { exact: true }).waitFor()
        await page.getByText('Another browser draft exists.', { exact: false }).waitFor()
        await otherEditor.getByRole('button', { name: 'Cancel', exact: true }).click()
        await otherTab.getByRole('dialog', { name: 'Keep your unsaved changes?' })
            .getByRole('button', { name: 'Keep draft', exact: true }).click()
        await otherTab.close()
        page.once('dialog', dialog => dialog.accept())
        await page.reload()
        await page.getByRole('button', { name: 'Synthetic Edited', exact: true }).click()
        await recoverEditor.getByRole('button', { name: /^Recover drafts/ }).waitFor()
        await recoverEditor.getByRole('button', { name: 'Properties', exact: true }).click()
        assert.equal(await recoverEditor.locator('#channelName').inputValue(), 'Synthetic Edited',
            'Reload recovery silently replaced the live channel')
        await page.evaluate(() => {
            window.originalDraftPut = IDBObjectStore.prototype.put
            IDBObjectStore.prototype.put = function(...args) {
                if (this.name === 'drafts') throw new DOMException('Synthetic quota exhaustion', 'QuotaExceededError')
                return window.originalDraftPut.apply(this, args)
            }
        })
        await recoverEditor.locator('#channelName').fill('Quota failure retains this edit')
        await page.getByText(/Draft NOT stored: Synthetic quota exhaustion/).waitFor()
        await recoverEditor.getByRole('button', { name: 'Cancel', exact: true }).click()
        const failedLeave = page.getByRole('dialog', { name: 'Keep your unsaved changes?' })
        await failedLeave.getByRole('button', { name: 'Keep draft', exact: true }).click()
        await failedLeave.getByText(/Unable to close safely/).waitFor()
        await failedLeave.getByRole('button', { name: 'Return to editing', exact: true }).click()
        assert.equal(await recoverEditor.locator('#channelName').inputValue(), 'Quota failure retains this edit')
        await page.evaluate(() => { IDBObjectStore.prototype.put = window.originalDraftPut; delete window.originalDraftPut })
        await recoverEditor.getByRole('button', { name: 'Cancel', exact: true }).click()
        await page.getByRole('dialog', { name: 'Keep your unsaved changes?' })
            .getByRole('button', { name: 'Discard changes', exact: true }).click()
        assert.equal(writes.length, 2, 'Draft recovery or storage failure wrote live channel data')
        const remainingDrafts = await page.evaluate(async () => {
            const db = await new Promise(resolve => {
                const request = indexedDB.open('dizquetv-channel-drafts', 1)
                request.onsuccess = () => resolve(request.result)
            })
            try {
                return await new Promise(resolve => {
                    const request = db.transaction('drafts').objectStore('drafts').getAll()
                    request.onsuccess = () => resolve(request.result.map(draft => draft.value.name))
                })
            } finally { db.close() }
        })
        assert(remainingDrafts.includes('Other tab preserved draft'), 'Closing another tab removed its explicitly kept draft')
        assert(!remainingDrafts.includes('Quota failure retains this edit'), 'Discard recreated the discarded draft on unmount')

        await page.getByRole('button', { name: 'Synthetic Edited', exact: true }).click()
        await recoverEditor.getByRole('button', { name: 'Saved versions', exact: true }).click()
        await page.getByRole('dialog', { name: 'Saved versions', exact: true })
            .getByRole('button', { name: 'Compare', exact: true }).click()
        await page.getByRole('dialog', { name: 'Open saved version as draft', exact: true })
            .getByRole('button', { name: 'Apply to draft', exact: true }).click()
        await recoverEditor.getByRole('button', { name: 'Properties', exact: true }).click()
        assert.equal(await recoverEditor.locator('#channelName').inputValue(), 'Historical synthetic channel')
        assert.equal(channels.get(7).name, 'Synthetic Edited', 'Opening recovery changed the live channel')
        await recoverEditor.getByRole('button', { name: 'Cancel', exact: true }).click()
        await page.getByRole('dialog', { name: 'Keep your unsaved changes?' })
            .getByRole('button', { name: 'Discard changes', exact: true }).click()

        await page.addInitScript(() => {
            Object.defineProperty(window, 'indexedDB', { configurable: true, get() {
                throw new DOMException('Synthetic storage disabled', 'SecurityError')
            } })
        })
        await page.reload()
        await page.getByRole('button', { name: 'Synthetic Edited', exact: true }).click()
        await page.getByText(/Draft recovery unavailable:/).waitFor()
        await recoverEditor.getByRole('button', { name: 'Properties', exact: true }).click()
        await recoverEditor.locator('#channelName').fill('Unavailable storage retains editor')
        await recoverEditor.getByRole('button', { name: 'Cancel', exact: true }).click()
        const unavailableLeave = page.getByRole('dialog', { name: 'Keep your unsaved changes?' })
        assert.equal(await unavailableLeave.getByRole('button', { name: 'Keep draft', exact: true }).isDisabled(), true)
        await unavailableLeave.getByRole('button', { name: 'Discard changes', exact: true }).click()
        assert.equal(writes.length, 2)

        await page.goto(`${origin}/#!/version`)
        await page.getByText('Update available: 2.0.0-beta.1000', { exact: true }).waitFor()
        await page.getByText('UI differs from backend.', { exact: false }).waitFor()
        assert.equal(await page.getByText('synthetic-fixed-package', { exact: true }).count(), 0)
        const checkUpdates = page.getByRole('button', { name: 'Check now', exact: true })
        await checkUpdates.waitFor()
        await checkUpdates.focus()
        await page.keyboard.press('Enter')
        await page.getByText('Synthetic provider rate limit', { exact: true }).waitFor()
        await page.getByText('Check failed: 1.1.0 - stale', { exact: true }).waitFor()
        await checkUpdates.waitFor()
        assert(await checkUpdates.evaluate(button => button === document.activeElement), 'Version refresh dropped keyboard focus')
        updateMode = 'error'
        await page.getByRole('button', { name: 'Check now', exact: true }).click()
        await page.getByRole('alert').filter({ hasText: 'Update check failed.' }).waitFor()
        await assertTextContrast(page.getByRole('alert').filter({ hasText: 'Update check failed.' }))
        await assertTextContrast(page.getByRole('link', { name: 'Details for dizqueTV', exact: true }))
        assert.equal(await page.getByText('synthetic-ranged-package', { exact: true }).count(), 1)
        for (const width of [1280, 390, 320]) {
            await page.setViewportSize({ width, height: 720 })
            await assertFits(page)
            assert.equal(await page.getByRole('region', { name: 'Installed components and updates' }).getAttribute('tabindex'), '0')
        }

        await page.setViewportSize({ width: 320, height: 720 })
        await page.goto(`${origin}/#!/settings#ffmpeg`)
        await page.getByRole('heading', { name: 'FFMPEG Settings', exact: true }).waitFor()
        await page.locator('#ffmpegPath').waitFor()
        await assertFits(page)
        const resetBox = await page.getByRole('button', { name: 'Reset Options', exact: true }).boundingBox()
        const updateBox = await page.getByRole('button', { name: 'Update', exact: true }).boundingBox()
        assert(resetBox.x >= 0 && updateBox.x >= 0 &&
            resetBox.x + resetBox.width <= 320 && updateBox.x + updateBox.width <= 320)

        await page.emulateMedia({ colorScheme: 'dark' })
        await page.getByRole('button', { name: 'Appearance', exact: true }).click()
        const theme = page.getByLabel('Theme', { exact: true })
        assert.equal(await theme.inputValue(), 'light')
        assert.equal(await page.locator('body').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(255, 255, 255)')
        await theme.press('ArrowDown')
        await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
        await assertFits(page)
        await assertTextContrast(theme)
        await assertTextContrast(page.locator('#appearance-theme-help'))
        await page.getByRole('button', { name: 'FFMPEG', exact: true }).click()
        await assertTextContrast(page.locator('#ffmpegPath'))
        await page.goto(`${origin}/#!/version`)
        await page.locator('.version-table thead th').first().waitFor()
        await assertTextContrast(page.locator('.version-table thead th').first())
        await page.goto(`${origin}/#!/guide`)
        await page.locator('.guide-scroll').waitFor()
        assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'dark')
        await page.goto(`${origin}/#!/settings#ffmpeg`)
        await page.getByRole('button', { name: 'Appearance', exact: true }).click()
        assert.equal(await theme.inputValue(), 'dark')
        await theme.selectOption('system')
        await page.emulateMedia({ colorScheme: 'light' })
        await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
        await page.emulateMedia({ colorScheme: 'dark' })
        await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
        const themeTab = await context.newPage()
        try {
            await themeTab.goto(`${origin}/#!/guide`)
            await themeTab.locator('.guide-scroll').waitFor()
            await theme.selectOption('light')
            await themeTab.waitForFunction(() => document.documentElement.dataset.theme === 'light')
        } finally {
            await themeTab.close()
        }
        await page.emulateMedia({ colorScheme: 'light' })

        const touch = await context.browser().newContext({
            viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block'
        })
        try {
            await touch.route('**/*', route => {
                if (new URL(route.request().url()).origin === origin) return route.continue()
                blocked.push(route.request().url())
                return route.abort()
            })
            const phone = await touch.newPage()
            phone.on('pageerror', error => pageErrors.push(error.message))
            await phone.goto(`${origin}/#!/guide`)
            await phone.getByText('Synthetic Film', { exact: true }).first().waitFor()
            assert.equal(await phone.evaluate(() => matchMedia('(pointer: coarse)').matches), true)
            await assertFits(phone)
            assert.equal(await phone.locator('.guide-controls button, .play-channel').evaluateAll(elements =>
                elements.every(element => {
                    const rect = element.getBoundingClientRect()
                    return rect.width >= 48 && rect.height >= 48
                })), true, 'Guide touch targets are too small')
            const play = phone.getByRole('button', {
                name: 'Attempt to play channel: 7 - Synthetic Edited in local media player', exact: true
            })
            assert.equal(await play.isVisible(), true, 'Touch playback requires hovering')
            assert.equal(await play.getAttribute('href'), '/media-player/7.m3u')
            await phone.evaluate(() => {
                localStorage.setItem('channel-tools', 'on')
                localStorage.setItem('channel-programming-advanced-tools', 'show')
            })
            await phone.goto(`${origin}/#!/channels`)
            await phone.getByRole('button', { name: 'Synthetic Edited', exact: true }).click()
            const touchEditor = phone.locator('.channel-editor-dialog')
            await touchEditor.getByRole('button', { name: 'Programming', exact: true }).click()
            for (const width of [390, 320]) {
                await phone.setViewportSize({ width, height: 844 })
                for (const position of ['left', 'right']) {
                    if (!await touchEditor.getByRole('button', { name: `Tools: ${position}`, exact: true }).count()) {
                        await touchEditor.getByRole('button', { name: /^Tools: / }).click()
                    }
                    await assertFits(phone)
                    assert.equal(await touchEditor.locator('.tools-pane').evaluate(element => {
                        const pane = element.getBoundingClientRect()
                        return [...element.querySelectorAll('button, input:not([type="checkbox"]), select')]
                            .every(control => {
                                const rect = control.getBoundingClientRect()
                                return rect.height >= 48 && rect.left >= pane.left - 1 && rect.right <= pane.right + 1
                            })
                    }), true, 'Visible tool settings or touch targets do not fit the phone')
                }
            }
            await phone.setViewportSize({ width: 1280, height: 720 })
            await phone.addStyleTag({ content: 'html { font-size: 200%; }' })
            await assertFits(phone)
            const lastTool = touchEditor.getByRole('button', { name: 'Remove All', exact: true })
            await lastTool.scrollIntoViewIfNeeded()
            assert.equal(await lastTool.evaluate(element => {
                const button = element.getBoundingClientRect()
                const body = element.closest('.modal-body').getBoundingClientRect()
                const footer = element.closest('.modal-content').querySelector('.modal-footer').getBoundingClientRect()
                return button.top >= body.top && button.bottom <= body.bottom && footer.bottom <= innerHeight
            }), true, 'Enlarged tool text hides actions or the editor footer')
            await touchEditor.getByRole('button', { name: 'Cancel', exact: true }).click()
            assert.equal(writes.length, 2, 'Touch layout review saved synthetic channel changes')
        } finally {
            await touch.close()
        }
        assert.deepEqual(plexRequests, [
            '/library/sections', '/library/sections/1/genre', '/playlists',
            '/library/sections/1/all', '/library/sections/1/collections'
        ])
        await require('./source-browser')({ context, origin, writes, channels, syntheticToken, assertTextContrast,
            setMode: mode => { sourceMode = mode },
            failSave: () => { failSourceSave = true },
            checks: () => sourceChecks })
        await page.goto(`${origin}/#!/channels`)
        await page.getByText('Synthetic on air', { exact: false }).waitFor()
        assert.equal(await page.getByRole('link', { name: 'Play channel 7 in an external player' }).getAttribute('href'), '/media-player/7.m3u')
        await page.getByRole('button', { name: 'Check media for channel 7' }).click()
        await page.getByText('Metadata found; storage availability unverified', { exact: false }).waitFor()
        await page.getByRole('button', { name: 'Close media check' }).click()
        exposeGenreSample = true
        const writesBeforeSuggestion = writes.length
        await page.getByRole('button', { name: channels.get(7).name, exact: true }).click()
        const lineupEditor = page.locator('.channel-editor-dialog')
        await lineupEditor.getByRole('button', { name: 'Programming', exact: true }).click()
        await lineupEditor.getByRole('button', { name: '+', exact: true }).click()
        const lineupLibrary = page.getByRole('dialog', { name: 'Library' })
        await lineupLibrary.locator('.plex-panel button').filter({ hasText: 'Synthetic Movies' }).first().click()
        await lineupLibrary.getByRole('button', { name: 'Suggest lineup for Adventure', exact: true }).click()
        await lineupLibrary.getByText('Suggested 1 clips from Adventure', { exact: false }).waitFor()
        await lineupLibrary.getByRole('button', { name: 'Cancel', exact: true }).click()
        await lineupEditor.getByRole('button', { name: 'Cancel', exact: true }).click()
        assert.equal(writes.length, writesBeforeSuggestion)
        await page.goto(`${origin}/#!/filler`)
        await page.locator('.filler-generator-entry summary').click()
        const composer = page.locator('.filler-generator')
        await composer.getByLabel('Clip name').fill('Station ID')
        const firstCue = composer.getByLabel('Text 1', { exact: true })
        const frame = composer.locator('.filler-frame')
        const frameText = frame.locator('.filler-frame-text')
        await firstCue.fill('Your programming will resume shortly')
        assert.deepEqual(await frameText.locator('div').allTextContents(), ['Your programming', 'will resume shortly'])
        for (const width of [1280, 320]) {
            await page.setViewportSize({ width, height: 720 })
            assert(await frameText.evaluate(text => {
                const frameWidth = text.parentElement.clientWidth
                return Math.abs(parseFloat(getComputedStyle(text).fontSize) / frameWidth - .0625) < .001 &&
                    getComputedStyle(text).textAlign === 'center' &&
                    text.scrollWidth <= text.clientWidth
            }))
        }
        await composer.getByLabel('Placement').selectOption('lower')
        assert.equal(await frameText.evaluate(text => getComputedStyle(text).textAlign), 'left')
        await composer.getByLabel('Placement').selectOption('center')
        await firstCue.fill('1\n2\n3\n4\n5\n6\n7')
        await frame.getByText('Use fewer lines or split the message into two text cues.').waitFor()
        await firstCue.fill('Now broadcasting')
        await page.setViewportSize({ width: 1280, height: 720 })
        const trackInput = composer.getByLabel('Upload audio')
        for (const name of ['First.wav', 'Second.wav']) {
            await trackInput.setInputFiles({ name, mimeType: 'audio/wav',
                buffer: name === 'Second.wav' ? Buffer.alloc(10 * 1024 * 1024) : Buffer.from('synthetic') })
            await composer.getByRole('button', { name, exact: true }).waitFor()
        }
        await composer.getByRole('button', { name: 'Reorder Second.wav' }).press('Enter')
        await composer.getByLabel('Move to position').selectOption({ label: '1' })
        await composer.getByRole('button', { name: 'Move', exact: true }).click()
        assert.equal(await composer.locator('.filler-grip').first().getAttribute('aria-label'), 'Reorder Second.wav')
        assert.equal(await composer.locator('.filler-track').first().getByRole('button', { name: 'Remove Second.wav' }).count(), 1)
        const track = composer.locator('.filler-track').first()
        await track.getByLabel('Start (s)', { exact: true }).fill('188')
        await track.getByLabel('End (s)', { exact: true }).fill('189')
        await page.evaluate(() => {
            const NativeAudio = window.Audio
            window.Audio = class extends NativeAudio {
                constructor(url) {
                    super(url)
                    this.addEventListener('playing', () => { window.fillerAudioStart = this.currentTime })
                }
            }
        })
        await track.getByRole('button', { name: 'Play selection from Second.wav' }).click()
        await page.waitForFunction(() => window.fillerAudioStart >= 188 && window.fillerAudioStart < 189)
        await track.getByRole('button', { name: 'Play selection from Second.wav' }).waitFor()
        for (const name of ['First.wav', 'Second.wav']) {
            await composer.getByRole('button', { name, exact: true, expanded: true }).click()
        }
        const drag = composer.getByRole('button', { name: 'Reorder First.wav' })
        await drag.scrollIntoViewIfNeeded()
        const from = await drag.boundingBox()
        const target = await composer.getByRole('button', { name: 'Reorder Second.wav' }).boundingBox()
        await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
        await page.mouse.down()
        await page.mouse.move(target.x + target.width / 2, target.y + target.height / 4, { steps: 6 })
        await page.mouse.up()
        assert.equal(await composer.locator('.filler-grip').first().getAttribute('aria-label'), 'Reorder First.wav')
        await page.setViewportSize({ width: 390, height: 844 })
        const secondGrip = composer.getByRole('button', { name: 'Reorder Second.wav' })
        const touchInput = await context.newCDPSession(page)
        try {
            await touchInput.send('Emulation.setTouchEmulationEnabled', { enabled: true })
            await secondGrip.scrollIntoViewIfNeeded()
            const touchFrom = await secondGrip.boundingBox()
            const touchTarget = await drag.boundingBox()
            await touchInput.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [
                { x: touchFrom.x + touchFrom.width / 2, y: touchFrom.y + touchFrom.height / 2 }
            ] })
            await touchInput.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [
                { x: touchTarget.x + touchTarget.width / 2, y: touchTarget.y + touchTarget.height / 4 }
            ] })
            await composer.locator('.filler-drop-before').waitFor()
            await touchInput.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        } finally {
            await touchInput.send('Emulation.setTouchEmulationEnabled', { enabled: false })
            await touchInput.detach()
        }
        assert.equal(await composer.locator('.filler-grip').first().getAttribute('aria-label'), 'Reorder Second.wav')
        await composer.getByLabel('When the audio runs out').selectOption('loop')
        await composer.getByRole('button', { name: 'Queue render' }).click()
        await composer.getByRole('button', { name: 'Watch clip' }).waitFor()
        assert.deepEqual(generatorJobs[0].tracks.map(item => [item.id, item.start, item.end]),
            [['clip-2', 188000, 189000], ['clip-1', 0, 1275]])
        if (process.env.FILLER_CLIP_FIXTURE_PATH) {
            await composer.getByRole('button', { name: 'Watch clip' }).click()
            const video = page.locator('.filler-video-dialog video')
            await video.evaluate(element => { element.muted = true; return element.play() })
            await page.waitForFunction(() => document.querySelector('.filler-video-dialog video')?.currentTime > .1)
            assert.equal(await video.evaluate(element => element.videoWidth), 1280)
            await page.keyboard.press('Escape')
            await video.waitFor({ state: 'detached' })
        }
        await page.setViewportSize({ width: 320, height: 720 })
        await assertFits(page)
        const deleteClip = composer.getByRole('button', { name: 'Delete clip', exact: true })
        const deleteDialog = page.getByRole('dialog', { name: 'Delete generated clip?' })
        const keepClip = deleteDialog.getByRole('button', { name: 'Cancel' })
        await deleteClip.press('Enter')
        await deleteDialog.waitFor()
        assert(await keepClip.evaluate(button => button === document.activeElement))
        assert.equal(await deleteDialog.getByRole('list').count(), 0)
        await page.keyboard.press('Escape')
        await deleteDialog.waitFor({ state: 'hidden' })
        assert.equal(clipDeletes, 0)
        assert(await deleteClip.evaluate(button => button === document.activeElement))
        await deleteClip.click()
        await deleteDialog.waitFor()
        assert.equal(await deleteDialog.getByRole('list').count(), 0)
        fillerInUse = true
        await deleteDialog.getByRole('button', { name: 'Delete clip', exact: true }).click()
        await composer.getByText('Clip usage changed.', { exact: false }).waitFor()
        assert.equal(generatorJobs.length, 1)
        await deleteClip.click()
        await deleteDialog.getByText('Evening filler', { exact: true }).waitFor()
        await deleteDialog.getByText('Evening channel', { exact: true }).waitFor()
        await deleteDialog.getByRole('button', { name: 'Delete clip', exact: true }).click()
        await composer.getByText('Generated clip deleted.', { exact: true }).waitFor()
        assert.equal(generatorJobs.length, 0)
        await page.goto(`${origin}/#!/channels`)
        await page.getByRole('button', { name: 'Create channel' }).click()
        await editor.locator('#channelNumber').fill('37')
        await editor.locator('#channelName').fill('Synthetic Guide Channel')
        await editor.getByRole('button', { name: 'Generated TV', exact: true }).press('Enter')
        const generatedForm = editor.getByRole('form', { name: 'Generated channel' })
        assert.equal(await generatedForm.getByLabel('Source', { exact: true }).inputValue(), 'guide')
        await assertFits(page)
        await generatedForm.getByRole('button', { name: 'Add generated channel' }).press('Enter')
        await page.getByRole('button', { name: 'Synthetic Guide Channel', exact: true }).waitFor()
        assert.deepEqual(channels.get(37)._generatedChannel, { type: 'guide' })
        await page.getByRole('button', { name: 'Create channel' }).click()
        await editor.locator('#channelNumber').fill('38')
        await editor.locator('#channelName').fill('Synthetic Weather Channel')
        await editor.getByRole('button', { name: 'Generated TV', exact: true }).press('Enter')
        assert.equal(await generatedForm.getByRole('option', { name: 'Sports (unavailable)' }).isDisabled(), true)
        await generatedForm.getByLabel('Source', { exact: true }).selectOption('weather')
        const query = generatedForm.getByLabel('US city or ZIP code')
        let respond
        const delayed = new Promise(resolve => { respond = resolve })
        await page.route('**/api/generated-channels/weather/locations', route => {
            respond(route)
        }, { times: 1 })
        await query.fill('Portland')
        await query.press('Enter')
        const staleRequest = await delayed
        assert.equal(await generatedForm.getByRole('button', { name: 'Searching locations' }).getAttribute('aria-disabled'), 'true')
        await query.fill('No matches')
        await staleRequest.fulfill({ json: [{ name: 'Portland, Maine', latitude: 43.66, longitude: -70.25 }] })
        await query.press('Enter')
        await generatedForm.getByText('No matches.', { exact: false }).waitFor()
        assert.equal(await generatedForm.getByRole('button', { name: 'Add Portland, Maine' }).count(), 0)
        await query.fill('Springfield')
        await query.press('Enter')
        await generatedForm.getByRole('button', { name: 'Add Springfield, Missouri', exact: true }).waitFor()
        await generatedForm.getByRole('button', { name: 'Add Springfield, Illinois', exact: true }).press('Enter')
        assert(await query.evaluate(input => input === document.activeElement))
        assert(!channels.has(38), 'A lookup or selection unexpectedly saved the channel')
        await query.fill('02108')
        await query.press('Enter')
        await generatedForm.getByRole('button', { name: 'Add Boston, Massachusetts', exact: true }).press('Space')
        assert(await generatedForm.evaluate(element => element.scrollWidth <= element.clientWidth + 1))
        await generatedForm.getByRole('button', { name: 'Add generated channel' }).press('Enter')
        await page.getByRole('button', { name: 'Synthetic Weather Channel', exact: true }).waitFor()
        assert.deepEqual(channels.get(38)._generatedChannel, { type: 'weather',
            locations: [{ name: 'Springfield, Illinois', latitude: 39.8, longitude: -89.6 },
                { name: 'Boston, Massachusetts', latitude: 42.36, longitude: -71.06 }] })
        await page.goto(`${origin}/#!/player`)
        for (const number of ['37', '38']) {
            await page.getByLabel('Channel:', { exact: true }).selectOption(number)
            assert.equal(await page.getByRole('button', { name: 'Watch in browser' }).isEnabled(), true)
        }
        if (process.env.BROWSER_TV_FIXTURE_PATH) {
            await page.goto(`${origin}/#!/player`)
            await page.getByLabel('Channel:', { exact: true }).selectOption('7')
            await page.getByRole('button', { name: 'Watch in browser' }).click()
            const stage = page.getByRole('region', { name: 'TV playback and shortcuts' })
            const live = page.locator('.browser-tv video')
            await page.waitForFunction(() => document.querySelector('.browser-tv video').currentTime > .1)
            const banner = stage.getByRole('region', { name: 'Program information' })
            const info = stage.getByRole('button', { name: 'Info', exact: true })
            await banner.getByRole('heading', { name: 'Synthetic on air' }).waitFor()
            await banner.getByText('The Mystery Clock', { exact: true }).waitFor()
            await banner.getByText('A clock stops at midnight.').waitFor()
            assert.equal(await banner.getByRole('progressbar', { name: 'Schedule progress' }).getAttribute('value'), '25')
            assert.match(await banner.innerText(), /P[DS]T/)
            assert.equal(await banner.getByRole('button', { name: 'Close info' }).count(), 0)
            await info.press('Enter')
            assert.equal(await info.getAttribute('aria-expanded'), 'true')
            assert(await banner.evaluate(el => el === document.activeElement))
            await banner.getByRole('button', { name: 'Close info' }).press('Enter')
            assert(await info.evaluate(el => el === document.activeElement))
            let boundaryRequests = 0
            await page.route('**/api/guide/now-next?channel=7', route => {
                if (boundaryRequests++ === 1) return route.fulfill({ status: 503, json: {} })
                const sampledAt = Date.now()
                return route.fulfill({ json: { sampledAt, updatedAt: sampledAt, freshUntil: sampledAt + 3600000,
                    channels: { 7: { now: { title: 'Ending soon', start: new Date(sampledAt - 3000).toISOString(),
                        stop: new Date(sampledAt + 1500).toISOString() } } } } })
            }, { times: 2 })
            await info.click()
            await banner.getByRole('heading', { name: 'Ending soon' }).waitFor()
            await banner.getByText('Program information unavailable').waitFor()
            await banner.getByRole('heading', { name: 'Synthetic on air' }).waitFor({ timeout: 10000 })
            await stage.getByRole('button', { name: 'Guide', exact: true }).click()
            await stage.getByText('Now: Synthetic on air — The Mystery Clock', { exact: true }).waitFor()
            await stage.getByText('Next: Synthetic up next', { exact: true }).waitFor()
            await stage.getByRole('button', { name: 'Quick settings' }).click()
            await stage.getByText('Shortcuts work', { exact: false }).waitFor()
            await live.focus()
            await stage.getByRole('button', { name: 'Stop watching' }).click()
            assert.equal(await live.getAttribute('src'), null)
            await page.evaluate(() => localStorage.setItem('dizquetv-browser-tv-keys', JSON.stringify({
                next: 'n', previous: 'p', quieter: 'ArrowDown', louder: 'ArrowUp', guide: 'g', settings: 'i', fullscreen: 'f',
            })))
            await page.getByRole('link', { name: 'Open dedicated Browser TV' }).click()
            await page.waitForURL('**/#!/browser-tv')
            await page.getByRole('navigation', { name: 'Main navigation' }).waitFor({ state: 'detached' })
            await page.getByLabel('Channel:', { exact: true }).selectOption('7')
            await page.locator('.browser-tv-header .btn-primary:not(:disabled)').filter({ hasText: 'Watch selected channel' }).press('Enter')
            await page.waitForFunction(() => document.querySelector('.browser-tv video').currentTime > .1)
            assert.equal(await page.evaluate(() => document.fullscreenElement), null)
            assert(await live.evaluate(video => video.playsInline && video.controls))
            await banner.waitFor({ state: 'visible' })
            await banner.waitFor({ state: 'hidden', timeout: 8000 })
            await stage.press('i')
            await stage.getByLabel('Info', { exact: true }).waitFor()
            assert.equal(await stage.getByLabel('Next channel', { exact: true }).inputValue(), 'n')
            assert.equal(await stage.getByLabel('Info', { exact: true }).inputValue(), 'a')
            await stage.press('a')
            await banner.getByRole('heading', { name: 'Synthetic on air' }).waitFor()
            assert.equal(await stage.getByLabel('Info', { exact: true }).count(), 0)
            await stage.getByRole('button', { name: 'Guide', exact: true }).click()
            assert.equal(await banner.count(), 0)
            await stage.getByRole('button', { name: /The Mystery Clock/ }).click()
            assert(await stage.getByRole('button', { name: 'Guide', exact: true }).evaluate(el => el === document.activeElement))
            await stage.press('f')
            await page.waitForFunction(() => document.fullscreenElement?.classList.contains('browser-tv-dedicated'))
            await page.getByRole('button', { name: 'Exit fullscreen' }).click()
            await page.waitForFunction(() => !document.fullscreenElement)
            let hold
            const pending = new Promise(resolve => { hold = resolve })
            await page.route('**/api/guide/now-next?channel=7', hold, { times: 1 })
            await info.click()
            const oldRequest = await pending
            await page.route('**/api/guide/now-next?channel=37', route => {
                const sampledAt = Date.now()
                return route.fulfill({ json: { sampledAt, updatedAt: sampledAt - 3600000, freshUntil: sampledAt - 1000,
                    channels: { 37: { now: { title: 'Stale listing', start: new Date(sampledAt - 3000).toISOString(),
                        stop: new Date(sampledAt + 300000).toISOString() } } } } })
            })
            await page.getByLabel('Channel:', { exact: true }).selectOption('37')
            await page.getByRole('button', { name: 'Tune selected channel' }).click()
            await banner.getByText('Program information unavailable').waitFor()
            const sampledAt = Date.now()
            await oldRequest.fulfill({ json: { sampledAt, updatedAt: sampledAt, freshUntil: sampledAt + 3600000,
                channels: { 7: { now: { title: 'Wrong channel', start: new Date(sampledAt - 3000).toISOString(),
                    stop: new Date(sampledAt + 300000).toISOString() } } } } })
            await info.click()
            assert.equal(await banner.getByRole('heading').count(), 0)
            assert.equal(await banner.getByRole('progressbar').count(), 0)
            await page.setViewportSize({ width: 320, height: 720 })
            await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
            assert(await banner.evaluate(el => el.scrollWidth <= el.clientWidth + 1 &&
                el.getBoundingClientRect().right <= innerWidth))
            await banner.getByRole('button', { name: 'Close info' }).press('Enter')
            await page.evaluate(() => { document.documentElement.style.fontSize = '' })
            await page.getByRole('link', { name: 'Back to Player' }).click()
            await page.waitForURL('**/#!/player')
        }
        assert.deepEqual(unexpected, [])
        assert.deepEqual(blocked, [])
        assert.deepEqual(pageErrors, [])
        console.log('Browser behavior checks passed (channel, Plex browse, guide, player, mobile layout and touch)')
    } catch (error) {
        console.error('Fixture diagnostics:', { plexRequests, unexpected, blocked, pageErrors })
        throw error
    } finally {
        try {
            if (context) await context.close()
        } finally {
            try {
                if (server) {
                    server.closeAllConnections()
                    await new Promise(resolve => server.close(resolve))
                }
            } finally {
                if (previousTmp === undefined) delete process.env.TMPDIR
                else process.env.TMPDIR = previousTmp
                fs.rmSync(scratch, { recursive: true, force: true })
            }
        }
    }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
