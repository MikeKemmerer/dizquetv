const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const express = require('express');
const diskdb = require('diskdb');
const ChannelDB = require('../src/dao/channel-db');
const ChannelService = require('../src/services/channel-service');
const OnDemandService = require('../src/services/on-demand-service');
const ProgrammingService = require('../src/services/programming-service');
const PlexServerDB = require('../src/dao/plex-server-db');
const { SourceRuntime } = require('../src/services/source-runtime');
const { HardBreakSchedule } = require('../src/services/hard-break-schedule');
const { router } = require('../src/api');
const cache = require('../src/channel-cache');

const MINUTE = 60000, NOW = Date.parse('2026-01-01T23:50:00Z');
const clone = value => JSON.parse(JSON.stringify(value));
const expected = value => ({ id: value.id, revision: value.revision, instance: value.instance });
const turn = () => new Promise(resolve => setImmediate(resolve));
async function entered(promise) {
    let timer;
    try {
        await Promise.race([promise, new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(new Error('Synthetic provider operation did not start')), 10000);
        })]);
    } finally { clearTimeout(timer); }
}
function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}
function timers() {
    const tasks = new Map();
    return { tasks, setTimeout(action, delay) { const key = {}; tasks.set(key, { action, delay }); return key; },
        clearTimeout(key) { tasks.delete(key); } };
}
const recipe = id => ({ version: 1, seed: 'runtime-seed', timeZone: 'UTC', mode: 'continuous',
    mix: 'round-robin', sources: [{ id, order: 'episode', exhausted: 'repeat', weight: 1 }] });
const media = id => ({ ratingKey: String(id), title: `Synthetic episode ${id}`, type: 'episode',
    key: `/library/metadata/${id}`, duration: 30 * MINUTE, parentIndex: 1, index: id, grandparentTitle: 'Synthetic runtime show' });

async function lifecycle(folder) {
    const ready = deferred(), clock = timers();
    const channels = { channelDB: { folder }, recovery: { ready: ready.promise, tail: Promise.resolve(), now: () => NOW } };
    const make = (channelService = channels) => new SourceRuntime({
        channelService, onDemandService: {}, resolveConnection: () => null, timers: clock,
    });
    const early = make(), starting = early.start();
    assert.equal(clock.tasks.size, 0, 'Worker ran before recovery initialization');
    let stopped = false;
    const stopping = early.stop().then(() => { stopped = true; });
    await turn();
    assert.equal(stopped, false);
    ready.resolve();
    assert.equal(await starting, false);
    await stopping;
    assert.equal(clock.tasks.size, 0, 'Late initialization started a stopped worker');
    await assert.rejects(early.start(), { code: 'SOURCE_RUNTIME_STOPPING' });

    const runtime = make();
    const first = runtime.start();
    assert.equal(runtime.start(), first, 'Concurrent startup did not share ownership');
    await first;
    assert.equal(clock.tasks.size, 1);
    const duplicate = make();
    await assert.rejects(duplicate.start(), { code: 'BACKGROUND_OWNED' });
    await duplicate.stop();
    assert.equal(clock.tasks.size, 1, 'Failed owner stopped the original worker');
    const gate = deferred(), entered = deferred();
    const operation = runtime.run(async () => {
        entered.resolve();
        await gate.promise;
        return runtime.run(async () => 'completed admitted work');
    });
    await entered.promise;
    let drained = false;
    const drain = runtime.stop().then(() => { drained = true; });
    await turn();
    assert.equal(drained, false);
    await assert.rejects(runtime.followedSources.check(7, randomUUID()), { code: 'SOURCE_RUNTIME_STOPPING' });
    gate.resolve();
    assert.equal(await operation, 'completed admitted work');
    await drain;
    assert.equal(clock.tasks.size, 0);
    assert.equal(runtime.pending.size, 0);
    const replacement = make();
    await replacement.start();
    await replacement.stop();
    const failure = new Error('Synthetic recovery initialization failure');
    const failed = make({ ...channels, recovery: { ...channels.recovery, ready: Promise.reject(failure) } });
    await assert.rejects(failed.start(), error => error === failure);
    await failed.stop();
    assert.equal(clock.tasks.size, 0);
    const closingFailure = make(), release = deferred(), inFlight = deferred();
    await closingFailure.start();
    const write = closingFailure.run(async () => { inFlight.resolve(); await release.promise; });
    await inFlight.promise;
    const storageError = new Error('Synthetic directory close failure');
    closingFailure.worker.directory = { close: async () => { throw storageError; } };
    let failedDrain = false;
    const closed = assert.rejects(closingFailure.stop(), error => error === storageError)
        .then(() => { failedDrain = true; });
    await turn();
    assert.equal(failedDrain, false, 'A directory-close failure skipped admitted operations');
    release.resolve();
    await write;
    await closed;
    assert.equal(clock.tasks.size, 0);
}

async function integration(folder) {
    let clock = NOW, runtime, listener, providerServer, gate;
    const waiting = new Set(), providerErrors = [], requests = [];
    let items = [1, 2, 3].map(media);
    const schedule = timers();
    const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
    const close = async server => {
        if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    };
    try {
        providerServer = await listen(http.createServer(async (req, res) => {
            try {
                assert.equal(req.headers['x-plex-token'], 'synthetic-runtime-token');
                const url = new URL(req.url, 'http://127.0.0.1');
                assert(!url.search.includes('synthetic-runtime-token'));
                requests.push(url.pathname);
                let container;
                if (url.pathname === '/') container = { machineIdentifier: 'synthetic-runtime-machine' };
                else if (url.pathname === '/library/metadata/1/allLeaves') {
                    if (gate && gate.kind === 'scan') { gate.entered.resolve(); await gate.release.promise; }
                    container = { offset: 0, size: items.length, totalSize: items.length, Metadata: items };
                } else {
                    assert.match(url.pathname, /^\/library\/metadata\/\d+$/);
                    if (gate && gate.kind === 'metadata') { gate.entered.resolve(); await gate.release.promise; }
                    const id = Number(url.pathname.split('/').at(-1));
                    container = { Metadata: [{ ...media(id),
                        Media: [{ Part: [{ key: `/library/parts/${id}/file.mp4` }] }] }] };
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ MediaContainer: container }));
            } catch (error) {
                providerErrors.push(error);
                res.writeHead(500).end();
            }
        }));
        const db = diskdb.connect(folder, ['plex-servers']);
        db['ffmpeg-settings'] = { find: () => [{}] };
        const connection = db['plex-servers'].save({ name: 'Synthetic saved profile',
            uri: `http://127.0.0.1:${providerServer.address().port}`, accessToken: 'synthetic-runtime-token' });
        const channelsFolder = path.join(folder, 'channels');
        await fs.mkdir(channelsFolder);
        let channels = new ChannelService(new ChannelDB(channelsFolder), { now: () => clock });
        let plex;
        const construct = () => {
            const demand = new OnDemandService(channels);
            plex = new PlexServerDB(channels, {}, {}, db);
            runtime = new SourceRuntime({ channelService: channels, onDemandService: demand,
                resolveConnection: id => plex.getSourceConnection(id), timers: schedule });
            return new ProgrammingService(demand, runtime.generations);
        };
        let programming = construct();
        const snapshot = number => channels.recovery.snapshot(number);
        const services = () => ({ followedSources: runtime.followedSources, generations: runtime.generations, plexServerDB: plex });
        const startHTTP = async () => {
            const app = express();
            app.use(express.json());
            app.use(router(db, channels, {}, {}, {}, {}, {}, {}, {}, services()));
            listener = await listen(http.createServer(app));
        };
        const request = (url, method = 'GET', body) => {
            const work = (async () => {
                const result = await fetch(`http://127.0.0.1:${listener.address().port}${url}`, {
                    method, headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000),
                    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
                });
                return { status: result.status, value: await result.json() };
            })();
            waiting.add(work);
            work.finally(() => waiting.delete(work)).catch(() => {});
            return work;
        };
        for (const number of [7, 8, 9]) {
            await channels.saveChannel(number, { number, name: `Synthetic runtime channel ${number}`,
                startTime: '2026-01-01T23:40:00Z', programs: [9001, 9002].map(media),
                fallback: [], onDemand: { isOnDemand: false } });
        }
        const paused = { ...(await snapshot(8)).channel, onDemand: {
            isOnDemand: true, paused: true, playedOffset: 12345, firstProgramModulo: 0, modulo: 1,
        } };
        await channels.saveChannel(8, paused, { ignoreOnDemand: true });
        const manual = (await snapshot(9)).channel;
        await runtime.start();
        await startHTTP();
        assert.equal((await request('/api/channel-sources/7')).status, 200);
        await runtime.worker.runOnce();
        assert.equal(requests.length, 0, 'Startup contacted Plex for manual channels');
        assert.deepEqual(await programming.prepareChannel(clock, manual), manual);
        const ids = new Map([[7, randomUUID()], [8, randomUUID()]]);
        const follow = async number => {
            const saved = await snapshot(number), id = ids.get(number);
            const result = await request('/api/channel-editor', 'PUT', {
                channel: saved.channel, expected: expected(saved), sourceEdits: {
                    add: [{ id, source: { connectionId: connection._id, kind: 'show', key: '1' } }],
                    pause: [], recipe: recipe(id), horizonDays: 1,
                },
            });
            assert.equal(result.status, 200);
        };
        const old = (await snapshot(7)).channel;
        await follow(7);
        assert.equal(requests.length, 0, 'Explicit Save synchronously scanned Plex');
        for (let pass = 0; pass < 4; pass++) await runtime.worker.runOnce();
        let saved = await snapshot(7);
        assert.equal(saved.channel._followedSources.sources[0].queue.length, 3);
        assert(saved.channel._sourceAutomation.pending.programs.length > 0);
        assert.deepEqual(saved.channel.programs, old.programs, 'Preparation replaced protected programming');
        assert.equal(saved.channel._sourceAutomation.active, null);
        clock = saved.channel._sourceAutomation.pending.start;
        for (let pass = 0; pass < 2; pass++) await runtime.worker.runOnce();
        saved = await snapshot(7);
        assert.equal(saved.channel.programs[0].ratingKey, '1');
        assert.equal(saved.channel._sourceAutomation.active.accounting, 'clock');
        clock += 30 * MINUTE;
        await runtime.worker.runOnce();
        saved = await snapshot(7);
        assert.equal(saved.channel._sourceAutomation.airedState.sources[ids.get(7)].seen.length, 1,
            'Shared worker did not account for airing without viewers');
        assert.equal(programming.getCurrentProgramAndTimeElapsed(clock,
            await programming.prepareChannel(clock, saved.channel)).program.ratingKey, '2');
        await follow(8);
        for (let pass = 0; pass < 4; pass++) await runtime.worker.runOnce();
        assert.deepEqual((await snapshot(8)).channel.onDemand, paused.onDemand);
        assert.deepEqual((await snapshot(8)).channel.programs, paused.programs);
        assert((await snapshot(8)).channel._sourceAutomation.pending.waitingForResume);
        assert.deepEqual((await snapshot(9)).channel, manual);
        assert(!(JSON.stringify((await request('/api/channel-sources/7')).value).includes('synthetic-runtime-token')));

        items = [...items, media(4)];
        gate = { kind: 'scan', entered: deferred(), release: deferred() };
        const checking = request(`/api/channel-sources/7/${ids.get(7)}/check`, 'POST', { expected: expected(await snapshot(7)) });
        await entered(gate.entered.promise);
        let drained = false;
        const stopping = runtime.stop().then(() => { drained = true; });
        await turn();
        assert.equal(drained, false, 'Shutdown ignored an interactive HTTP source scan');
        assert.equal((await request(`/api/channel-sources/7/${ids.get(7)}/check`, 'POST', {
            expected: expected(await snapshot(7)),
        })).status, 503);
        const beforeRejected = await snapshot(7);
        assert.equal((await request('/api/channel-editor', 'PUT', {
            channel: beforeRejected.channel, expected: expected(beforeRejected),
            sourceEdits: { add: [], pause: [{ id: ids.get(7), paused: true }] },
        })).status, 503);
        assert.deepEqual(await snapshot(7), beforeRejected, 'Shutdown rejection partially saved source choices');
        gate.release.resolve();
        assert.equal((await checking).status, 200);
        await stopping;
        assert.equal(schedule.tasks.size, 0);
        assert.equal(runtime.pending.size, 0);
        assert.equal((await snapshot(7)).channel._followedSources.sources[0].queue.length, 4);
        const persisted = (await snapshot(7)).channel;
        await close(listener);
        listener = null;
        channels = new ChannelService(new ChannelDB(channelsFolder), { now: () => clock });
        programming = construct();
        await runtime.start();
        await startHTTP();
        assert.deepEqual((await snapshot(7)).channel, persisted, 'Startup rewound saved queues or consumption');
        await runtime.worker.runOnce();
        assert.deepEqual((await snapshot(8)).channel.onDemand, paused.onDemand);
        const beforePreparing = await snapshot(7);
        await runtime.generations.configure(7, { ...recipe(ids.get(7)), seed: 'Restarted runtime recipe' }, {
            expected: expected(beforePreparing), horizonDays: 1,
        });
        gate = { kind: 'metadata', entered: deferred(), release: deferred() };
        const preparing = programming.prepareChannel(clock, (await snapshot(7)).channel);
        await entered(gate.entered.promise);
        let preparationDrained = false;
        const drainingPreparation = runtime.stop().then(() => { preparationDrained = true; });
        await turn();
        assert.equal(preparationDrained, false, 'Shutdown ignored playback-triggered hydration');
        await assert.rejects(programming.prepareChannel(clock, (await snapshot(7)).channel), {
            code: 'SOURCE_RUNTIME_STOPPING',
        });
        gate.release.resolve();
        assert.deepEqual((await preparing).programs, beforePreparing.channel.programs);
        await drainingPreparation;
        assert((await snapshot(7)).channel._sourceAutomation.pending.programs.length > 0,
            'Admitted preparation could not finish during shutdown');
        assert.equal(schedule.tasks.size, 0);
        await close(listener);
        listener = null;
        programming = construct();
        await runtime.start();
        await startHTTP();
        const beforeLoss = await snapshot(7), requestsBeforeLoss = requests.length;
        db['plex-servers'].remove({ _id: connection._id });
        db['plex-servers'].save({ name: connection.name, uri: connection.uri, accessToken: connection.accessToken });
        assert.equal((await request(`/api/channel-sources/7/${ids.get(7)}/check`, 'POST', {
            expected: expected(beforeLoss),
        })).status, 403);
        saved = await snapshot(7);
        assert.equal(saved.channel._followedSources.sources[0].paused, true);
        assert.deepEqual(saved.channel._followedSources.sources[0].queue, beforeLoss.channel._followedSources.sources[0].queue);
        assert.equal(requests.length, requestsBeforeLoss, 'A same-name connection replaced the selected saved profile');
        assert.deepEqual((await snapshot(9)).channel, manual);
        assert.deepEqual(providerErrors, []);
    } finally {
        if (gate) gate.release.resolve();
        await Promise.allSettled([...waiting]);
        if (runtime) await runtime.stop();
        await close(listener);
        await close(providerServer);
        cache.clear();
    }
}

async function breakRuntime(folder) {
    const channelFolder = path.join(folder, 'hard-break-channels');
    await fs.mkdir(channelFolder);
    const db = new ChannelDB(channelFolder);
    let at = NOW - 2 * MINUTE;
    const channels = new ChannelService(db, { now: () => at });
    const breaks = new HardBreakSchedule(channels);
    const clock = timers();
    const make = () => new SourceRuntime({
        channelService: channels, onDemandService: {}, resolveConnection: () => null,
        hardBreakSchedule: breaks, timers: clock,
    });
    const snapshot = number => channels.recovery.snapshot(number);
    const state = async number => (await snapshot(number)).channel._hardBreaks;
    const fixture = { name: 'Runtime fixture', startTime: new Date(at).toISOString(),
        programs: [{ title: 'Scheduled item', duration: 60 * MINUTE }], fallback: [] };
    const rules = { timeZone: 'UTC', wallClock: [
        { minute: 23 * 60 + 49, duration: 2 * MINUTE }, { minute: 23 * 60 + 56, duration: 2 * MINUTE },
    ] };
    for (const number of [5, 6, 7]) {
        await channels.saveChannel(number, { ...fixture, number, onDemand: { isOnDemand: number === 6 } });
        if (number !== 7) await breaks.configure(number, await snapshot(number), rules,
            { at, index: 0, offset: 0, running: true, ffmpegEnabled: true });
    }
    const initial = await snapshot(5), initialOnDemand = await state(6), manual = await snapshot(7);
    at = NOW;
    const gate = deferred(), writeEntered = deferred();
    const save = db.saveChannel.bind(db);
    let writes = 0;
    db.saveChannel = async (...args) => {
        if (++writes === 1) {
            writeEntered.resolve();
            await gate.promise;
        }
        return save(...args);
    };
    const runtime = make();
    try {
        const startup = runtime.start();
        await entered(writeEntered.promise);
        assert.equal(runtime.started, false, 'Readers became ready before hard-break recovery committed');
        assert.equal(clock.tasks.size, 0, 'Worker ran during hard-break startup recovery');
        const duplicate = make();
        await assert.rejects(duplicate.start(), { code: 'BACKGROUND_OWNED' });
        gate.resolve();
        await Promise.all([startup, duplicate.stop()]);
        assert.equal(runtime.started, true);
        assert.equal(clock.tasks.size, 1);
        assert.deepEqual((await state(5)).clock, { at: NOW, running: true,
            cursor: { index: 0, offset: 2 * MINUTE, content: 0, breakRemaining: 0 } });
        assert.deepEqual((await state(6)).clock, { ...initialOnDemand.clock, running: false });
        assert.equal((await snapshot(5)).revision, initial.revision);
        assert.equal(writes, 2);

        at += 4 * MINUTE;
        await runtime.worker.runOnce();
        assert.equal(writes, 2, 'Clock wrote more frequently than its checkpoint cadence');
        at += 3 * MINUTE;
        await runtime.worker.runOnce();
        assert.deepEqual((await state(5)).clock, { at, running: true,
            cursor: { index: 0, offset: 8 * MINUTE, content: 0, breakRemaining: MINUTE } });
        assert.equal(writes, 3, 'Online wall-clock break did not advance without a viewer');
        await runtime.worker.runOnce();
        assert.equal(writes, 3, 'A duplicate tick wrote an unchanged checkpoint');
        assert.deepEqual((await state(6)).clock, { ...initialOnDemand.clock, running: false });
        assert.deepEqual(await snapshot(7), manual);
    } finally {
        gate.resolve();
        await runtime.stop();
        db.saveChannel = save;
        cache.clear();
    }
    assert.equal(clock.tasks.size, 0);
    const saved = await state(5);
    at += MINUTE;
    db.saveChannel = async () => { throw new Error('Synthetic hard-break recovery failure'); };
    const failed = make();
    try {
        await assert.rejects(failed.start(), /Synthetic hard-break recovery failure/);
        assert.equal(failed.started, false);
        assert.equal(clock.tasks.size, 0);
        assert.deepEqual(await state(5), saved);
    } finally {
        await failed.stop();
        db.saveChannel = save;
    }
}

(async () => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-source-runtime-'));
    try {
        await lifecycle(folder);
        await integration(folder);
        await breakRuntime(folder);
        console.log('Shared runtime startup, real HTTP discovery, hard-break checkpointing, playback and shutdown checks passed.');
    } finally {
        await fs.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
