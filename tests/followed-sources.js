const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const ChannelDB = require('../src/dao/channel-db');
const ChannelService = require('../src/services/channel-service');
const PlexServerDB = require('../src/dao/plex-server-db');
const cache = require('../src/channel-cache');
const { PlexSourceDiscovery } = require('../src/services/plex-source-discovery');
const { FollowedSources, LIMITS } = require('../src/services/followed-sources');

const clone = value => JSON.parse(JSON.stringify(value));
const episode = (id, extra = {}) => ({
    ratingKey: String(id), title: `Synthetic episode ${id}`, duration: 60000,
    type: 'episode', parentIndex: 1, index: Number(id), grandparentTitle: 'Synthetic show', ...extra,
});
const source = { kind: 'show', key: '100', mediaType: 'episode', order: 'source', excludeSpecials: false };
const connection = {
    _id: 'connection-one', _sourceAccessId: randomUUID(), uri: 'http://127.0.0.1:32400',
    name: 'Synthetic server', accessToken: 'synthetic-token-not-a-credential',
};
const page = (rows, offset = 0, total = rows.length) => ({
    status: 200, data: { MediaContainer: { offset, totalSize: total, size: rows.length, Metadata: rows } },
});
const identity = () => ({ status: 200, data: { MediaContainer: { machineIdentifier: 'synthetic-machine' } } });

async function providerTests() {
    const calls = [];
    let rows = [episode(3), episode(1), episode(2), episode(4, { parentIndex: 0 })];
    const request = async config => {
        calls.push(config);
        assert(!config.url.includes(connection.accessToken));
        assert.equal(config.headers['X-Plex-Token'], connection.accessToken);
        assert.equal(config.maxRedirects, 0);
        assert(config.timeout > 0 && config.maxContentLength > 0 && config.signal);
        if (new URL(config.url).pathname === '/') return identity();
        const offset = config.params['X-Plex-Container-Start'];
        return page(rows.slice(offset, offset + config.params['X-Plex-Container-Size']), offset, rows.length);
    };
    const provider = new PlexSourceDiscovery({ request, limits: { pageSize: 2 } });
    const result = await provider.scan({ ...source, excludeSpecials: true, order: 'episode' }, connection);
    assert.deepEqual(result.items.map(item => item.ratingKey), ['1', '2', '3']);
    assert.equal(result.machineIdentifier, 'synthetic-machine');
    assert.deepEqual(calls.slice(1).map(call => call.params['X-Plex-Container-Start']), [0, 2]);
    rows = [];
    assert.deepEqual((await provider.scan(source, connection)).items, []);
    for (const [label, response, code] of [
        ['missing total', { status: 200, data: { MediaContainer: { size: 0, offset: 0, Metadata: [] } } }, 'SOURCE_INCOMPLETE_SCAN'],
        ['missing offset', { status: 200, data: { MediaContainer: { size: 0, totalSize: 0, Metadata: [] } } }, 'SOURCE_INCOMPLETE_SCAN'],
        ['short body', page([], 0, 1), 'SOURCE_INCOMPLETE_SCAN'],
        ['missing item list', { status: 200, data: { MediaContainer: { size: 1, offset: 0, totalSize: 1 } } }, 'SOURCE_INCOMPLETE_SCAN'],
        ['wrong size', { status: 200, data: { MediaContainer: { size: 2, offset: 0, totalSize: 1, Metadata: [episode(1)] } } }, 'SOURCE_INCOMPLETE_SCAN'],
        ['invalid duration', page([episode(1, { duration: NaN })]), 'SOURCE_INVALID_RESPONSE'],
        ['missing identity', page([episode(1, { ratingKey: undefined })]), 'SOURCE_INVALID_RESPONSE'],
        ['expired authorization', { status: 401 }, 'SOURCE_AUTHORIZATION'],
        ['forbidden', { status: 403 }, 'SOURCE_AUTHORIZATION'],
        ['redirect', { status: 302 }, 'SOURCE_UNAVAILABLE'],
    ]) {
        const broken = new PlexSourceDiscovery({ request: async config => new URL(config.url).pathname === '/' ? identity() : response });
        await assert.rejects(broken.scan(source, connection), { code }, label);
    }
    let contentPages = 0;
    const shifting = new PlexSourceDiscovery({ limits: { pageSize: 1 }, request: async config =>
        new URL(config.url).pathname === '/' ? identity() : ++contentPages === 1
            ? page([episode(1)], 0, 2) : page([episode(2)], 1, 3) });
    await assert.rejects(shifting.scan(source, connection), { code: 'SOURCE_INCOMPLETE_SCAN' });
    for (const limits of [{ pages: 1 }, { items: 1 }, { bytes: 32 }]) {
        rows = [episode(1), episode(2)];
        await assert.rejects(new PlexSourceDiscovery({ request, limits }).scan(source, connection), { code: 'SOURCE_SCAN_LIMIT' });
    }
    await assert.rejects(provider.scan({ ...source, machineIdentifier: 'different-machine' }, connection), { code: 'SOURCE_CONNECTION_CHANGED' });
    for (const uri of ['https://bad.invalid/?X-Plex-Token=not-used', 'file:///tmp/anything', 'http://user:password@host/']) {
        await assert.rejects(provider.scan(source, { ...connection, uri }), { code: 'SOURCE_CONNECTION_CHANGED' });
    }
    let timeoutCalls = 0;
    const timeout = new PlexSourceDiscovery({ limits: { timeout: 1 }, request: async () => {
        timeoutCalls++;
        await new Promise(resolve => setTimeout(resolve, 10));
        return identity();
    } });
    await assert.rejects(timeout.scan(source, connection), { code: 'SOURCE_SCAN_LIMIT' });
    assert.equal(timeoutCalls, 1);
    const collectionCalls = [];
    const collection = new PlexSourceDiscovery({ request: async config => {
        const pathname = new URL(config.url).pathname;
        collectionCalls.push(pathname);
        if (pathname === '/') return identity();
        if (pathname === '/library/collections/100/children') return page([{ type: 'show', ratingKey: '200' }]);
        assert.equal(pathname, '/library/metadata/200/allLeaves');
        return page([episode(1)]);
    } });
    assert.equal((await collection.scan({ ...source, kind: 'collection' }, connection)).items.length, 1);
    assert.equal(collectionCalls.length, 3);
    const playlist = new PlexSourceDiscovery({ request: async config => new URL(config.url).pathname === '/'
        ? identity() : page([episode(1, { playlistItemID: '11' }), episode(1, { playlistItemID: '12' }),
            { type: 'movie', ratingKey: '2', title: 'Synthetic movie', duration: 60000, playlistItemID: '13' }]) });
    assert.deepEqual((await playlist.scan({ ...source, kind: 'playlist', mediaType: 'video' }, connection))
        .items.map(item => item.playlistItemId), ['11', '12', '13']);
    let libraryParams;
    const library = new PlexSourceDiscovery({ request: async config => {
        if (new URL(config.url).pathname === '/') return identity();
        assert.equal(new URL(config.url).pathname, '/library/sections/100/all');
        libraryParams = config.params;
        return page([]);
    } });
    await library.scan({ ...source, kind: 'library' }, connection);
    assert.equal(libraryParams.type, 4, 'Show libraries must enumerate episodes, not just series containers');

    const movie = (id, duration) => ({ ratingKey: String(id), title: `Synthetic movie ${id}`, type: 'movie', duration });
    rows = [movie(1, 60000), movie(2), movie(3, 0), movie(4, 60000)];
    const movieLibrary = { ...source, kind: 'library', mediaType: 'movie' };
    assert.deepEqual((await provider.scan(movieLibrary, connection)).items.map(item => item.ratingKey), ['1', '4']);
    rows[1] = movie(2, 60000);
    assert.deepEqual((await provider.scan(movieLibrary, connection)).items.map(item => item.ratingKey), ['1', '2', '4']);
    rows[1] = movie(2, -1);
    await assert.rejects(provider.scan(movieLibrary, connection), { code: 'SOURCE_INVALID_RESPONSE' });

    let server;
    try {
        server = http.createServer((req, res) => {
            assert.equal(req.headers['x-plex-token'], connection.accessToken);
            assert(!req.url.includes(connection.accessToken));
            const body = req.url === '/' ? identity().data : req.url === '/library/metadata/1'
                ? { MediaContainer: { Metadata: [{ ...episode(1), Media: [{ Part: [{ key: '/library/parts/1/file.mp4' }] }] }] } }
                : page([episode(1)]).data;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(body));
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const actual = await new PlexSourceDiscovery().scan(source, { ...connection, uri: `http://127.0.0.1:${server.address().port}` });
        assert.equal(actual.items[0].ratingKey, '1');
        const hydrated = await new PlexSourceDiscovery().resolve(actual.items[0], {
            ...source, connectionId: connection._id, machineIdentifier: actual.machineIdentifier,
        }, { ...connection, uri: `http://127.0.0.1:${server.address().port}` });
        assert.equal(hydrated.plexFile, '/library/parts/1/file.mp4');
        assert.equal(hydrated.duration, actual.items[0].duration);
        assert(!JSON.stringify(hydrated).includes(connection.accessToken));
    } finally {
        if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    }
}

async function persistenceTests(folder) {
    const db = new ChannelDB(folder);
    let channels = new ChannelService(db);
    let server = clone(connection), mode = 'ready', checks = 0;
    let beforeResult = async () => {};
    let rows = [episode(1), episode(2), episode(3), episode(4, { duration: undefined })];
    const provider = new PlexSourceDiscovery({ request: async config => {
        if (new URL(config.url).pathname === '/') { checks++; return identity(); }
        await beforeResult();
        if (mode === 'offline') throw new Error('Untrusted error with synthetic-token-not-a-credential');
        if (mode === 'auth') return { status: 401 };
        if (mode === 'partial') return page([], 0, 1);
        if (mode === 'overlap') return page([episode(1), episode(1)]);
        return page(rows);
    } });
    const make = () => new FollowedSources({ channelService: channels, resolveConnection: async id => id === server?._id ? clone(server) : null,
        provider, now: () => Date.UTC(2026, 0, checks + 1) });
    let sources = make();
    const snapshot = number => channels.recovery.snapshot(number);
    const getSource = async (id, number = 7) => (await snapshot(number)).channel._followedSources.sources.find(item => item.id === id);
    const fixture = number => ({
        number, name: 'Synthetic followed-source channel', startTime: '2024-01-01T00:00:00Z',
        programs: [{ serverKey: connection.name, key: '/library/metadata/1', duration: 60000, title: 'Already scheduled' }],
        fallback: [], onDemand: { isOnDemand: false },
    });
    await channels.saveChannel(7, fixture(7));
    const original = (await snapshot(7)).channel;
    await assert.rejects(sources.follow(7, { ...source, connectionId: server._id }), { code: 'SOURCE_REVISION_REQUIRED' });
    await assert.rejects(sources.follow(7, { ...source, connectionId: '../outside' }, await snapshot(7)), { code: 'SOURCE_INVALID_CONFIG' });
    const first = await sources.follow(7, { ...source, connectionId: server._id }, await snapshot(7));
    await assert.rejects(sources.follow(7, { ...source, connectionId: server._id }, await snapshot(7)), { code: 'SOURCE_ALREADY_FOLLOWED' });
    await assert.rejects(sources.follow(7, { ...source, key: '101', connectionId: server._id }, { ...await snapshot(7), revision: 'stale' }),
        { code: 'CHANNEL_CONFLICT' });
    const lineup = { duration: 60000, start: 10000, redirectChannels: [], title: 'Playing synthetic program' };
    cache.recordPlayback({ update: () => {} }, 7, 100000, lineup);
    let events = 0, fixups = 0;
    channels.on('channel-update', () => events++);
    channels.setOnDemandService({ fixupChannelBeforeSave: () => fixups++ });
    assert.equal((await sources.check(7, first)).added, 2);
    assert.equal(events, 0);
    assert.equal(fixups, 0);
    assert.equal(cache.getCurrentLineupItem(7, 100001).title, lineup.title, 'Discovery flushed active playback');
    let saved = await snapshot(7);
    assert.deepEqual(saved.channel.programs, original.programs);
    assert.equal(saved.channel.startTime, original.startTime);
    assert.equal(saved.channel.duration, original.duration);
    assert.deepEqual(saved.channel.onDemand, original.onDemand);
    assert.deepEqual((await getSource(first)).queue.map(item => item.ratingKey), ['2', '3']);
    assert.equal((await getSource(first)).imported.length, 3);
    assert.equal((await sources.check(7, first)).added, 0);
    rows[3] = episode(4);
    assert.equal((await sources.check(7, first)).added, 1);
    const baseline = await getSource(first);
    const serialized = JSON.stringify(saved.channel._followedSources);
    assert(!serialized.includes(connection.accessToken));
    assert(!serialized.includes(connection.uri));
    for (const [scenario, code] of [['offline', 'SOURCE_UNAVAILABLE'], ['partial', 'SOURCE_INCOMPLETE_SCAN'], ['overlap', 'SOURCE_INCOMPLETE_SCAN']]) {
        mode = scenario;
        await assert.rejects(sources.check(7, first), { code });
        const failed = await getSource(first);
        assert.deepEqual(failed.queue, baseline.queue);
        assert.deepEqual(failed.imported, baseline.imported);
        assert.equal(failed.lastSuccess, baseline.lastSuccess);
        assert.equal(failed.lastError, code);
        assert.notEqual(failed.lastAttempt, baseline.lastAttempt);
        assert.equal(failed.paused, false);
        assert(!JSON.stringify(failed).includes(connection.accessToken));
        assert.equal(cache.getCurrentLineupItem(7, 100001).title, lineup.title, 'A failed source scan flushed active playback');
    }
    mode = 'ready';
    let release, entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    beforeResult = () => new Promise(resolve => { release = resolve; entered(); });
    const pending = sources.check(7, first);
    await waiting;
    const beforeChecks = checks;
    const duplicate = sources.check(7, first);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(checks, beforeChecks, 'Concurrent checks were not deduplicated');
    const manual = await snapshot(7);
    await channels.saveChannel(7, { ...manual.channel, name: 'Newer manual edit' }, { expected: manual });
    release();
    assert.deepEqual(await pending, await duplicate);
    assert.equal((await snapshot(7)).channel.name, 'Newer manual edit', 'Discovery overwrote a newer editor save');
    assert.equal((await getSource(first)).paused, false, 'Ordinary edits paused hands-free following');
    beforeResult = async () => {};
    // Older legacy/runtime payloads cannot erase or roll back an import ledger.
    const latest = await snapshot(7);
    await channels.saveChannel(7, { ...latest.channel, _followedSources: { version: 1, sources: [] } }, { ignoreOnDemand: true });
    assert.equal((await getSource(first)).imported.length, 4);
    const withoutState = clone((await snapshot(7)).channel);
    delete withoutState._followedSources;
    await channels.saveChannel(7, withoutState);
    assert.equal((await getSource(first)).imported.length, 4);
    const pausedAt = await snapshot(7);
    await sources.setPaused(7, first, true, pausedAt);
    const pausedChecks = checks;
    await assert.rejects(sources.check(7, first), { code: 'SOURCE_PAUSED' });
    assert.equal(checks, pausedChecks);
    await sources.setPaused(7, first, false, await snapshot(7));
    mode = 'auth';
    await assert.rejects(sources.check(7, first), { code: 'SOURCE_AUTHORIZATION' });
    assert.equal((await getSource(first)).paused, true);
    assert.deepEqual((await getSource(first)).queue, baseline.queue);
    mode = 'ready';
    await sources.setPaused(7, first, false, await snapshot(7));
    server._sourceAccessId = randomUUID();
    await assert.rejects(sources.check(7, first), { code: 'SOURCE_CONNECTION_CHANGED' });
    assert.equal((await getSource(first)).paused, true);
    await sources.setPaused(7, first, false, await snapshot(7));
    assert.equal((await sources.check(7, first)).added, 0);
    server = { ...server, _id: 'different-connection', name: connection.name };
    await sources.setPaused(7, first, true, await snapshot(7));
    await assert.rejects(sources.setPaused(7, first, false, await snapshot(7)), { code: 'SOURCE_CONNECTION_CHANGED' });
    server = { ...server, _id: connection._id };
    await sources.setPaused(7, first, false, await snapshot(7));
    const beforePause = new Promise(resolve => { entered = resolve; });
    beforeResult = () => new Promise(resolve => { release = resolve; entered(); });
    const stale = sources.check(7, first);
    await beforePause;
    await sources.setPaused(7, first, true, await snapshot(7));
    release();
    await assert.rejects(stale, { code: 'SOURCE_CONFLICT' });
    assert.equal((await getSource(first)).paused, true);
    beforeResult = async () => {};
    await sources.setPaused(7, first, false, await snapshot(7));
    rows = [episode(1, { playlistItemID: '11' }), episode(1, { playlistItemID: '12' }), episode(2, { playlistItemID: '13' })];
    const playlist = await sources.follow(7, { connectionId: server._id, kind: 'playlist', key: '200' }, await snapshot(7));
    assert.equal((await sources.check(7, playlist)).added, 2, 'Initial playlist import must preserve intentional repeats');
    assert.deepEqual((await getSource(playlist)).queue.map(item => item.playlistItemId), ['12', '13']);
    assert.equal((await sources.check(7, playlist)).added, 0);
    // Each source owns its own ledger, rather than a destructive channel-wide set.
    assert.equal((await getSource(first)).queue.some(item => item.ratingKey === '2'), true);
    assert.equal((await getSource(playlist)).queue.some(item => item.ratingKey === '2'), true);
    const renumber = await snapshot(7);
    await channels.saveChannel(9, { ...renumber.channel, number: 9, _originalChannelNumber: 7 }, {
        expected: renumber, allowRenumber: true, atomicRenumber: true,
    });
    assert.equal((await snapshot(9)).id, renumber.id);
    assert.deepEqual((await getSource(first, 9)).imported, baseline.imported);
    assert.equal((await snapshot(7)).channel, null);
    cache.clear();
    channels = new ChannelService(new ChannelDB(folder));
    sources = make();
    assert.equal((await sources.check(9, playlist)).added, 0);
    const recovery = await snapshot(9);
    await channels.deleteChannel(9, { expected: recovery });
    await channels.saveChannel(9, fixture(9));
    assert.equal((await snapshot(9)).channel._followedSources, undefined, 'Number reuse inherited another channel subscription');
    const destination = await snapshot(10);
    const historical = await channels.recovery.version(recovery.id, (await channels.recovery.versions(recovery.id)).versions[0].revision);
    await channels.saveChannel(10, { ...historical, number: 10 }, { expected: { ...destination, recoveryId: recovery.id } });
    assert.deepEqual((await getSource(first, 10)).imported, baseline.imported, 'Deleted-channel restoration lost source identity/ledger');
    // A real journaled source update rolls forward with its ledger and queue together.
    const save = channels.channelDB.saveChannel.bind(channels.channelDB);
    let failures = 2;
    channels.channelDB.saveChannel = async (...args) => { if (failures-- > 0) throw new Error('Injected disk failure'); return save(...args); };
    rows.push(episode(3, { playlistItemID: '14' }));
    await assert.rejects(sources.check(10, playlist), /Injected disk failure/);
    await channels.recovery.ready.catch(() => {});
    cache.clear();
    channels = new ChannelService(new ChannelDB(folder));
    sources = make();
    assert.equal((await getSource(playlist, 10)).queue.at(-1).playlistItemId, '14');
    assert.equal((await sources.check(10, playlist)).added, 0, 'Restart imported the same item twice');
    assert.deepEqual((await snapshot(10)).channel.programs, original.programs);
}

async function connectionTests(folder) {
    const diskdb = require('diskdb').connect(folder, ['plex-servers']);
    diskdb['plex-servers'].save({ ...connection, _sourceAccessId: undefined });
    const id = diskdb['plex-servers'].find({ name: connection.name })[0]._id;
    const dao = new PlexServerDB({}, {}, {}, diskdb);
    dao.fixupEveryProgramHolders = async () => [];
    const first = dao.getSourceConnection(id);
    assert.match(first._sourceAccessId, /^[a-f0-9-]{36}$/);
    assert.equal(dao.getSourceConnection(id)._sourceAccessId, first._sourceAccessId);
    assert.equal(diskdb['plex-servers'].find({ _id: id })[0].uri, connection.uri, 'Lazy access identity replaced connection data');
    await dao.updateServer({ ...first, arGuide: true });
    assert.equal(dao.getSourceConnection(id)._sourceAccessId, first._sourceAccessId);
    await dao.updateServer({ ...first, accessToken: 'different-synthetic-token' });
    assert.notEqual(dao.getSourceConnection(id)._sourceAccessId, first._sourceAccessId);
    diskdb['plex-servers'].remove({ _id: id });
    diskdb['plex-servers'].save({ ...connection, _id: 'replacement-connection' });
    assert.equal(dao.getSourceConnection(id), null, 'Connection name reuse substituted authorization');
}

async function limitAndRaceTests(folder) {
    cache.clear();
    const channels = new ChannelService(new ChannelDB(folder));
    const fixture = number => ({ number, name: 'Synthetic concurrency fixture', startTime: '2024-01-01T00:00:00Z',
        programs: [], fallback: [], onDemand: { isOnDemand: true, paused: true } });
    await channels.saveChannel(1, fixture(1));
    let rows = [{ ratingKey: '1', title: 'Synthetic queue entry', type: 'movie', duration: 60000 }];
    let resolve = async () => clone(connection);
    let scan = async () => ({ machineIdentifier: 'synthetic-machine', items: clone(rows) });
    const options = { channelService: channels, resolveConnection: id => resolve(id),
        provider: { scan: (...args) => scan(...args) } };
    const sources = new FollowedSources(options);
    const snap = () => channels.recovery.snapshot(1);
    const config = key => ({ connectionId: connection._id, kind: 'library', mediaType: 'movie', key });
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await sources.follow(1, config(String(i + 1)), await snap()));
    let releaseFirst, releaseSecond, startedFirst, startedSecond;
    const enteredFirst = new Promise(resolve => { startedFirst = resolve; });
    const enteredSecond = new Promise(resolve => { startedSecond = resolve; });
    scan = async source => {
        await new Promise(resolve => {
            if (source.id === ids[0]) { releaseFirst = resolve; startedFirst(); }
            else { releaseSecond = resolve; startedSecond(); }
        });
        return { machineIdentifier: 'synthetic-machine', items: clone(rows) };
    };
    const first = sources.check(1, ids[0]);
    await enteredFirst;
    const second = sources.check(1, ids[1]);
    await enteredSecond;
    await assert.rejects(sources.check(1, ids[2]), { code: 'SOURCE_BUSY' });
    releaseFirst(); releaseSecond();
    assert.deepEqual((await Promise.all([first, second])).map(value => value.added), [1, 1]);
    assert.equal((await snap()).channel.onDemand.paused, true);
    assert.equal((await snap()).channel.programs.length, 0, 'Paused on-demand source checks consumed or scheduled content');
    let entered, release;
    const waiting = new Promise(resolve => { entered = resolve; });
    scan = async () => {
        await new Promise(resolve => { release = resolve; entered(); });
        return { machineIdentifier: 'synthetic-machine', items: rows };
    };
    const changedAccess = sources.check(1, ids[2]);
    await waiting;
    resolve = async () => ({ ...connection, _sourceAccessId: randomUUID() });
    release();
    await assert.rejects(changedAccess, { code: 'SOURCE_CONNECTION_CHANGED' });
    const rejected = (await snap()).channel._followedSources.sources[2];
    assert.equal(rejected.queue.length, 0, 'Changed authorization admitted in-flight results');
    assert.equal(rejected.paused, true);
    resolve = async () => clone(connection);
    await sources.setPaused(1, ids[2], false, await snap());
    const deleteWaiting = new Promise(resolve => { entered = resolve; });
    const deleted = sources.check(1, ids[2]);
    await deleteWaiting;
    await channels.deleteChannel(1, { expected: await snap() });
    await channels.saveChannel(1, fixture(1));
    release();
    await assert.rejects(deleted, { code: 'SOURCE_CONFLICT' });
    assert.equal((await snap()).channel._followedSources, undefined, 'A stale discovery resurrected subscriptions after number reuse');

    // Exercise production commit/refusal paths with small byte/count budgets.
    const Module = require('node:module');
    const filename = require.resolve('../src/services/followed-sources');
    const bounded = new Module(filename, module);
    bounded.filename = filename;
    bounded.paths = Module._nodeModulePaths(path.dirname(filename));
    const code = await fs.readFile(filename, 'utf8');
    bounded._compile(code.replace('sources: 32, entries: 50000, bytes: 16 * 1024 * 1024, concurrent: 2',
        'sources: 2, entries: 4, bytes: 4096, concurrent: 2'), filename);
    scan = async () => ({ machineIdentifier: 'synthetic-machine', items: clone(rows) });
    const limited = new bounded.exports.FollowedSources(options);
    const boundedId = await limited.follow(1, config('10'), await snap());
    rows = Array.from({ length: 4 }, (_, i) => ({ ratingKey: String(i + 1), type: 'movie', title: 'Synthetic', duration: 60000 }));
    assert.equal((await limited.check(1, boundedId)).added, 4);
    const before = (await snap()).channel;
    const withoutAttempt = channel => {
        channel = clone(channel);
        delete channel._revision;
        for (const source of channel._followedSources.sources) {
            delete source.lastAttempt;
            delete source.lastError;
            delete source.checkSchedule;
        }
        return channel;
    };
    rows = [{ ratingKey: '5', type: 'movie', title: 'Synthetic', duration: 60000 }];
    await assert.rejects(limited.check(1, boundedId), { code: 'SOURCE_STORAGE_LIMIT' });
    let refused = (await snap()).channel;
    assert.equal(refused._followedSources.sources[0].lastError, 'SOURCE_STORAGE_LIMIT');
    assert.equal(refused._followedSources.sources[0].checkSchedule.failures, 1);
    assert.deepEqual(withoutAttempt(refused), withoutAttempt(before), 'Import-limit refusal partially advanced the queue or ledger');
    await limited.follow(1, config('11'), await snap());
    await assert.rejects(limited.follow(1, config('12'), await snap()), { code: 'SOURCE_STORAGE_LIMIT' });
    assert.equal((await snap()).channel._followedSources.sources.length, 2);
    await channels.saveChannel(2, fixture(2));
    const secondId = await limited.follow(2, config('20'), await channels.recovery.snapshot(2));
    const bytesBefore = (await channels.recovery.snapshot(2)).channel;
    rows = Array.from({ length: 4 }, (_, i) => ({ ratingKey: String(i + 1), type: 'movie', title: 'x'.repeat(1024), duration: 60000 }));
    await assert.rejects(limited.check(2, secondId), { code: 'SOURCE_STORAGE_LIMIT' });
    refused = (await channels.recovery.snapshot(2)).channel;
    assert.equal(refused._followedSources.sources[0].checkSchedule.failures, 1);
    assert.deepEqual(withoutAttempt(refused), withoutAttempt(bytesBefore), 'Byte-limit refusal partially saved');
    rows = [{ ratingKey: '1', type: 'movie', title: 'Synthetic', duration: 60000, server: connection,
        icon: `${connection.uri}/image?X-Plex-Token=${connection.accessToken}` }];
    await limited.check(2, secondId);
    assert(!JSON.stringify((await channels.recovery.snapshot(2)).channel._followedSources).includes(connection.accessToken));
    resolve = async () => { throw new Error(connection.accessToken); };
    await assert.rejects(limited.follow(2, config('21'), await channels.recovery.snapshot(2)),
        error => error.code === 'SOURCE_CONNECTION_CHANGED' && !error.message.includes(connection.accessToken));
}

async function scaleTest(folder) {
    cache.clear();
    const channels = new ChannelService(new ChannelDB(folder));
    await channels.saveChannel(1, { number: 1, name: 'Synthetic scale fixture', programs: [], fallback: [] });
    const request = async config => {
        if (new URL(config.url).pathname === '/') return identity();
        const offset = config.params['X-Plex-Container-Start'];
        const count = Math.min(config.params['X-Plex-Container-Size'], LIMITS.entries - offset);
        return page(Array.from({ length: count }, (_, i) => episode(offset + i + 1)), offset, LIMITS.entries);
    };
    const sources = new FollowedSources({ channelService: channels, resolveConnection: async () => connection,
        provider: new PlexSourceDiscovery({ request }) });
    const id = await sources.follow(1, { ...source, connectionId: connection._id }, await channels.recovery.snapshot(1));
    const start = performance.now();
    assert.equal((await sources.check(1, id)).added, LIMITS.entries);
    const state = (await channels.recovery.snapshot(1)).channel._followedSources;
    const bytes = Buffer.byteLength(JSON.stringify(state));
    assert(bytes < LIMITS.bytes);
    assert.equal(state.sources[0].imported.length, LIMITS.entries);
    assert.equal(state.sources[0].queue.length, LIMITS.entries);
    console.log(`Synthetic ${LIMITS.entries}-entry source: ${bytes} persisted bytes; ${Math.round(performance.now() - start)} ms including durable commit`);
}

async function run() {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-followed-sources-'));
    try {
        await providerTests();
        await fs.mkdir(path.join(folder, 'channels'));
        await persistenceTests(path.join(folder, 'channels'));
        await connectionTests(folder);
        await fs.mkdir(path.join(folder, 'limits'));
        await limitAndRaceTests(path.join(folder, 'limits'));
        await fs.mkdir(path.join(folder, 'scale'));
        await scaleTest(path.join(folder, 'scale'));
        console.log('Followed-source provider, pagination, queues, opt-in, authorization, conflicts, playback preservation and restart checks passed');
    } finally { cache.clear(); await fs.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
