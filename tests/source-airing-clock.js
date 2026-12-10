const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const ChannelDB = require('../src/dao/channel-db');
const ChannelService = require('../src/services/channel-service');
const OnDemandService = require('../src/services/on-demand-service');
const ProgrammingService = require('../src/services/programming-service');
const { SourceGenerations } = require('../src/services/source-generations');
const airing = require('../src/services/source-airing-clock');
const cache = require('../src/channel-cache');
const { plan } = require('../src/services/source-recipe-planner');
const { calendar } = require('../src/services/broadcast-calendar');

const clone = value => JSON.parse(JSON.stringify(value));
const MINUTE = 60000, DAY = 86400000, NOW = Date.parse('2026-01-01T23:50:00Z');
const CONNECTION = { _id: 'synthetic-connection', _sourceAccessId: 'synthetic-grant', name: 'Synthetic server' };
const media = id => ({ id: `item-${id}`, key: `/library/metadata/${id}`, ratingKey: String(id),
    title: `Synthetic ${id}`, type: 'episode', season: 1, episode: id, duration: 30 * MINUTE });
const SOURCE = { id: 'synthetic-source', revision: 'source-revision', connectionId: CONNECTION._id,
    accessId: CONNECTION._sourceAccessId, initialized: true, machineIdentifier: 'synthetic-machine',
    queue: Array.from({ length: 80 }, (_, index) => media(index + 1)), seeded: [],
    catalog: Array.from({ length: 80 }, (_, index) => `item-${index + 1}`) };
const RECIPE = { version: 1, seed: 'clock-seed', timeZone: 'UTC', mode: 'continuous', mix: 'round-robin',
    sources: [{ id: SOURCE.id, order: 'episode', exhausted: 'repeat', weight: 1 }] };

async function run(folder) {
    let clock = NOW, calls = 0, unavailable = false, onResolve = async () => {};
    let channels, demand, generations, programming;
    const snapshot = number => channels.recovery.snapshot(number);
    const provider = { resolve: async (item, source, connection) => {
        calls++;
        await onResolve();
        if (unavailable) { const error = new Error('Synthetic unavailable provider'); error.code = 'SOURCE_UNAVAILABLE'; throw error; }
        return { title: item.title, type: item.type, duration: item.duration, ratingKey: item.ratingKey,
            key: item.key, serverKey: connection.name, _plexConnectionId: source.connectionId,
            plexFile: `/library/parts/${item.ratingKey}/file.mp4` };
    } };
    const restart = () => {
        cache.clear();
        channels = new ChannelService(new ChannelDB(folder), { now: () => clock });
        demand = new OnDemandService(channels);
        generations = new SourceGenerations({ channelService: channels, onDemandService: demand,
            resolveConnection: async () => clone(CONNECTION), provider });
        programming = new ProgrammingService(demand, generations);
    };
    const activate = async (number, { onDemand = false, recipe = RECIPE, startTime = '2026-01-01T23:40:00Z' } = {}) => {
        clock = NOW; cache.clear();
        await channels.saveChannel(number, {
            number, name: 'Synthetic clock fixture', startTime,
            programs: [media(90), media(91)], fallback: [], onDemand: { isOnDemand: false },
        });
        if (onDemand) {
            const current = (await snapshot(number)).channel;
            await channels.saveChannel(number, { ...current, onDemand: {
                isOnDemand: true, paused: false, playedOffset: 0, firstProgramModulo: 0, modulo: 1,
            } }, { ignoreOnDemand: true });
        }
        await channels.updateSourceState(number, () => ({ version: 1, sources: [clone(SOURCE)] }));
        await generations.configure(number, recipe, { expected: await snapshot(number), horizonDays: 1 });
        const pending = await generations.prepare(number, clock);
        clock = pending.start;
        const channel = onDemand ? await generations.forPlayback(number, clock) : await generations.tick(number, clock);
        assert.equal(channel.programs[0].ratingKey, '1');
        return clone(channel);
    };
    const tick = async (number, when) => { clock = when; return generations.tick(number, clock); };
    const state = async number => (await snapshot(number)).channel._sourceAutomation;
    restart();

    const active = await activate(1), generation = active._sourceAutomation.active;
    const firstEnd = generation.entries[0].end;
    assert.equal(generation.accounting, 'clock');
    let updates = 0;
    channels.on('channel-update', () => updates++);
    const initialRevision = (await snapshot(1)).revision;
    await tick(1, firstEnd - 1);
    assert.deepEqual((await state(1)).airedState.sources, {}, 'Partially elapsed content was consumed');
    const beforeBoundaryCalls = calls;
    await tick(1, firstEnd);
    assert.deepEqual((await state(1)).airedState.sources[SOURCE.id].seen, ['item-1']);
    assert.equal((await state(1)).active.clockIndex, 1);
    assert.equal(calls, beforeBoundaryCalls, 'Every clock entry caused unnecessary future metadata regeneration');
    assert.equal((await snapshot(1)).revision, initialRevision, 'Clock progress changed the configuration revision');
    assert.equal(updates, 0, 'Clock progress notified or stopped video readers');
    const checkpoint = clone(await state(1));
    await tick(1, firstEnd);
    await tick(1, firstEnd - MINUTE);
    assert.deepEqual(await state(1), checkpoint, 'Duplicate/backward clock samples replayed or rolled back consumption');

    clock = generation.entries[1].end - MINUTE;
    await generations.complete(1, active.programs[1]._sourceRef, { successful: true, reachedEnd: true });
    assert.deepEqual((await state(1)).airedState.sources[SOURCE.id].seen, ['item-1'],
        'An early viewer completion advanced the scheduled broadcast clock');
    await generations.complete(1, active.programs[1]._sourceRef, { successful: false, reachedEnd: true });
    await tick(1, generation.entries[1].end);
    assert.deepEqual((await state(1)).airedState.sources[SOURCE.id].seen, ['item-1', 'item-2'],
        'Scheduled progress incorrectly depended on decoder/viewer success');

    restart();
    await tick(1, generation.entries[4].end - 1);
    assert.deepEqual((await state(1)).airedState.sources[SOURCE.id].seen, ['item-1', 'item-2', 'item-3', 'item-4']);
    const originalPrograms = clone((await snapshot(1)).channel.programs);
    const originalAnchor = (await snapshot(1)).channel.startTime;
    assert.deepEqual(originalPrograms, active.programs);
    assert.equal(originalAnchor, active.startTime);

    // A long outage only consumes the finite committed plan, never hypothetical missed days.
    clock = generation.end + 400 * DAY + 17 * MINUTE;
    restart();
    const missed = await generations.tick(1, clock);
    const plannedMedia = generation.entries.filter(entry => entry.kind === 'media');
    assert.equal(plannedMedia.length, 47);
    assert.deepEqual(missed._sourceAutomation.airedState.sources[SOURCE.id].seen, plannedMedia.map(entry => entry.itemId));
    assert.equal(missed.programs[0].ratingKey, '48', 'An outage invented/skipped unsaved days of queued media');
    assert.equal(missed.startTime, new Date(clock).toISOString());
    assert.equal(missed._sourceAutomation.active.clockIndex, 0);

    const heldActive = await activate(2), heldEnd = heldActive._sourceAutomation.active.end;
    unavailable = true;
    const held = await tick(2, heldEnd + 200 * DAY);
    assert.equal(held._sourceAutomationHold, true);
    assert.equal(held.programs.length, 2, 'The single-Flex-year optimization must not apply to a finite hold');
    assert(held.programs.every(program => program.isOffline && program.duration <= 30000 && !program._sourceRef));
    const persistedHold = await snapshot(2);
    assert.deepEqual(persistedHold.channel.programs, heldActive.programs, 'A temporary hold overwrote durable programming');
    assert.equal(persistedHold.channel._sourceAutomation.active.exhausted, true);
    assert.equal(persistedHold.channel._sourceAutomation.lastError.code, 'SOURCE_UNAVAILABLE');
    const heldAiring = clone(persistedHold.channel._sourceAutomation.airedState);
    const holdProgram = programming.getCurrentProgramAndTimeElapsed(clock, persistedHold.channel);
    assert.equal(holdProgram.program.isOffline, true, 'The actual programming reader cyclically replayed an expired generation');
    restart();
    await tick(2, clock + 10 * DAY);
    assert.deepEqual((await state(2)).airedState, heldAiring, 'An exhausted generation was consumed again after restart');
    unavailable = false;
    const recovered = await tick(2, clock + 1);
    assert.equal(recovered.programs[0].ratingKey, '48');
    assert.equal(recovered._sourceAutomationHold, undefined);

    const leaseActive = await activate(3), leaseEntry = leaseActive._sourceAutomation.active.entries[0];
    const ref = leaseActive.programs[0]._sourceRef;
    cache.recordPlayback({ update() {} }, 3, leaseEntry.start + 15000, {
        duration: leaseEntry.duration, start: 0, streamDuration: leaseEntry.duration, _sourceRef: ref, redirectChannels: [],
    });
    // A later short redirect/viewer must not shorten another reader's existing lease.
    cache.recordPlayback({ update() {} }, 3, leaseEntry.start + 20000, {
        duration: leaseEntry.duration, start: 20000, streamDuration: 1000, _sourceRef: ref, redirectChannels: [],
    });
    assert.equal(cache.getPlaybackDeadline(3), leaseEntry.end + 15000);
    await tick(3, leaseEntry.end);
    assert.deepEqual((await state(3)).airedState.sources, {}, 'The clock consumed a smoothed tail that is still playing');
    const second = leaseActive._sourceAutomation.active.entries[1];
    cache.recordPlayback({ update() {} }, 3, second.start + 1, {
        duration: second.duration, start: 1, streamDuration: second.duration - 1,
        _sourceRef: leaseActive.programs[1]._sourceRef, redirectChannels: [],
    });
    await tick(3, leaseEntry.end + 5000);
    assert.deepEqual((await state(3)).airedState.sources, {}, 'Starting the next entry erased another viewer\'s protected tail');
    await tick(3, leaseEntry.end + 15000);
    assert.deepEqual((await state(3)).airedState.sources[SOURCE.id].seen, ['item-1']);
    cache.clearPlayback(3);
    assert.equal(cache.getPlaybackLease(3), null);

    const edited = await activate(4);
    clock = edited._sourceAutomation.active.entries[0].end;
    const beforeEdit = await snapshot(4);
    const reordered = [beforeEdit.channel.programs[1], beforeEdit.channel.programs[0], ...beforeEdit.channel.programs.slice(2)];
    await channels.saveChannel(4, { ...beforeEdit.channel, programs: reordered }, { expected: beforeEdit });
    const manualState = await state(4);
    assert.deepEqual(manualState.airedState.sources[SOURCE.id].seen, ['item-1'],
        'A manual edit discarded elapsed saved programming before changing ownership');
    assert.equal(manualState.active.detached, true);
    await tick(4, clock + MINUTE);
    assert.deepEqual((await state(4)).airedState, manualState.airedState, 'Manual reordering was mistaken for the original saved timeline');
    assert.equal((await state(4)).enabled, true);

    const renamed = await activate(5);
    clock = renamed._sourceAutomation.active.entries[0].end;
    const beforeRename = await snapshot(5);
    await channels.saveChannel(6, { ...beforeRename.channel, number: 6, name: 'Renamed fixture', _originalChannelNumber: 5 },
        { expected: beforeRename, allowRenumber: true, atomicRenumber: true });
    assert.equal((await state(6)).active.detached, undefined);
    await tick(6, renamed._sourceAutomation.active.entries[1].end);
    assert.deepEqual((await state(6)).airedState.sources[SOURCE.id].seen, ['item-1', 'item-2']);

    const paused = await activate(7, { onDemand: true });
    assert.equal(paused._sourceAutomation.active.accounting, 'completion');
    clock = Date.parse(paused.startTime) + 10 * MINUTE;
    const savedPaused = demand.pauseOnDemandChannel((await snapshot(7)).channel, clock);
    await channels.saveChannel(7, savedPaused, { ignoreOnDemand: true });
    const pausedState = await snapshot(7);
    await tick(7, clock + 400 * DAY);
    const afterPausedTick = await snapshot(7);
    assert.equal(afterPausedTick.channel.onDemand.paused, true);
    assert.equal(afterPausedTick.channel.onDemand.playedOffset, 10 * MINUTE);
    assert.deepEqual(afterPausedTick.channel.programs, pausedState.channel.programs);
    assert.deepEqual(afterPausedTick.channel._sourceAutomation.airedState.sources, {});
    assert.equal(afterPausedTick.channel._sourceAutomation.active.exhausted, undefined);
    assert.equal(afterPausedTick.channel._sourceAutomation.pending.waitingForResume, true);
    const resumed = await generations.forPlayback(7, clock);
    assert.equal(resumed.onDemand.paused, false);
    assert.equal(programming.getCurrentProgramAndTimeElapsed(clock, resumed).timeElapsed, 10 * MINUTE);

    const failed = await activate(8);
    clock = failed._sourceAutomation.active.end + DAY;
    const oldState = clone(await state(8)), diskSave = channels.channelDB.saveChannel.bind(channels.channelDB);
    channels.channelDB.saveChannel = async () => { throw new Error('Synthetic clock write failure'); };
    const diskHeld = await generations.forPlayback(8, clock);
    assert.equal(diskHeld._sourceAutomationHold, true, 'Persistence failure allowed an exhausted cyclic replay');
    assert.deepEqual(await state(8), oldState, 'A failed clock commit partially advanced durable cursors');
    channels.channelDB.saveChannel = diskSave;
    restart();
    const retried = await generations.tick(8, clock);
    assert.equal(retried.programs[0].ratingKey, '48');
    assert.equal(retried._sourceAutomation.airedState.sources[SOURCE.id].seen.length, 47);

    const concurrent = await activate(9);
    unavailable = true;
    clock = concurrent._sourceAutomation.active.end + DAY;
    const results = await Promise.all(Array.from({ length: 6 }, (_, index) =>
        index % 2 ? generations.forPlayback(9, clock) : generations.tick(9, clock)));
    assert(results.every(result => result._sourceAutomationHold));
    assert.equal((await state(9)).airedState.sources[SOURCE.id].seen.length, 47);
    assert.equal(new Set((await state(9)).airedState.sources[SOURCE.id].seen).size, 47);
    unavailable = false;

    const last = await activate(10);
    clock = last._sourceAutomation.active.entries[0].end;
    const beforeDelete = await snapshot(10);
    await channels.deleteChannel(10);
    const versions = await channels.recovery.versions(beforeDelete.id);
    const oldest = await channels.recovery.version(beforeDelete.id, versions.versions.at(-1).revision);
    await channels.saveChannel(10, oldest, { expected: { instance: beforeDelete.instance,
        id: null, revision: null, recoveryId: beforeDelete.id } });
    assert.deepEqual((await state(10)).airedState.sources[SOURCE.id].seen, ['item-1'],
        'Deleted-channel restoration lost clock progress settled at deletion');

    // A background wait must not swallow a later viewer's request to resume.
    await activate(11, { onDemand: true });
    clock += MINUTE;
    await channels.saveChannel(11, demand.pauseOnDemandChannel((await snapshot(11)).channel, clock), { ignoreOnDemand: true });
    const asleep = generations.tick(11, clock);
    const awake = generations.forPlayback(11, clock + MINUTE);
    assert.equal((await asleep).onDemand.paused, true);
    assert.equal((await awake).onDemand.paused, false);
    assert.equal((await state(11)).airedState.sources[SOURCE.id], undefined);

    const finalTail = await activate(12, { startTime: '2026-01-01T23:30:00Z' });
    const finalGeneration = finalTail._sourceAutomation.active, lastIndex = finalGeneration.entries.length - 1;
    const lastEntry = finalGeneration.entries[lastIndex], lastRef = finalTail.programs[lastIndex]._sourceRef;
    assert.equal(lastEntry.kind, 'media');
    cache.recordPlayback({ update() {} }, 12, lastEntry.start + 15000, {
        duration: lastEntry.duration, start: 0, streamDuration: lastEntry.duration, _sourceRef: lastRef, redirectChannels: [],
    });
    cache.recordPlayback({ update() {} }, 12, lastEntry.start + 20000, {
        duration: lastEntry.duration, start: 0, streamDuration: lastEntry.duration - 15000, _sourceRef: lastRef, redirectChannels: [],
    });
    clock = finalGeneration.end + 12000;
    assert.equal(cache.getCurrentLineupItem(12, clock, { exactBoundaries: true }), null);
    const waitingTail = await generations.forPlayback(12, clock);
    assert.equal(waitingTail._sourceAutomationHold, true, 'An uncached reader restarted old content while another viewer finished its tail');
    assert.equal((await state(12)).airedState.sources[SOURCE.id].seen.length, 47);
    const afterTail = await tick(12, finalGeneration.end + 15000);
    assert.equal(afterTail.programs[0].ratingKey, '49');

    const flex = await activate(13);
    clock = flex._sourceAutomation.active.end - 3000;
    await flexRoute(channels, programming, clock);
    assert.equal((await state(13)).active.id, flex._sourceAutomation.active.id,
        'The video route advanced its clock into the future to skip the last Flex seconds');

    const changingMode = await activate(14);
    clock = changingMode._sourceAutomation.active.entries[0].end;
    const modeEdit = await snapshot(14);
    await channels.saveChannel(14, { ...modeEdit.channel, onDemand: {
        isOnDemand: true, paused: true, playedOffset: 0, firstProgramModulo: 0, modulo: 1,
    } }, { expected: modeEdit });
    assert.equal((await state(14)).active.detached, true, 'A mode edit kept the wrong clock-accounting owner');
    await tick(14, clock + 10 * DAY);
    assert.deepEqual((await state(14)).airedState.sources[SOURCE.id].seen, ['item-1']);
}

async function flexRoute(channels, programming, clock) {
    let player;
    const module = { exports: {} };
    class FrozenDate extends Date {
        constructor(...args) { super(...(args.length ? args : [clock])); }
        static now() { return clock; }
    }
    vm.runInNewContext(await fs.readFile(path.join(__dirname, '../src/video.js'), 'utf8'), {
        module, Date: FrozenDate, console: { log() {}, error() {} }, setTimeout,
        require(name) {
            if (name === './program-player') return class {
                constructor(context) { this.context = context; player = this; }
                async play() { return new EventEmitter(); }
                cleanUp() {}
            };
            if (name === './throttler') return () => false;
            if (name === './ffmpeg' || name === './ffmpegText') return class {};
            if (name.startsWith('./')) return require(path.join(__dirname, '../src', name));
            return require(name);
        },
    });
    const router = module.exports.router(channels, { getFillersFromChannel: async () => [] },
        { 'ffmpeg-settings': { find: () => [{ ffmpegPath: process.execPath }] } }, programming, {
            peekChannel() {}, registerChannelActive() {}, registerChannelStopped() {},
        }, { update() {} });
    const route = router.stack.find(layer => layer.route && layer.route.path === '/stream').route.stack[0].handle;
    const response = new EventEmitter();
    response.writeHead = () => {};
    response.end = () => {};
    await route({ query: { channel: '13', session: '13' } }, response);
    assert.equal(player.context.lineupItem.type, 'offline');
    assert.equal(player.context.lineupItem.streamDuration, 3000);
    response.emit('close');
}

async function calendarModes() {
    const dates = calendar('America/New_York');
    for (const [date, hours] of [[{ year: 2026, month: 3, day: 8 }, 23], [{ year: 2026, month: 11, day: 1 }, 25]]) {
        for (const mode of ['time-slots', 'random-slots']) {
            const start = dates.startOfDay(date), end = dates.nextDay(start);
            assert.equal(end - start, hours * 3600000);
            const recipe = { ...RECIPE, revision: 'synthetic-recipe', timeZone: 'America/New_York', mode,
                slots: mode === 'time-slots' ? [{ minute: 90, sources: [SOURCE.id] }, { minute: 150, sources: [SOURCE.id] }] :
                    [{ durationMs: MINUTE, weight: 1, sources: [SOURCE.id] }, { durationMs: 60 * MINUTE, weight: 2, sources: [SOURCE.id] }] };
            const initial = { mixIndex: 0, drawIndex: 0, sources: { [SOURCE.id]: { seen: [], repeatSeen: [], cycle: 0 } } };
            const candidate = await plan({ recipe, sources: [SOURCE], state: initial, start, end,
                versions: { channel: 'synthetic-revision', channelId: 'synthetic-channel', instance: 'synthetic-instance' } });
            const programs = candidate.entries.map((entry, index) => ({ duration: entry.duration,
                ...(entry.kind === 'media' ? { key: entry.media.key } : { isOffline: true }),
                _sourceRef: { channelId: 'synthetic-channel', generation: 'synthetic-generation', entry: index } }));
            const channel = { number: 100, _channelId: 'synthetic-channel', startTime: new Date(start).toISOString(), programs,
                onDemand: { isOnDemand: false }, _sourceAutomation: { version: 1, enabled: true, airedState: clone(initial),
                    active: { id: 'synthetic-generation', entries: candidate.entries, accounting: 'clock', startedAt: start, end,
                        clockIndex: 0, completed: [], lastCompleted: -1, programHash: airing.programHash(programs) } } };
            assert.equal(airing.settle(channel, end + DAY, null), true);
            assert.deepEqual(channel._sourceAutomation.airedState, candidate.reservedState,
                `${hours}-hour ${mode} saved generation lost media or Flex mixing checkpoints`);
        }
    }
}

function scale() {
    const count = 10000, start = NOW;
    const entries = Array.from({ length: count }, (_, index) => ({
        kind: 'media', sourceId: 'synthetic', itemId: `item-${index}`, phase: 'new', cycle: 0,
        start: start + index * 1000, end: start + (index + 1) * 1000, duration: 1000,
        mixIndexAfter: 0, drawIndexAfter: index + 1,
    }));
    const programs = entries.map((entry, index) => ({ duration: entry.duration, key: `/library/metadata/${index}`,
        _sourceRef: { channelId: 'synthetic-channel', generation: 'synthetic-generation', entry: index } }));
    const channel = { number: 100, _channelId: 'synthetic-channel', startTime: new Date(start).toISOString(), programs,
        onDemand: { isOnDemand: false }, _sourceAutomation: { version: 1, enabled: true,
            airedState: { sources: {}, mixIndex: 0, drawIndex: 0 }, airedRevision: 'initial',
            active: { id: 'synthetic-generation', accounting: 'clock', entries, startedAt: start, end: start + count * 1000,
                programHash: airing.programHash(programs), clockIndex: 0, completed: [], lastCompleted: -1 } } };
    const began = Date.now();
    assert.equal(airing.settle(channel, start + 10000 * DAY, null), true);
    assert.equal(channel._sourceAutomation.airedState.sources.synthetic.seen.length, count);
    assert.equal(channel._sourceAutomation.airedState.drawIndex, count);
    assert.equal(channel._sourceAutomation.active.clockIndex, count);
    const revision = channel._sourceAutomation.airedRevision;
    assert.equal(airing.settle(channel, start + 20000 * DAY, null), false);
    assert.equal(channel._sourceAutomation.airedRevision, revision);
    console.log(`Synthetic ${count}-entry offline catch-up: ${Date.now() - began} ms; bounded to one saved generation`);
    const broken = clone(channel);
    broken._sourceAutomation.active.entries[0].end++;
    assert.equal(airing.settle(broken, start + 30000 * DAY, null), false, 'Malformed ownership was used to invent progress');
}

(async () => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-airing-clock-'));
    try {
        await run(folder);
        await calendarModes();
        scale();
        console.log('Scheduled clock, finite offline catch-up, playback leases, on-demand isolation and exhausted-reader guards passed');
    } finally { cache.clear(); await fs.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
