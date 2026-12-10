const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const ChannelDB = require('../src/dao/channel-db');
const ChannelService = require('../src/services/channel-service');
const OnDemandService = require('../src/services/on-demand-service');
const { FollowedSources } = require('../src/services/followed-sources');
const { SourceGenerations } = require('../src/services/source-generations');
const { SourceBackgroundWorker, LIMITS } = require('../src/services/source-background-worker');
const cache = require('../src/channel-cache');

const MINUTE = 60000, DAY = 86400000, NOW = Date.parse('2026-01-01T23:50:00Z');
const clone = value => JSON.parse(JSON.stringify(value));
const fail = code => Object.assign(new Error('Synthetic diagnostic-not-for-storage'), { code });
const deferred = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
};
const media = id => ({ ratingKey: String(id), title: `Synthetic ${id}`, type: 'episode',
    season: 1, episode: id, duration: 30 * MINUTE, key: `/library/metadata/${id}` });

class Timers {
    constructor() { this.pending = new Map(); this.calls = []; this.next = 0; }
    setTimeout = (callback, delay) => {
        const id = ++this.next;
        this.calls.push(delay);
        this.pending.set(id, callback);
        return id;
    };
    clearTimeout = id => { this.pending.delete(id); };
    async fire() {
        const [id, callback] = this.pending.entries().next().value;
        this.pending.delete(id);
        await callback();
    }
}

async function fixture(test) {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-source-worker-'));
    const f = { folder, clock: NOW, scans: [], resolves: [], workers: [], gates: [],
        connection: { _id: 'synthetic-server', _sourceAccessId: randomUUID(), name: 'Synthetic server' } };
    const provider = {
        scan: async source => {
            f.scans.push({ id: source.id, at: f.clock });
            const result = f.scanHook && await f.scanHook(source);
            return result || { machineIdentifier: 'synthetic-machine', items: Array.from({ length: 80 }, (_, i) => media(i + 1)) };
        },
        resolve: async (item, source, connection) => {
            f.resolves.push(item.ratingKey);
            if (f.resolveHook) await f.resolveHook(item);
            return { ...media(Number(item.ratingKey)), serverKey: connection.name,
                _plexConnectionId: source.connectionId, plexFile: `/library/parts/${item.ratingKey}/file.mp4` };
        },
    };
    f.services = () => {
        cache.clear();
        f.channels = new ChannelService(new ChannelDB(folder), { now: () => f.clock });
        f.demand = new OnDemandService(f.channels);
        const resolveConnection = async () => clone(f.connection);
        f.sources = new FollowedSources({ channelService: f.channels, resolveConnection, provider, now: () => f.clock });
        f.generations = new SourceGenerations({ channelService: f.channels, onDemandService: f.demand, resolveConnection, provider });
    };
    f.worker = timers => {
        const worker = new SourceBackgroundWorker({ channelService: f.channels,
            followedSources: f.sources, generations: f.generations, ...(timers ? { timers } : {}) });
        f.workers.push(worker);
        return worker;
    };
    f.snapshot = number => f.channels.recovery.snapshot(number);
    f.channel = async (number, paused = false) => f.channels.saveChannel(number, {
        number, name: 'Synthetic worker fixture', startTime: new Date(NOW - 10 * MINUTE).toISOString(),
        programs: [media(9001), media(9002)], fallback: [],
        onDemand: paused ? { isOnDemand: true, paused: true, playedOffset: 12345, firstProgramModulo: 0, modulo: 1 } :
            { isOnDemand: false },
    });
    f.follow = async (number, key = '1', refreshMinutes) => f.sources.follow(number, {
        connectionId: f.connection._id, kind: 'show', key,
        ...(refreshMinutes ? { refreshMinutes } : {}),
    }, await f.snapshot(number));
    f.enable = async (number, paused = false) => {
        await f.channel(number, paused);
        const id = await f.follow(number);
        await f.sources.check(number, id);
        await f.generations.configure(number, { version: 1, seed: 'worker-seed', timeZone: 'UTC',
            mode: 'continuous', mix: 'round-robin',
            sources: [{ id, order: 'episode', exhausted: 'repeat', weight: 1 }],
        }, { expected: await f.snapshot(number), horizonDays: 1 });
        return id;
    };
    f.activate = async number => {
        const id = await f.enable(number);
        const pending = await f.generations.prepare(number, f.clock);
        f.clock = pending.start;
        const channel = await f.generations.tick(number, f.clock);
        return { id, channel };
    };
    f.services();
    try { await test(f); }
    finally {
        f.gates.forEach(gate => gate.resolve());
        await Promise.all(f.workers.map(worker => worker.stop()));
        cache.clear();
        await fs.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
    }
}

async function run() {
    await fixture(async f => {
        await f.channel(1);
        const id = await f.follow(1);
        await f.channel(2);
        const worker = f.worker();
        assert.equal(worker.running, false);
        assert.equal(f.scans.length, 0, 'Construction enabled background work');
        await worker.runOnce();
        assert.equal(f.scans.length, 1, 'Uninitialized Follow did not receive its initial scan');
        const source = (await f.snapshot(1)).channel._followedSources.sources[0];
        assert.equal(source.queue.length, 80);
        assert.equal(source.checkSchedule.nextAttempt, f.clock + DAY);
        await worker.runOnce();
        const originalSnapshot = f.channels.recovery.snapshot.bind(f.channels.recovery);
        let reads = 0;
        f.channels.recovery.snapshot = (...args) => { reads++; return originalSnapshot(...args); };
        await worker.runOnce();
        await worker.runOnce();
        assert.equal(reads, 0, 'Idle/manual channels were repeatedly loaded in full');
        f.clock += 400 * DAY;
        await worker.runOnce();
        assert.equal(f.scans.length, 2, 'Missed intervals caused a burst of catch-up scans');
        await worker.runOnce();
        assert.equal(f.scans.length, 2);
        await f.sources.check(1, id);
        assert.equal(f.scans.length, 3, 'Check now was blocked by the background cadence');
        await f.sources.setPaused(1, id, true, await f.snapshot(1));
        await worker.runOnce();
        assert.equal(f.scans.length, 3);
        await f.sources.setPaused(1, id, false, await f.snapshot(1));
        await worker.runOnce();
        assert.equal(f.scans.length, 4, 'Explicit Resume inherited an old check deadline');
        assert.equal((await f.snapshot(2)).channel._followedSources, undefined);
    });

    await fixture(async f => {
        await f.channel(1);
        const id = await f.follow(1, '1', 1);
        f.scanHook = async () => { throw fail('SOURCE_UNAVAILABLE'); };
        let worker = f.worker();
        await worker.runOnce();
        let source = (await f.snapshot(1)).channel._followedSources.sources[0];
        assert.equal(source.checkSchedule.failures, 1);
        assert.equal(source.checkSchedule.nextAttempt, f.clock + MINUTE);
        assert(!JSON.stringify(source).includes('diagnostic-not-for-storage'));
        await worker.stop();
        f.services();
        worker = f.worker();
        f.clock += MINUTE - 1;
        await worker.runOnce();
        assert.equal(f.scans.length, 1, 'Restart bypassed durable backoff');
        f.clock++;
        await worker.runOnce();
        source = (await f.snapshot(1)).channel._followedSources.sources[0];
        assert.equal(source.checkSchedule.failures, 2);
        assert.equal(source.checkSchedule.nextAttempt, f.clock + 2 * MINUTE);
        await assert.rejects(f.sources.check(1, id), { code: 'SOURCE_UNAVAILABLE' });
        assert.equal(f.scans.length, 3, 'Manual Check now inherited a background-only backoff');
        f.scanHook = null;
        await f.sources.check(1, id);
        source = (await f.snapshot(1)).channel._followedSources.sources[0];
        assert.equal(source.checkSchedule.failures, 0);
        assert.equal(source.lastError, null);
        const queued = clone(source.queue);
        f.scanHook = async () => ({ machineIdentifier: 'synthetic-machine', items: [{ ...media(1), duration: 0 }] });
        await assert.rejects(f.sources.check(1, id), { code: 'SOURCE_INVALID_RESPONSE' });
        source = (await f.snapshot(1)).channel._followedSources.sources[0];
        assert.equal(source.checkSchedule.failures, 1, 'Commit-time validation failures were retried without backoff');
        assert.deepEqual(source.queue, queued, 'Rejected scan changed the queue');
        f.clock += MINUTE;
        f.scanHook = async () => { throw fail('SOURCE_AUTHORIZATION'); };
        await worker.runOnce();
        assert.equal((await f.snapshot(1)).channel._followedSources.sources[0].paused, true);
        const count = f.scans.length;
        f.clock += DAY;
        await worker.runOnce();
        assert.equal(f.scans.length, count, 'Authorization pause was retried automatically');
        f.scanHook = null;
        f.connection._sourceAccessId = randomUUID();
        await f.sources.setPaused(1, id, false, await f.snapshot(1));
        await worker.runOnce();
        assert.equal(f.scans.length, count + 1);
    });

    await fixture(async f => {
        await f.channel(1);
        await f.follow(1);
        const entered = deferred(), gate = deferred();
        f.gates.push(gate);
        f.scanHook = async () => { entered.resolve(); await gate.promise; };
        const timers = new Timers(), worker = f.worker(timers), other = f.worker(new Timers());
        assert.equal(timers.calls.length, 0);
        assert.equal(worker.start(), true);
        assert.equal(worker.start(), false);
        assert.throws(() => other.start(), { code: 'BACKGROUND_OWNED' });
        const first = worker.poll(), second = worker.poll();
        assert.equal(first, second, 'Overlapping inventory wakes were not deduplicated');
        await first;
        await entered.promise;
        await timers.fire();
        assert.equal(f.scans.length, 1);
        assert.equal(timers.pending.size, 1);
        let drained = false;
        const stopping = worker.stop().then(() => { drained = true; });
        assert.equal(timers.pending.size, 0);
        assert.throws(() => worker.start(), { code: 'BACKGROUND_STOPPING' });
        assert.throws(() => other.start(), { code: 'BACKGROUND_OWNED' });
        await Promise.resolve();
        assert.equal(drained, false, 'Stop abandoned an outstanding durable discovery');
        gate.resolve();
        await stopping;
        assert.equal(worker.jobs.size, 0);
        assert.equal(worker.directory, null);
        assert.equal(other.start(), true, 'Drained owner was not released');
        await other.stop();
        assert.equal((await f.snapshot(1)).channel._followedSources.sources[0].queue.length, 80);
    });

    await fixture(async f => {
        await f.channel(1);
        const id = await f.follow(1);
        let gate = deferred(), entered = deferred();
        f.gates.push(gate);
        f.scanHook = async () => { entered.resolve(); await gate.promise; };
        const worker = f.worker();
        await worker.poll();
        await entered.promise;
        const moving = await f.snapshot(1);
        await f.channels.saveChannel(9, { ...moving.channel, number: 9, _originalChannelNumber: 1 },
            { allowRenumber: true, atomicRenumber: true, expected: moving });
        gate.resolve();
        await worker.idle();
        assert.equal((await f.snapshot(9)).id, moving.id);
        assert.equal((await f.snapshot(9)).channel._followedSources.sources[0].initialized, false);
        f.scanHook = null;
        await worker.runOnce();
        assert.equal((await f.snapshot(9)).channel._followedSources.sources[0].queue.length, 80,
            'Stale old-number work imposed backoff on a renumbered subscription');
        assert.equal((await f.snapshot(9)).channel._followedSources.sources[0].id, id);

        gate = deferred(); entered = deferred(); f.gates.push(gate);
        f.scanHook = async () => { entered.resolve(); await gate.promise; };
        const second = await f.follow(9, '2');
        await worker.poll();
        await entered.promise;
        await f.sources.setPaused(9, second, true, await f.snapshot(9));
        gate.resolve();
        await worker.idle();
        assert.equal((await f.snapshot(9)).channel._followedSources.sources[1].queue.length, 0);
        f.scanHook = null;
        await f.sources.setPaused(9, second, false, await f.snapshot(9));
        await worker.runOnce();
        assert.equal((await f.snapshot(9)).channel._followedSources.sources[1].queue.length, 80);

        gate = deferred(); entered = deferred(); f.gates.push(gate);
        f.scanHook = async () => { entered.resolve(); await gate.promise; };
        await f.follow(9, '3');
        await worker.poll();
        await entered.promise;
        await f.channels.deleteChannel(9, { expected: await f.snapshot(9) });
        await f.channel(9);
        gate.resolve();
        await worker.idle();
        await worker.runOnce();
        assert.notEqual((await f.snapshot(9)).id, moving.id);
        assert.equal((await f.snapshot(9)).channel._followedSources, undefined, 'Stale worker work attached to a reused number');
    });

    await fixture(async f => {
        await f.channel(1);
        const bad = await f.follow(1, '1'), good = await f.follow(1, '2');
        f.scanHook = async source => { if (source.id === bad) throw fail('SOURCE_UNAVAILABLE'); };
        const worker = f.worker();
        await worker.runOnce();
        await worker.runOnce();
        assert.equal((await f.snapshot(1)).channel._followedSources.sources.find(source => source.id === good).queue.length, 80,
            'An unavailable source starved another source on the same channel');
        for (let attempt = 0; attempt < 9; attempt++) {
            const source = (await f.snapshot(1)).channel._followedSources.sources.find(source => source.id === bad);
            f.clock = source.checkSchedule.nextAttempt;
            await worker.runOnce();
            const next = (await f.snapshot(1)).channel._followedSources.sources.find(source => source.id === bad);
            assert(next.checkSchedule.nextAttempt - f.clock <= 60 * MINUTE);
        }
        const source = (await f.snapshot(1)).channel._followedSources.sources.find(source => source.id === bad);
        assert.equal(source.checkSchedule.failures, 7);
        assert.equal(source.checkSchedule.nextAttempt - f.clock, 60 * MINUTE);
        assert.equal(source.queue.length, 0);
    });

    await fixture(async f => {
        await f.channel(1);
        const id = await f.follow(1);
        const update = f.channels.updateSourceState.bind(f.channels);
        f.channels.updateSourceState = async () => { throw fail('EIO'); };
        const worker = f.worker();
        await worker.runOnce();
        assert.equal(f.scans.length, 1);
        assert.equal((await f.snapshot(1)).channel._followedSources.sources[0].queue.length, 0);
        f.channels.updateSourceState = update;
        await worker.runOnce();
        assert.equal(f.scans.length, 1, 'A failed status write caused a tight network retry loop');
        f.clock += MINUTE;
        await worker.runOnce();
        assert.equal(f.scans.length, 2);
        assert.equal((await f.snapshot(1)).channel._followedSources.sources[0].id, id);
        assert.equal((await f.snapshot(1)).channel._followedSources.sources[0].queue.length, 80);
        assert.equal(worker.fallbacks.size, 0);
    });

    await fixture(async f => {
        const total = LIMITS.channels * 2 + 3;
        const ids = [];
        for (let number = 1; number <= total; number++) {
            await f.channel(number);
            ids.push(await f.follow(number));
        }
        const worker = f.worker();
        for (let pass = 0; pass < total * 2 && new Set(f.scans.map(scan => scan.id)).size < total; pass++) {
            const report = await worker.poll();
            assert(report.visited <= LIMITS.channels);
            assert(report.started <= LIMITS.jobs);
            assert(worker.jobs.size <= 2);
            await worker.idle();
        }
        assert.deepEqual(new Set(f.scans.map(scan => scan.id)), new Set(ids), 'Directory sweeps starved later channels');
        assert.equal(f.scans.length, total);
        assert(worker.metadata.size <= LIMITS.cached);
        const extra = await f.follow(1, '2');
        await worker.runOnce();
        for (let pass = 0; pass < 5 && !f.scans.some(scan => scan.id === extra); pass++) await worker.runOnce();
        assert(f.scans.some(scan => scan.id === extra), 'A newly followed source was hidden by the metadata cache');
    });

    await fixture(async f => {
        await f.channel(1);
        const slow = await f.follow(1);
        const { id, channel } = await f.activate(2);
        f.clock = channel._sourceAutomation.active.entries[0].end;
        const entered = deferred(), gate = deferred();
        f.scanHook = async source => { if (source.id === slow) { entered.resolve(); await gate.promise; } };
        const worker = f.worker();
        try {
            await worker.poll();
            await entered.promise;
            const generation = worker.jobs.get('generation');
            if (generation) await generation.work;
            const state = (await f.snapshot(2)).channel._sourceAutomation;
            assert.equal(state.active.clockIndex, 1, 'Discovery blocked scheduled clock accounting');
            assert.deepEqual(state.airedState.sources[id].seen, ['["1",null]']);
            assert.equal(worker.jobs.size, 1);
        } finally { gate.resolve(); await worker.idle(); }
    });

    await fixture(async f => {
        const { id, channel } = await f.activate(1);
        const end = channel._sourceAutomation.active.entries[0].end;
        f.clock = end - 30000;
        f.resolveHook = async () => { throw fail('SOURCE_UNAVAILABLE'); };
        const worker = f.worker();
        await worker.runOnce();
        const before = (await f.snapshot(1)).channel._sourceAutomation.background;
        assert.equal(before.failures, 1);
        const calls = f.resolves.length;
        f.clock = end;
        await worker.runOnce();
        const state = (await f.snapshot(1)).channel._sourceAutomation;
        assert.equal(f.resolves.length, calls, 'Clock maintenance bypassed generation backoff');
        assert.equal(state.active.clockIndex, 1, 'Generation backoff froze committed clock progress');
        assert.deepEqual(state.airedState.sources[id].seen, ['["1",null]']);
        assert.deepEqual(state.background, before);
    });

    await fixture(async f => {
        const { id, channel } = await f.activate(1);
        f.clock = channel._sourceAutomation.active.end + 400 * DAY;
        await f.sources.check(1, id);
        f.resolveHook = async () => { throw fail('SOURCE_UNAVAILABLE'); };
        let worker = f.worker();
        await worker.runOnce();
        let state = (await f.snapshot(1)).channel._sourceAutomation;
        assert.equal(state.lastError.code, 'SOURCE_UNAVAILABLE');
        assert.equal(state.background.failures, 1, 'Resolved tick with an error was reported as success');
        assert.equal(state.background.nextAttempt, f.clock + MINUTE);
        const calls = f.resolves.length, aired = clone(state.airedState);
        await worker.stop();
        f.services();
        worker = f.worker();
        await worker.runOnce();
        assert.equal(f.resolves.length, calls, 'Restart bypassed generation backoff');
        f.clock += MINUTE;
        await worker.runOnce();
        state = (await f.snapshot(1)).channel._sourceAutomation;
        assert.equal(state.background.failures, 2);
        assert.equal(state.background.nextAttempt, f.clock + 2 * MINUTE);
        assert.deepEqual(state.airedState, aired, 'Retries consumed unsaved programming');
        f.resolveHook = null;
        f.clock += 2 * MINUTE;
        await worker.runOnce();
        state = (await f.snapshot(1)).channel._sourceAutomation;
        assert.equal(state.background.failures, 0);
        assert.equal(state.active.clockIndex, 0);
        assert.equal((await f.snapshot(1)).channel.programs[0].ratingKey, '48');
    });

    await fixture(async f => {
        await f.enable(1, true);
        const before = clone((await f.snapshot(1)).channel.onDemand);
        const worker = f.worker();
        f.generations.forPlayback = () => { throw new Error('Background used the reader resume path'); };
        await worker.runOnce();
        assert.equal(f.resolves.length, 0);
        assert.equal((await f.snapshot(1)).channel._sourceAutomation.pending.waitingForResume, true);
        f.clock += 400 * DAY;
        await worker.runOnce();
        const snapshot = await f.snapshot(1);
        assert.deepEqual(snapshot.channel.onDemand, before);
        assert.deepEqual(snapshot.channel._sourceAutomation.airedState.sources, {});
        assert.equal(f.resolves.length, 0, 'Paused on-demand performed hydration or advanced');
        await f.generations.configure(1, null, { expected: snapshot, enabled: false });
        await worker.runOnce();
        assert.equal((await f.snapshot(1)).channel._sourceAutomation.enabled, false);
        assert.equal(f.resolves.length, 0);
    });

    await fixture(async f => {
        await f.enable(1, true);
        const before = (await f.snapshot(1)).channel.onDemand;
        const entered = deferred(), gate = deferred();
        f.gates.push(gate);
        const write = f.channels.recovery.run(async () => { entered.resolve(); await gate.promise; });
        await entered.promise;
        const requestedAt = f.clock, viewer = f.generations.forPlayback(1, requestedAt);
        f.clock += MINUTE;
        gate.resolve();
        await write;
        const resumed = await viewer;
        assert.equal(resumed.onDemand.paused, false);
        assert.equal(Date.parse(resumed.startTime), f.clock - before.playedOffset,
            'Waiting for background storage work skipped part of the paused item');
    });

    await fixture(async f => {
        const { id, channel } = await f.activate(1);
        f.clock = channel._sourceAutomation.active.end + 100 * DAY;
        await f.sources.check(1, id);
        const before = f.resolves.length;
        let delayed = false;
        f.resolveHook = async () => { if (!delayed) { delayed = true; f.clock += 50000; } };
        await f.worker().runOnce();
        const current = (await f.snapshot(1)).channel;
        assert.equal(current.startTime, new Date(f.clock).toISOString(), 'Plex latency was turned into skipped airtime');
        assert.equal(current._sourceAutomation.active.clockIndex, 0);
        assert.equal(current.programs[0].ratingKey, '48');
        assert(f.resolves.length - before <= 48, 'Late activation refetched the same authorized metadata');
    });
    console.log('Source background cadence, backoff, fairness and lifecycle tests passed.');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
