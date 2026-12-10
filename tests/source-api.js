const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const express = require('express');
const { router } = require('../src/api');
const ChannelDB = require('../src/dao/channel-db');
const ChannelService = require('../src/services/channel-service');
const OnDemandService = require('../src/services/on-demand-service');
const { FollowedSources } = require('../src/services/followed-sources');
const { SourceGenerations } = require('../src/services/source-generations');
const { SourceBackgroundWorker } = require('../src/services/source-background-worker');
const cache = require('../src/channel-cache');

const NOW = Date.parse('2026-01-01T23:50:00Z'), MINUTE = 60000, DAY = 86400000;
const clone = value => JSON.parse(JSON.stringify(value));
const expected = value => ({ id: value.id, revision: value.revision, instance: value.instance });
const media = id => ({ ratingKey: String(id), title: `Synthetic item ${id}`, type: 'episode',
    season: 1, episode: id, duration: 30 * MINUTE, key: `/library/metadata/${id}` });
const deferred = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { resolve, promise };
};
const recipe = id => ({ version: 1, seed: 'api-seed', timeZone: 'UTC', mode: 'continuous', mix: 'round-robin',
    sources: [{ id, order: 'episode', exhausted: 'repeat', weight: 1 }] });

async function fixture(test, { parentParser = true } = {}) {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-source-api-'));
    const f = { folder, clock: NOW, scans: 0, resolves: 0, gates: [], pending: new Set(),
        connection: { _id: 'synthetic-connection', _sourceAccessId: randomUUID(), name: 'Synthetic server',
            uri: 'http://synthetic.invalid', accessToken: 'SYNTHETIC_TOKEN_NOT_FOR_RESPONSES' } };
    let server, worker;
    try {
        f.channels = new ChannelService(new ChannelDB(folder), { now: () => f.clock });
        f.demand = new OnDemandService(f.channels);
        const provider = {
            scan: async source => {
                f.scans++;
                if (f.scanHook) await f.scanHook(source);
                return { machineIdentifier: 'synthetic-machine', items: f.items || Array.from({ length: 80 }, (_, i) => media(i + 1)) };
            },
            resolve: async (item, source, connection) => {
                f.resolves++;
                return { ...media(Number(item.ratingKey)), serverKey: connection.name,
                    _plexConnectionId: source.connectionId, plexFile: `/library/parts/${item.ratingKey}/file.mp4` };
            },
        };
        const resolveConnection = async id => id === f.connection._id ? clone(f.connection) : null;
        f.sources = new FollowedSources({ channelService: f.channels, resolveConnection, provider, now: () => f.clock });
        f.generations = new SourceGenerations({ channelService: f.channels, onDemandService: f.demand, resolveConnection, provider });
        worker = new SourceBackgroundWorker({ channelService: f.channels, followedSources: f.sources, generations: f.generations });
        f.worker = worker;
        const db = { 'ffmpeg-settings': { find: () => [{}] } }, app = express();
        if (parentParser) app.use(express.json({ limit: '2mb' }));
        app.use('/disabled', router(db, f.channels, {}, {}, {}, {}, {}, {}, {}));
        app.use(router(db, f.channels, {}, {}, {}, {}, {}, {}, {}, { followedSources: f.sources, generations: f.generations }));
        server = await new Promise(resolve => {
            const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
        });
        const origin = `http://127.0.0.1:${server.address().port}`;
        f.request = (url, method = 'GET', body, options = {}) => {
            const work = (async () => {
                const response = await fetch(origin + url, { method,
                    headers: { 'Content-Type': 'application/json', ...options.headers },
                    ...(body !== undefined ? { body: options.raw ? body : JSON.stringify(body) } : {}) });
                const text = await response.text();
                return { status: response.status, headers: response.headers,
                    value: (response.headers.get('content-type') || '').includes('application/json') ? JSON.parse(text) : text };
            })();
            f.pending.add(work);
            work.finally(() => f.pending.delete(work)).catch(() => {});
            return work;
        };
        f.status = async number => {
            const response = await f.request(`/api/channel-sources/${number}`);
            assert.equal(response.status, 200);
            assert.equal(response.headers.get('cache-control'), 'no-store');
            return response.value;
        };
        f.snapshot = number => f.channels.recovery.snapshot(number);
        f.channel = async (number, { paused = false, seeded = false } = {}) => {
            await f.channels.saveChannel(number, { number, name: 'Synthetic API fixture',
                startTime: new Date(NOW - 10 * MINUTE).toISOString(),
                programs: [{ ...media(seeded ? 1 : 90001), serverKey: f.connection.name }, media(90002)], fallback: [],
                offlinePicture: `${f.connection.uri}/image?X-Plex-Token=${f.connection.accessToken}`,
                onDemand: { isOnDemand: false } });
            if (paused) {
                const snapshot = await f.snapshot(number);
                await f.channels.saveChannel(number, { ...snapshot.channel, onDemand: {
                    isOnDemand: true, paused: true, playedOffset: 12345, firstProgramModulo: 0, modulo: 1,
                } }, { ignoreOnDemand: true });
            }
        };
        f.follow = async (number, key = '1') => {
            const response = await f.request(`/api/channel-sources/${number}`, 'POST', {
                expected: expected(await f.status(number)), source: { connectionId: f.connection._id, kind: 'show', key },
            });
            assert.equal(response.status, 201);
            return response.value.sourceId;
        };
        await test(f);
    } finally {
        f.gates.forEach(gate => gate.resolve());
        await Promise.allSettled([...f.pending]);
        if (worker) await worker.stop();
        if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
        cache.clear();
        await fs.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
    }
}

async function run() {
    await fixture(async f => {
        await f.channel(1, { seeded: true });
        const original = (await f.snapshot(1)).channel;
        const initial = await f.status(1);
        assert.deepEqual(initial.sources, []);
        assert.equal(initial.automation.configured, false);
        assert.equal(f.scans + f.resolves, 0, 'Reading status contacted Plex');
        const disabled = await f.request('/disabled/api/channel-sources/1', 'POST', {
            expected: expected(initial), source: { connectionId: f.connection._id, kind: 'show', key: '1' },
        });
        assert.equal(disabled.status, 503);
        assert.equal(disabled.value.error, 'SOURCE_API_DISABLED');
        assert.deepEqual((await f.snapshot(1)).channel, original);
        cache.recordPlayback({ update() {} }, 1, f.clock, { duration: 30 * MINUTE, start: 0,
            streamDuration: 30 * MINUTE, redirectChannels: [] });
        const deadline = cache.getPlaybackDeadline(1);
        const id = await f.follow(1);
        let current = await f.status(1);
        assert.equal(current.sources[0].initialized, false);
        assert.equal(f.scans, 0, 'Follow performed an unbounded synchronous discovery');
        assert.equal((await f.request('/api/channel-sources/1/recipe', 'PUT', {
            expected: expected(current), recipe: recipe(id), horizonDays: 1,
        })).status, 200);
        current = await f.status(1);
        const recipeRevision = current.automation.recipe.revision;
        assert.equal(current.automation.enabled, true, 'An extra opt-in was required');
        assert.equal(current.automation.waitingForSources, true, 'Initial discovery prevented saving the recipe');
        assert.deepEqual((await f.snapshot(1)).channel.programs, original.programs);
        assert.deepEqual((await f.snapshot(1)).channel.onDemand, original.onDemand);
        assert.equal(cache.getPlaybackDeadline(1), deadline);
        for (let attempt = 0; attempt < 3; attempt++) {
            await f.worker.runOnce();
            current = await f.status(1);
            if (current.automation.pending && current.automation.pending.ready) break;
            f.clock += MINUTE;
        }
        assert.equal(f.scans, 1);
        assert.equal(current.automation.waitingForSources, false);
        assert.equal(current.automation.pending.ready, true, 'A saved Follow/recipe required another confirmation to prepare');
        assert.equal(current.automation.recipe.revision, recipeRevision);
        assert.deepEqual(current.sources[0].counts, { imported: 80, queued: 79, unaired: 79, seeded: 1, catalog: 80 });
        assert.equal(current.sources[0].refreshMinutes, 1440);
        assert(current.sources[0].lastAttempt && current.sources[0].lastSuccess);
        assert.equal(current.sources[0].nextCheckAt, NOW + DAY);
        assert.equal(current.sources[0].lastError, null);
        const text = JSON.stringify(current);
        for (const hidden of [f.connection.accessToken, f.connection.uri, f.connection._sourceAccessId,
            'synthetic-machine', 'plexFile', '"programs"', '"candidate"', '"airedState"', '"queue":']) {
            assert(!text.includes(hidden), `Status exposed ${hidden}`);
        }
        const unchanged = (await f.snapshot(1)).channel;
        f.clock = current.automation.pending.start;
        await f.status(1);
        assert.deepEqual((await f.snapshot(1)).channel, unchanged, 'GET status activated/consumed programming');
        await f.worker.runOnce();
        current = await f.status(1);
        assert(current.automation.active);
        assert.equal((await f.snapshot(1)).channel.programs[0].ratingKey, '2');
        f.clock = (await f.snapshot(1)).channel._sourceAutomation.active.entries[0].end;
        await f.worker.runOnce();
        current = await f.status(1);
        assert.equal(current.sources[0].counts.queued, 79);
        assert.equal(current.sources[0].counts.unaired, 78, 'Status counted already-aired queue entries as unaired');
        assert.equal(current.automation.active.clockIndex, 1);
        assert.equal((await f.request('/api/channel-sources/1/recipe', 'PUT', {
            expected: expected(current), enabled: false,
        })).status, 200);
        current = await f.status(1);
        assert.equal(current.automation.enabled, false);
        assert.equal(current.automation.horizonDays, 1, 'Pause silently reset the saved horizon');
    });

    await fixture(async f => {
        await f.channel(1);
        const initial = await f.status(1);
        const id = await f.follow(1);
        assert.equal((await f.request(`/api/channel-sources/1/${id}/check`, 'POST', { expected: expected(initial) })).status, 409);
        assert.equal(f.scans, 0, 'A stale Check now contacted the provider');
        let current = await f.status(1);
        const result = await f.request(`/api/channel-sources/1/${id}/check`, 'POST', { expected: expected(current) });
        assert.equal(result.status, 200);
        assert.equal(result.value.added, 80);
        current = await f.status(1);
        const queued = clone((await f.snapshot(1)).channel._followedSources.sources[0].queue);
        f.scanHook = async () => { throw Object.assign(new Error(f.connection.accessToken), { code: 'SOURCE_UNAVAILABLE' }); };
        let failure = await f.request(`/api/channel-sources/1/${id}/check`, 'POST', { expected: expected(current) });
        assert.equal(failure.status, 503);
        assert.deepEqual(failure.value, { error: 'SOURCE_UNAVAILABLE' });
        current = await f.status(1);
        assert.equal(current.sources[0].lastSuccess, NOW);
        assert.equal(current.sources[0].nextCheckAt, NOW + MINUTE);
        assert.deepEqual((await f.snapshot(1)).channel._followedSources.sources[0].queue, queued);
        f.scanHook = null;
        assert.equal((await f.request(`/api/channel-sources/1/${id}/check`, 'POST', { expected: expected(current) })).status, 200,
            'Manual Check now was gated by background backoff');
        current = await f.status(1);
        assert.equal((await f.request(`/api/channel-sources/1/${id}/pause`, 'PUT', {
            expected: expected(current), paused: true,
        })).status, 200);
        current = await f.status(1);
        const count = f.scans;
        assert.equal((await f.request(`/api/channel-sources/1/${id}/check`, 'POST', { expected: expected(current) })).status, 409);
        assert.equal(f.scans, count);
        assert.equal((await f.request(`/api/channel-sources/1/${id}/pause`, 'PUT', {
            expected: expected(initial), paused: false,
        })).status, 409);
        assert.equal((await f.request(`/api/channel-sources/1/${id}/pause`, 'PUT', {
            expected: expected(current), paused: false,
        })).status, 200);
        current = await f.status(1);
        f.scanHook = async () => { throw Object.assign(new Error(f.connection.accessToken), { code: 'SOURCE_AUTHORIZATION' }); };
        failure = await f.request(`/api/channel-sources/1/${id}/check`, 'POST', { expected: expected(current) });
        assert.equal(failure.status, 403);
        assert.equal((await f.status(1)).sources[0].paused, true);
        assert(!JSON.stringify(failure).includes(f.connection.accessToken));
        assert.equal((await f.request(`/api/channel-sources/1/${id}`, 'DELETE', { expected: expected(await f.status(1)) })).status, 404);
        assert.deepEqual((await f.snapshot(1)).channel._followedSources.sources[0].queue, queued);
    });

    await fixture(async f => {
        await f.channel(1);
        await f.channel(2);
        const first = await f.follow(1), second = await f.follow(2);
        const entered = deferred(), gate = deferred();
        f.gates.push(gate);
        f.scanHook = async () => { entered.resolve(); await gate.promise; };
        const before = await f.status(1);
        const checking = f.request(`/api/channel-sources/1/${first}/check`, 'POST', { expected: expected(before) });
        await entered.promise;
        assert.equal((await f.status(1)).sources[0].checking, true);
        const duplicate = f.request(`/api/channel-sources/1/${first}/check`, 'POST', { expected: expected(before) });
        const moved = await f.snapshot(1);
        await f.channels.saveChannel(9, { ...moved.channel, number: 9, _originalChannelNumber: 1 },
            { allowRenumber: true, atomicRenumber: true, expected: moved });
        gate.resolve();
        assert.equal((await checking).status, 404);
        assert([404, 409].includes((await duplicate).status));
        assert.equal((await f.status(9)).id, before.id);
        assert.equal((await f.status(9)).sources[0].counts.queued, 0);
        f.scanHook = null;
        const recovered = await f.request(`/api/channel-sources/9/${first}/check`, 'POST', {
            expected: expected(await f.status(9)),
        });
        assert.equal(recovered.status, 200);
        const old = await f.status(2);
        await f.channels.deleteChannel(2, { expected: await f.snapshot(2) });
        await f.channel(2);
        assert.equal((await f.request(`/api/channel-sources/2/${second}/check`, 'POST', { expected: expected(old) })).status, 409);
        assert.deepEqual((await f.status(2)).sources, []);
        await assert.rejects(f.sources.check(9, first, expected(before)), { code: 'SOURCE_CONFLICT' });
    });

    await fixture(async f => {
        await f.channel(1);
        const id = await f.follow(1);
        const entered = deferred(), gate = deferred();
        f.gates.push(gate);
        f.scanHook = async () => { entered.resolve(); await gate.promise; };
        const checking = f.request(`/api/channel-sources/1/${id}/check`, 'POST', {
            expected: expected(await f.status(1)),
        });
        await entered.promise;
        const snapshot = await f.snapshot(1);
        const programs = [{ ...media(70001), title: 'Concurrent manual selection' }];
        await f.channels.saveChannel(1, { ...snapshot.channel, name: 'Concurrent manual edit', programs });
        gate.resolve();
        assert.equal((await checking).status, 200);
        const after = await f.snapshot(1);
        assert.equal(after.channel.name, 'Concurrent manual edit');
        assert.deepEqual(after.channel.programs, programs, 'Discovery overwrote programming saved during the request');
        assert.equal((await f.status(1)).sources[0].counts.queued, 80);
    });

    await fixture(async f => {
        const ids = [], bases = [];
        for (const number of [1, 2, 3]) {
            await f.channel(number);
            ids.push(await f.follow(number));
            bases.push(expected(await f.status(number)));
        }
        const firstEntered = deferred(), secondEntered = deferred(), gate = deferred();
        f.gates.push(gate);
        f.scanHook = async () => {
            (f.scans === 1 ? firstEntered : secondEntered).resolve();
            await gate.promise;
        };
        const first = f.request(`/api/channel-sources/1/${ids[0]}/check`, 'POST', { expected: bases[0] });
        await firstEntered.promise;
        const second = f.request(`/api/channel-sources/2/${ids[1]}/check`, 'POST', { expected: bases[1] });
        await secondEntered.promise;
        const busy = await f.request(`/api/channel-sources/3/${ids[2]}/check`, 'POST', { expected: bases[2] });
        assert.equal(busy.status, 429);
        assert.equal(busy.value.error, 'SOURCE_BUSY');
        assert.equal(busy.headers.get('retry-after'), '5');
        assert.equal(f.scans, 2);
        assert.equal((await f.status(3)).sources[0].lastAttempt, null);
        gate.resolve();
        assert.equal((await first).status, 200);
        assert.equal((await second).status, 200);
        assert.equal((await f.status(1)).sources[0].checking, false);
    });

    await fixture(async f => {
        await f.channel(1);
        const id = await f.follow(1);
        const before = await f.status(1), originalCheck = f.sources.check.bind(f.sources);
        f.sources.check = async (...args) => {
            const snapshot = await f.snapshot(1);
            await f.channels.saveChannel(1, { ...snapshot.channel, name: 'Concurrent API gap edit' });
            return originalCheck(...args);
        };
        assert.equal((await f.request(`/api/channel-sources/1/${id}/check`, 'POST', {
            expected: expected(before),
        })).status, 409);
        assert.equal(f.scans, 0, 'Check now failed to revalidate the revision at service entry');
        f.sources.check = originalCheck;
    });

    await fixture(async f => {
        await f.channel(1, { paused: true });
        const first = await f.follow(1, '1'), second = await f.follow(1, '2');
        for (const id of [first, second]) {
            assert.equal((await f.request(`/api/channel-sources/1/${id}/check`, 'POST', {
                expected: expected(await f.status(1)),
            })).status, 200);
        }
        assert.equal((await f.request('/api/channel-sources/1/recipe', 'PUT', {
            expected: expected(await f.status(1)), recipe: recipe(first), horizonDays: 1,
        })).status, 200);
        let channel = await f.generations.forPlayback(1, f.clock);
        f.clock = channel._sourceAutomation.pending.start;
        channel = await f.generations.forPlayback(1, f.clock);
        const before = await f.status(1);
        await f.generations.complete(1, channel.programs[0]._sourceRef, { successful: true, reachedEnd: true });
        const after = await f.status(1);
        assert.equal(after.revision, before.revision, 'Status required configuration churn to expose runtime consumption');
        assert.notEqual(after.automation.airedRevision, before.automation.airedRevision);
        assert.equal(after.sources.find(source => source.id === first).counts.unaired, 79);
        assert.equal(after.sources.find(source => source.id === second).counts.unaired, 80,
            'Status applied one source consumption cursor to another source');
        assert.equal(after.sources.find(source => source.id === second).inRecipe, false);
    });

    await fixture(async f => {
        await f.channel(1, { paused: true });
        const id = await f.follow(1);
        const before = (await f.snapshot(1)).channel.onDemand;
        let current = await f.status(1);
        assert.equal((await f.request('/api/channel-sources/1/recipe', 'PUT', {
            expected: expected(current), recipe: recipe(id),
        })).status, 200);
        await f.worker.runOnce();
        f.clock += 3 * DAY;
        await f.worker.runOnce();
        await f.worker.runOnce();
        current = await f.status(1);
        assert.equal(current.automation.enabled, true);
        assert.equal(current.automation.pending.waitingForResume, true);
        assert.equal(current.automation.background.nextAttempt, null, 'Paused retry sentinels leaked invalid dates');
        assert.equal(f.resolves, 0);
        assert.deepEqual((await f.snapshot(1)).channel.onDemand, before);
    });

    await fixture(async f => {
        await f.channel(1);
        const id = await f.follow(1), current = await f.status(1), base = expected(current);
        const before = (await f.snapshot(1)).channel;
        const checks = [
            ['/api/channel-sources/01', 'GET'],
            ['/api/channel-sources/-1', 'GET'],
            ['/api/channel-sources/9007199254740992', 'GET'],
            ['/api/channel-sources/1/not-a-source/check', 'POST', { expected: base }],
            [`/api/channel-sources/1/${id}/check`, 'POST', {}],
            [`/api/channel-sources/1/${id}/check`, 'POST', { expected: { ...base, id: [base.id] } }],
            [`/api/channel-sources/1/${id}/pause`, 'PUT', { expected: base, paused: 'true' }],
            ['/api/channel-sources/1', 'POST', { expected: base, source: { connectionId: f.connection._id,
                kind: 'show', key: '2', accessToken: f.connection.accessToken } }],
            ['/api/channel-sources/1', 'POST', { expected: base, source: { connectionId: f.connection._id,
                kind: 'show', key: ['2'] } }],
            ['/api/channel-sources/1/recipe', 'PUT', { expected: base, recipe: { ...recipe(id), accessToken: 'synthetic' } }],
            ['/api/channel-sources/1/recipe', 'PUT', { expected: base, recipe: { ...recipe(id), timeZone: 'No/Such_Zone' } }],
            ['/api/channel-sources/1/recipe', 'PUT', { expected: base, recipe: { ...recipe(id), sources: [
                { ...recipe(id).sources[0], uri: 'http://synthetic.invalid' },
            ] } }],
            ['/api/channel-sources/1/recipe', 'PUT', { expected: base, recipe: recipe(id), horizonDays: 8 }],
        ];
        for (const [url, method, body] of checks) assert.equal((await f.request(url, method, body)).status, 400, url);
        assert.equal((await f.request('/api/channel-sources/999')).status, 404);
        assert.equal((await f.request('/api/channel-sources/1', 'POST', { expected: base,
            source: { connectionId: 'missing-server', kind: 'show', key: '2' } })).status, 403);
        assert.equal((await f.request('/api/channel-sources/1', 'POST', { expected: base,
            source: { connectionId: f.connection._id, kind: 'show', key: '1' } })).status, 409);
        assert.equal((await f.request('/api/channel-sources/1/recipe', 'PUT', {
            expected: base, recipe: recipe(id), pad: 'x'.repeat(1024 * 1024),
        })).status, 413, 'Parent-parsed bodies bypassed the feature byte budget');
        assert.equal((await f.request('/api/channel-sources/1', 'POST', 'invalid', {
            raw: true, headers: { 'Content-Type': 'text/plain' },
        })).status, 415);
        assert.deepEqual((await f.snapshot(1)).channel, before, 'Rejected input changed durable source/recipe state');
        assert.equal(f.scans + f.resolves, 0);
        const original = f.channels.recovery.snapshot;
        f.channels.recovery.snapshot = async () => { throw new Error(f.connection.accessToken); };
        const failed = await f.request('/api/channel-sources/1');
        assert.equal(failed.status, 500);
        assert.deepEqual(failed.value, { error: 'SOURCE_OPERATION_FAILED' });
        f.channels.recovery.snapshot = original;
    });

    await fixture(async f => {
        await f.channel(1);
        assert.equal((await f.request('/api/channel-sources/1', 'POST', '{', { raw: true })).status, 400);
        const large = await f.request('/api/channel-sources/1', 'POST', { padding: 'x'.repeat(1024 * 1024) });
        assert.equal(large.status, 413);
        assert.deepEqual(large.value, { error: 'SOURCE_REQUEST_TOO_LARGE' });
        const base = expected(await f.status(1));
        for (let index = 0; index < 30; index++) {
            assert.equal((await f.request('/api/channel-sources/1', 'POST', { expected: base })).status, 400);
        }
        const limited = await f.request('/api/channel-sources/1', 'POST', { expected: base });
        assert.equal(limited.status, 429);
        assert.equal(limited.value.error, 'SOURCE_RATE_LIMITED');
        assert(limited.headers.get('retry-after'));
        assert.deepEqual((await f.status(1)).sources, []);
        assert.equal(f.scans + f.resolves, 0);
    }, { parentParser: false });

    await fixture(async f => {
        await f.channel(1);
        const refreshMinutes = Math.floor(Number.MAX_SAFE_INTEGER / MINUTE);
        const followed = await f.request('/api/channel-sources/1', 'POST', {
            expected: expected(await f.status(1)),
            source: { connectionId: f.connection._id, kind: 'show', key: '1', refreshMinutes },
        });
        assert.equal(followed.status, 201);
        assert.equal((await f.request(`/api/channel-sources/1/${followed.value.sourceId}/check`, 'POST', {
            expected: expected(await f.status(1)),
        })).status, 200);
        const current = await f.status(1);
        assert.equal(current.sources[0].refreshMinutes, refreshMinutes, 'API introduced a new cadence limit');
        assert.equal(current.sources[0].nextCheckAt, null, 'Unrepresentable far-future cadence became an invalid date');
        assert.equal(current.sources[0].lastSuccess, NOW);
    });

    await fixture(async f => {
        await f.channel(1, { paused: true });
        const before = await f.snapshot(1), id = randomUUID();
        const sourceEdits = { add: [{ id, source: { connectionId: f.connection._id, kind: 'show', key: '42', label: 'Nightwatch' } }],
            pause: [], recipe: recipe(id), enabled: true, horizonDays: 3 };
        const channel = { ...clone(before.channel), name: 'One complete editor save' };
        assert.equal((await f.request('/disabled/api/channel-editor', 'PUT', {
            channel, expected: expected(before), sourceEdits,
        })).status, 503);
        assert.deepEqual((await f.snapshot(1)).channel, before.channel);
        const invalid = clone(sourceEdits);
        invalid.recipe.timeZone = 'invalid/calendar';
        assert.equal((await f.request('/api/channel-editor', 'PUT', {
            channel, expected: expected(before), sourceEdits: invalid,
        })).status, 400);
        assert.deepEqual((await f.snapshot(1)).channel, before.channel, 'Recipe rejection saved the Follow or channel edit separately');
        assert.equal((await f.request('/api/channel-editor', 'PUT', {
            channel, expected: expected(before), sourceEdits: { ...sourceEdits, removed: [id] },
        })).status, 400);
        for (const label of ['', 'x'.repeat(257), 'invalid\nlabel', 1]) {
            const invalidLabel = clone(sourceEdits);
            invalidLabel.add[0].source.label = label;
            assert.equal((await f.request('/api/channel-editor', 'PUT', {
                channel, expected: expected(before), sourceEdits: invalidLabel,
            })).status, 400);
        }
        assert.equal((await f.request('/api/channel-editor', 'PUT', {
            channel, expected: expected(before), sourceEdits: { add: [], pause: [{ id, paused: true }] },
        })).status, 404);
        assert.deepEqual((await f.snapshot(1)).channel, before.channel, 'Invalid labels partially saved a source edit');
        assert.equal((await f.request('/api/channel-editor', 'PUT', {
            channel, expected: expected(before), sourceEdits,
        })).status, 200);
        const saved = await f.snapshot(1);
        assert.equal(saved.channel.name, channel.name);
        assert.equal(saved.channel._followedSources.sources[0].id, id);
        assert.equal((await f.status(1)).sources[0].label, 'Nightwatch');
        const duplicate = { ...sourceEdits, add: [{ id: randomUUID(), source: { ...sourceEdits.add[0].source, label: 'Renamed Nightwatch' } }] };
        assert.equal((await f.request('/api/channel-editor', 'PUT', {
            channel: saved.channel, expected: expected(saved), sourceEdits: duplicate,
        })).status, 409, 'A changed display label became a second source identity');
        assert.equal(saved.channel._sourceAutomation.enabled, true);
        assert.equal(saved.channel._sourceAutomation.recipe.sources[0].id, id);
        assert.deepEqual(saved.channel.programs, before.channel.programs);
        assert.deepEqual(saved.channel.onDemand, before.channel.onDemand);
        assert.equal(saved.channel.startTime, before.channel.startTime);
        assert.equal(f.scans + f.resolves, 0, 'Editor save performed provider work');
        assert.equal((await f.request('/api/channel-editor', 'PUT', {
            channel, expected: expected(before), sourceEdits,
        })).status, 409, 'Retry silently created a second Follow');
        assert.equal((await f.snapshot(1)).channel._followedSources.sources.length, 1);
        await f.sources.check(1, id);
        const checked = await f.snapshot(1);
        const afterCheck = clone(checked.channel._followedSources.sources[0]);
        const pausedRecipe = { ...recipe(id), seed: 'Edited while paused' };
        assert.equal((await f.request('/api/channel-editor', 'PUT', {
            channel: { ...checked.channel, number: 2, _originalChannelNumber: 1 },
            expected: expected(checked), sourceEdits: { add: [], pause: [{ id, paused: true }],
                recipe: pausedRecipe, enabled: false, horizonDays: 4 },
        })).status, 200);
        assert.equal((await f.snapshot(1)).channel, null);
        const moved = await f.snapshot(2), source = moved.channel._followedSources.sources[0];
        assert.equal(moved.id, checked.id);
        assert.equal(source.paused, true);
        assert.deepEqual(source.queue, afterCheck.queue);
        assert.deepEqual(source.imported, afterCheck.imported);
        assert.equal(moved.channel._sourceAutomation.recipe.seed, pausedRecipe.seed, 'Paused recipe edits were discarded');
        assert.equal(moved.channel._sourceAutomation.enabled, false);
        assert.equal(moved.channel.onDemand.playedOffset, before.channel.onDemand.playedOffset);

        await f.channels.deleteChannel(2);
        const deleted = await f.snapshot(4);
        const deletedState = await f.channels.recovery.run(() => f.channels.recovery.deletedChannelState(moved.id));
        assert.equal((await f.request('/api/channel-editor', 'PUT', {
            channel: { ...before.channel, number: 4 },
            expected: { ...expected(deleted), recoveryId: moved.id },
            sourceEdits: { add: [], pause: [{ id, paused: false }], recipe: { ...pausedRecipe, mode: 'invalid' } },
        })).status, 400);
        assert.equal((await f.snapshot(4)).channel, null, 'Invalid restored recipe created a channel');
        assert.deepEqual(await f.channels.recovery.run(() => f.channels.recovery.deletedChannelState(moved.id)),
            deletedState, 'Invalid restored recipe changed the retained source ledger');
        const restoredRecipe = { ...pausedRecipe, seed: 'Edited during deleted-channel recovery' };
        assert.equal((await f.request('/api/channel-editor', 'PUT', {
            channel: { ...before.channel, number: 4, _followedSources: { version: 1, sources: [] } },
            expected: { ...expected(deleted), recoveryId: moved.id },
            sourceEdits: { add: [], pause: [{ id, paused: false }], recipe: restoredRecipe, enabled: false, horizonDays: 4 },
        })).status, 200, 'Deleted-channel restoration must compose recipe edits with the latest authoritative source ledger');
        const restored = await f.snapshot(4);
        assert.equal(restored.id, moved.id);
        assert.equal(restored.channel._followedSources.sources.length, 1);
        assert.equal(restored.channel._followedSources.sources[0].paused, false);
        assert.deepEqual(restored.channel._followedSources.sources[0].queue, afterCheck.queue);
        assert.deepEqual(restored.channel._followedSources.sources[0].imported, afterCheck.imported);
        assert.equal(restored.channel._sourceAutomation.recipe.seed, restoredRecipe.seed);

        const fresh = await f.snapshot(3), newId = randomUUID();
        assert.equal((await f.request('/api/channel-editor', 'PUT', {
            channel: { ...before.channel, number: 3 }, expected: expected(fresh),
            sourceEdits: { ...sourceEdits, add: [{ ...sourceEdits.add[0], id: newId }], recipe: recipe(newId) },
        })).status, 200, 'A new channel needs no preliminary save or second consent');
        assert.equal((await f.snapshot(3)).channel._followedSources.sources.length, 1);
    });

    await fixture(async f => {
        await f.channel(1);
        const before = await f.snapshot(1), id = randomUUID();
        const sourceEdits = { add: [{ id, source: { connectionId: f.connection._id, kind: 'show', key: '42' } }],
            pause: [], recipe: recipe(id), enabled: true, horizonDays: 3 };
        const payload = { channel: { ...before.channel, name: 'Journalled channel and Follow' }, expected: expected(before), sourceEdits };
        const apply = f.channels.recovery.apply;
        let failed = false;
        f.channels.recovery.apply = async function(transaction) {
            if (!failed) { failed = true; throw new Error('Synthetic interrupted editor journal'); }
            return apply.call(this, transaction);
        };
        assert.equal((await f.request('/api/channel-editor', 'PUT', payload)).status, 500);
        await f.channels.recovery.ready;
        const restored = await f.snapshot(1);
        assert.equal(restored.channel.name, payload.channel.name);
        assert.equal(restored.channel._followedSources.sources[0].id, id);
        assert.equal(restored.channel._sourceAutomation.recipe.sources[0].id, id);
        assert.equal((await f.request('/api/channel-editor', 'PUT', payload)).status, 409);
        assert.equal(restored.channel._followedSources.sources.length, 1);
    });

    await fixture(async f => {
        await f.channel(1);
        const id = await f.follow(1);
        f.items = Array.from({ length: 50000 }, (_, i) => media(i + 1));
        const result = await f.request(`/api/channel-sources/1/${id}/check`, 'POST', {
            expected: expected(await f.status(1)),
        });
        assert.equal(result.status, 200);
        assert.equal(result.value.added, 50000);
        const current = await f.status(1);
        assert.equal(current.sources[0].counts.unaired, 50000);
        assert(Buffer.byteLength(JSON.stringify(current)) < 16384, 'Status expanded a full queue/program/candidate payload');
    });
    console.log('Revision-checked source/recipe HTTP APIs, compact status, consent, races, validation and budgets passed.');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
