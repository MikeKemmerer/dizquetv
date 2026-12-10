const assert = require('assert');
const http = require('http');
const dizquetv = require('../web/services/dizquetv');
const plex = require('../web/services/plex');

const jsonHeaders = { 'Content-Type': 'application/json; charset=utf-8' };
const tick = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
    let resolve, reject;
    const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
    return { promise, resolve, reject };
}

async function testDizquetv() {
    const calls = [];
    let status = 200;
    const request = (config) => {
        calls.push(config);
        return Promise.resolve({ status, data: { endpoint: config.url } });
    };
    request.get = (url) => request({ method: 'GET', url });
    let injectedDeferrals = 0;
    const clients = [dizquetv.createClient(request), dizquetv.createClient(request, () => {
        injectedDeferrals++;
        return deferred();
    })];

    for (const client of clients) {
        async function expectCall(promise, expected) {
            assert.deepStrictEqual(await promise, { endpoint: expected.url });
            assert.deepStrictEqual(calls.pop(), expected);
        }
        await expectCall(client.getVersion(), { method: 'GET', url: '/api/version' });
        await expectCall(client.getChannelSources(42), { method: 'GET', url: '/api/channel-sources/42' });
        const expected = { id: 'saved-id', revision: 'saved-revision', instance: 'saved-instance' };
        const sourceEdits = { add: [], pause: [], recipe: { mode: 'continuous' } };
        await expectCall(client.checkChannelSource(42, 'source-id', expected), {
            method: 'POST', url: '/api/channel-sources/42/source-id/check',
            data: JSON.stringify({ expected }), headers: jsonHeaders,
        });
        await expectCall(client.saveChannelEditor({ number: 42 }, expected, sourceEdits), {
            method: 'PUT', url: '/api/channel-editor', data: JSON.stringify({ channel: { number: 42 }, expected, sourceEdits }), headers: jsonHeaders,
        });
        await expectCall(client.getChannelPrograms(42), { method: 'GET', url: '/api/channel/programs/42' });
        const from = new Date('2024-01-01T00:00:00Z');
        const to = new Date('2024-01-02T00:00:00Z');
        await expectCall(client.getChannelLineup(42, from, to), {
            method: 'GET', url: `/api/guide/channels/42?dateFrom=${from.toISOString()}&dateTo=${to.toISOString()}`,
            headers: jsonHeaders
        });
        const value = { name: 'sample', $$hashKey: 'ignored', nested: { $$private: 1, keep: 2 } };
        const serialized = '{"name":"sample","nested":{"keep":2}}';
        for (const [method, url, result] of [
            ['PUT', '/api/plex-settings', client.updatePlexSettings(value)],
            ['POST', '/api/plex-settings', client.resetPlexSettings(value)],
            ['PUT', '/api/ffmpeg-settings', client.updateFfmpegSettings(value)],
            ['POST', '/api/ffmpeg-settings', client.resetFfmpegSettings(value)],
            ['PUT', '/api/xmltv-settings', client.updateXmltvSettings(value)],
            ['POST', '/api/xmltv-settings', client.resetXmltvSettings(value)],
            ['PUT', '/api/hdhr-settings', client.updateHdhrSettings(value)],
            ['POST', '/api/hdhr-settings', client.resetHdhrSettings(value)],
            ['POST', '/api/channel', client.addChannel(value)],
            ['PUT', '/api/channel', client.updateChannel(value)],
            ['DELETE', '/api/channel', client.removeChannel(value)],
            ['POST', '/api/filler/7', client.updateFiller(7, value)],
            ['PUT', '/api/filler', client.createFiller(value)],
            ['PUT', '/api/show', client.createShow(value)],
            ['POST', '/api/show/7', client.updateShow(7, value)]
        ]) {
            assert.deepStrictEqual(await result, { endpoint: url });
            const call = calls.shift();
            assert.deepStrictEqual(call, { method, url, data: serialized, headers: jsonHeaders });
        }
        const server = { name: 'example' };
        await expectCall(client.addPlexServer(server), {
            method: 'PUT', url: '/api/plex-servers', data: server, headers: jsonHeaders
        });
        const file = { syntheticFile: true };
        await expectCall(client.uploadImage(file), {
            method: 'POST', url: '/api/upload/image', data: file, headers: { 'Content-Type': undefined }
        });
        await expectCall(client.getAllSettings(), { method: 'GET', url: '/api/settings/cache', headers: jsonHeaders });
        status = 204;
        await assert.rejects(client.getAllSettings());
        calls.pop();
        status = 200;
    }
    assert.strictEqual(injectedDeferrals, 2);

    const error = new Error('synthetic failure');
    const failed = dizquetv.createClient(() => Promise.reject(error));
    await assert.rejects(failed.getVersion(), (err) => err === error);
    await assert.rejects(failed.checkNewPlexServer({}), (err) => err === error);
}

async function testPlexAuth() {
    {
        const calls = [];
        let callback;
        let cancelled = 0;
        let closed = 0;
        let opened;
        const timer = {};
        const browserWindow = {
            innerWidth: 1200, innerHeight: 800,
            open: (...args) => { opened = args; return { close: () => { closed++; } }; }
        };
        const request = (config) => {
            calls.push({ ...config, headers: { ...config.headers } });
            const path = new URL(config.url).pathname;
            if (config.method === 'POST') return Promise.resolve({ data: { id: 12, code: 'fake-code' } });
            if (path.endsWith('/12')) return Promise.resolve({ data: { authToken: 'fake-token' } });
            return Promise.resolve({ data: [{ provides: 'server', name: 'fake' }, { provides: 'player' }] });
        };
        const startInterval = (fn, delay) => { assert.strictEqual(delay, 2000); callback = fn; return timer; };
        const cancelInterval = (id) => { assert.strictEqual(id, timer); cancelled++; };
        const client = plex.createClient({ request, browserWindow, startInterval, cancelInterval });
        const login = client.login();
        await tick();
        assert.strictEqual(opened[1], '_blank');
        assert.match(opened[0], /code=fake-code/);
        assert.strictEqual(opened[2], 'height=700, width=800, top=-300, left=1400');
        callback();
        const result = await login;
        assert.deepStrictEqual(result.servers, [{ provides: 'server', name: 'fake' }]);
        assert.strictEqual(result.data.code, 'fake-code');
        assert.deepStrictEqual(calls.map((c) => c.method), ['POST', 'GET', 'GET']);
        assert.strictEqual(calls[0].headers['X-Plex-Token'], undefined);
        assert.strictEqual(calls[1].headers['X-Plex-Token'], undefined);
        assert.strictEqual(calls[2].headers['X-Plex-Token'], 'fake-token');
        assert.strictEqual(cancelled, 1);
        assert.strictEqual(closed, 1);
    }

    const failure = new Error('synthetic pin failure');
    const client = plex.createClient({ request: () => Promise.reject(failure) });
    await assert.rejects(client.login(), (err) => err === failure);

    for (const failedStage of ['poll', 'resources']) {
        let callback;
        let cancelled = 0;
        let closed = 0;
        let requestCount = 0;
        const client = plex.createClient({
            request: () => {
                requestCount++;
                if (requestCount === 1) return Promise.resolve({ data: { id: 1, code: 'fake-code' } });
                if (requestCount === 2 && failedStage === 'resources') return Promise.resolve({ data: { authToken: 'fake-token' } });
                return Promise.reject(failure);
            },
            browserWindow: { innerWidth: 1, innerHeight: 1, open: () => ({ close: () => { closed++; } }) },
            startInterval: (fn) => { callback = fn; return 1; },
            cancelInterval: () => { cancelled++; }
        });
        const login = client.login();
        const rejection = assert.rejects(login, (err) => err === failure);
        await tick();
        callback();
        await rejection;
        assert.strictEqual(cancelled, 1);
        assert.strictEqual(closed, 1);
    }

    let callback;
    let cancelled = 0;
    let closed = 0;
    const timeoutClient = plex.createClient({
        request: (config) => Promise.resolve({ data: config.method === 'POST'
            ? { id: 1, code: 'fake-code' } : { authToken: null } }),
        browserWindow: { innerWidth: 1, innerHeight: 1, open: () => ({ close: () => { closed++; } }) },
        startInterval: (fn) => { callback = fn; return 1; },
        cancelInterval: () => { cancelled++; }
    });
    const login = timeoutClient.login();
    const rejection = assert.rejects(login, (err) => typeof err === 'string' && err.includes('Timed Out'));
    await tick();
    for (let i = 0; i < 60; i++) { callback(); await tick(); }
    await rejection;
    assert.strictEqual(cancelled, 1);
    assert.strictEqual(closed, 1);
}

async function testPlexLibrary() {
    const calls = [];
    const responses = {
        '/': {},
        '/library/sections': { Directory: [{ key: '1', title: 'Movies', composite: '/art', type: 'movie' }] },
        '/library/sections/1/genre': { Directory: [{ type: 'genre', title: 'Comedy', fastKey: '/genre' }] },
        '/playlists': { Metadata: [{ playlistType: 'audio', title: 'Mix', key: '/mix', composite: '/cover', duration: 123 }] },
        '/streams': { Metadata: [{ Media: [{ Part: [{ Stream: [{ key: '/subtitle' }] }] }] }] },
        '/library/sections/1/all': { Metadata: [{ type: 'movie', title: 'Film', key: '/film', ratingKey: '3', thumb: '/poster', duration: 1000, year: 2020, Media: [{ Part: [{ key: '/media', file: '/film.mkv' }] }] }] }
    };
    const server = http.createServer((req, res) => {
        calls.push({ url: req.url, token: req.headers['x-plex-token'] });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ MediaContainer: responses[req.url] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const source = { uri: `http://127.0.0.1:${server.address().port}`, accessToken: 'fake-token' };
        const client = plex.createClient({});
        assert.strictEqual(await client.check(source), 1);
        const library = await client.getLibrary(source);
        assert.deepStrictEqual(library[0].genres, [{ title: 'Genre: Comedy', key: '/genre', type: 'genre' }]);
        assert.strictEqual(library[0].icon, `${source.uri}/art?X-Plex-Token=fake-token`);
        assert.strictEqual((await client.getPlaylists(source))[0].title, 'Mix');
        assert.strictEqual((await client.getStreams(source, '/streams'))[0].key, `${source.uri}/subtitle?X-Plex-Token=fake-token`);
        const errors = [];
        const nested = await client.getNested(source, library[0], false, errors);
        assert.strictEqual(nested[1].title, 'Film');
        assert.strictEqual(nested[1].date, '2020-01-01');
        assert.strictEqual(nested[1].file, '/film.mkv');
        assert.deepStrictEqual(errors, []);
        assert.ok(calls.every((call) => call.token === 'fake-token'));
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

async function run() {
    await testDizquetv();
    await testPlexAuth();
    await testPlexLibrary();
    console.log('API client tests passed');
}

run().catch((err) => { console.error(err); process.exitCode = 1; });
