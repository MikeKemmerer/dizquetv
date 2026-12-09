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
                if (pathname === '/api/plex-servers') {
                    return send(200, [{ name: 'Synthetic Plex', uri: origin, accessToken: syntheticToken }])
                }
                if (pathname === '/api/channel' && ['POST', 'PUT'].includes(req.method)) {
                    let body = ''
                    for await (const chunk of req) {
                        body += chunk
                        if (body.length > 1000000) throw new Error('Request body too large')
                    }
                    const channel = JSON.parse(body)
                    writes.push({ method: req.method, channel: structuredClone(channel) })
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
                    '/library/sections': { Directory: [{ key: '1', title: 'Synthetic Movies', composite: '/art', type: 'movie' }] },
                    '/library/sections/1/genre': { Directory: [] },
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
        const replicas = toolsEditor.getByRole('group', { name: 'Replicate', exact: true })
            .getByLabel('Replicas', { exact: true })
        await replicas.fill('2')
        await replicas.focus()
        await page.keyboard.press('Tab')
        const replicate = toolsEditor.getByRole('button', { name: 'Replicate', exact: true })
        assert.equal(await replicate.evaluate(element => element === document.activeElement), true,
            'Tool parameter keyboard order no longer leads to its action')
        await page.keyboard.press('Enter')
        await toolsEditor.getByText('Total: 2000', { exact: true }).waitFor()
        await toolsEditor.getByRole('button', { name: 'Cancel', exact: true }).click()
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
        assert.equal(writes.length, 2, 'Cancelling a phone edit changed saved data')
        await page.getByRole('button', { name: 'Synthetic Edited', exact: true }).waitFor()
        await assertFits(page)
        await page.goto(`${origin}/#!/settings#ffmpeg`)
        await page.getByRole('heading', { name: 'FFMPEG Settings', exact: true }).waitFor()
        await page.locator('#ffmpegPath').waitFor()
        await assertFits(page)
        const resetBox = await page.getByRole('button', { name: 'Reset Options', exact: true }).boundingBox()
        const updateBox = await page.getByRole('button', { name: 'Update', exact: true }).boundingBox()
        assert(resetBox.x >= 0 && updateBox.x >= 0 &&
            resetBox.x + resetBox.width <= 320 && updateBox.x + updateBox.width <= 320)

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
