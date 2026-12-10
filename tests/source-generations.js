const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const ChannelDB = require('../src/dao/channel-db');
const ChannelService = require('../src/services/channel-service');
const OnDemandService = require('../src/services/on-demand-service');
const ProgrammingService = require('../src/services/programming-service');
const { SourceGenerations } = require('../src/services/source-generations');
const { PlexSourceDiscovery } = require('../src/services/plex-source-discovery');
const helper = require('../src/helperFuncs');
const cache = require('../src/channel-cache');

const clone = value => JSON.parse(JSON.stringify(value));
const MINUTE = 60000, DURATION = 30 * MINUTE;
const NOW = Date.parse('2026-01-01T23:50:00Z');
const COMPLETION = { onDemand: { isOnDemand: true, paused: false, playedOffset: 0, firstProgramModulo: 0, modulo: 1 } };
const CONNECTION = { _id: 'connection-one', _sourceAccessId: 'grant-one', name: 'Synthetic server',
    uri: 'http://127.0.0.1:32400', accessToken: 'synthetic-not-a-credential' };
const media = id => ({ id: `item-${id}`, ratingKey: String(id), key: `/library/metadata/${id}`,
    title: `Synthetic episode ${id}`, type: 'episode', duration: DURATION, season: 1, episode: id, showTitle: 'Synthetic show' });
const SOURCE = { id: 'source-one', revision: 'source-revision-one', connectionId: CONNECTION._id,
    accessId: CONNECTION._sourceAccessId, initialized: true, machineIdentifier: 'synthetic-machine', paused: false,
    queue: [media(1), media(2), media(3)], seeded: [], catalog: ['item-1', 'item-2', 'item-3'] };
const RECIPE = { version: 1, seed: 'synthetic-seed', timeZone: 'UTC', mode: 'continuous', mix: 'round-robin',
    sources: [{ id: SOURCE.id, order: 'episode', exhausted: 'repeat', weight: 1 }] };
const fixture = number => ({
    number, name: 'Synthetic generation fixture', startTime: '2026-01-01T23:40:00Z',
    programs: [90, 91].map(id => ({ ...media(id), serverKey: CONNECTION.name, plexFile: `/library/parts/${id}/file.mp4` })),
    fallback: [], onDemand: { isOnDemand: false }, transcoding: { targetResolution: '1920x1080' },
});
const identity = () => ({ status: 200, data: { MediaContainer: { machineIdentifier: 'synthetic-machine' } } });
const metadata = id => ({ status: 200, data: { MediaContainer: { Metadata: [{
    ratingKey: String(id), type: 'episode', duration: DURATION, summary: 'Synthetic description',
    Media: [{ Part: [{ key: `/library/parts/${id}/file.mp4`, file: `C:\\synthetic\\${id}.mp4` }] }],
}] } } });

async function run(folder) {
    let channels = new ChannelService(new ChannelDB(folder), { now: () => NOW });
    let demand = new OnDemandService(channels), connection = clone(CONNECTION), resolveCalls = 0;
    let beforeResolve = async () => {};
    const provider = new PlexSourceDiscovery({ request: async config => {
        assert(!config.url.includes(CONNECTION.accessToken));
        assert.equal(config.headers['X-Plex-Token'], CONNECTION.accessToken);
        assert.equal(config.maxRedirects, 0);
        const pathname = new URL(config.url).pathname;
        if (pathname === '/') return identity();
        resolveCalls++;
        await beforeResolve();
        return metadata(pathname.split('/').at(-1));
    } });
    const make = () => new SourceGenerations({ channelService: channels, onDemandService: demand,
        resolveConnection: async id => id === connection?._id ? clone(connection) : null, provider });
    let generations = make(), programming = new ProgrammingService(demand, generations);
    const snapshot = number => channels.recovery.snapshot(number);
    const setup = async (number, override = {}) => {
        cache.clear();
        await channels.saveChannel(number, { ...fixture(number), ...override });
        if (override.onDemand) {
            const saved = (await snapshot(number)).channel;
            await channels.saveChannel(number, { ...saved, onDemand: clone(override.onDemand) }, { ignoreOnDemand: true });
        }
        await channels.updateSourceState(number, () => ({ version: 1, sources: [clone(SOURCE)] }));
        await generations.configure(number, RECIPE, { expected: await snapshot(number), horizonDays: 1 });
    };

    await channels.saveChannel(1, fixture(1));
    const manual = (await snapshot(1)).channel;
    assert.deepEqual(await programming.prepareChannel(NOW, manual), manual);
    assert.equal(resolveCalls, 0, 'Manual channels must not discover or hydrate media');
    await assert.rejects(generations.configure(1, RECIPE), { code: 'GENERATION_REVISION_REQUIRED' });
    await setup(7, COMPLETION);
    const initial = await snapshot(7);
    let updates = [];
    channels.on('channel-update', event => updates.push(event));
    const pending = await generations.prepare(7, NOW);
    assert.equal(pending.start, Date.parse('2026-01-02T00:10:00Z'));
    assert.equal(resolveCalls, 3, 'Repeated media must hydrate only once per canonical source item');
    let saved = await snapshot(7);
    assert.deepEqual(saved.channel.programs, initial.channel.programs);
    assert.deepEqual(saved.channel.onDemand, initial.channel.onDemand);
    assert.equal(saved.channel.startTime, initial.channel.startTime);
    assert.equal(saved.revision, initial.revision, 'Staging is metadata, not a configuration edit');
    assert.equal(updates.length, 0, 'Staging must not stop players or refresh the guide');
    assert.deepEqual(saved.channel._sourceAutomation.airedState, initial.channel._sourceAutomation.airedState);
    assert(!JSON.stringify(pending).includes(CONNECTION.accessToken));
    assert(!JSON.stringify(pending).includes(CONNECTION.uri));
    assert(pending.programs.every(item => !item._sourceRef || item._sourceRef.channelId === saved.id));

    const forged = clone(saved.channel);
    forged._sourceAutomation = { version: 1, enabled: false };
    await channels.saveChannel(7, forged, { ignoreOnDemand: true });
    assert.deepEqual((await snapshot(7)).channel._sourceAutomation, saved.channel._sourceAutomation);
    assert.equal((await snapshot(7)).revision, saved.revision);
    channels = new ChannelService(new ChannelDB(folder), { now: () => NOW });
    demand = new OnDemandService(channels);
    generations = make();
    programming = new ProgrammingService(demand, generations);
    assert.deepEqual((await snapshot(7)).channel._sourceAutomation.pending, pending, 'Pending generation did not survive restart');
    updates = [];
    channels.on('channel-update', event => updates.push(event));

    const nearEnd = pending.start - 3000;
    let playing = await programming.prepareChannel(nearEnd, (await snapshot(7)).channel);
    assert.equal(programming.getCurrentProgramAndTimeElapsed(nearEnd, playing).program.ratingKey, '90',
        'The legacy near-end SLACK jump must not start another protected old program');
    assert.equal(helper.getCurrentProgramAndTimeElapsed(nearEnd, { ...playing, _sourceAutomation: undefined }).program.ratingKey, '91',
        'Manual scheduling must retain its old SLACK behavior');
    const raw = { title: 'Held old item', duration: DURATION, start: 0, streamDuration: DURATION,
        redirectChannels: [], upperBounds: [] };
    cache.recordPlayback({ update() {} }, 7, pending.start - DURATION + 5000, raw);
    assert.equal(cache.getPlaybackDeadline(7), pending.start + 5000);
    assert.equal(cache.getCurrentLineupItem(7, pending.start), null);
    assert(cache.getCurrentLineupItem(7, pending.start, { exactBoundaries: true }));
    playing = await programming.prepareChannel(pending.start, (await snapshot(7)).channel);
    assert.deepEqual(playing.programs, initial.channel.programs, 'An actual cached stream still owns the handoff tail');
    const actualStart = pending.start + 5000;
    const viewers = await Promise.all(Array.from({ length: 5 }, () =>
        programming.prepareChannel(actualStart, clone(playing))));
    assert(viewers.every(channel => channel.startTime === new Date(actualStart).toISOString()));
    assert(viewers.every(channel => channel.programs[0].ratingKey === '1'), 'A delayed handoff skipped the first unaired item');
    saved = await snapshot(7);
    assert.notEqual(saved.revision, initial.revision);
    assert.deepEqual(saved.channel.transcoding, initial.channel.transcoding);
    assert.equal(updates.length, 1, 'Multiple viewers activated more than one generation');
    assert.equal(updates[0].ignoreOnDemand, true);
    assert.equal(updates[0].preservePlayback, true);
    assert.deepEqual(saved.channel._sourceAutomation.airedState.sources, {}, 'Activation must not mark reservations aired');
    await assert.rejects(channels.saveChannel(7, initial.channel, { ignoreOnDemand: true }), { code: 'CHANNEL_CONFLICT' });

    const currentProgram = programming.getCurrentProgramAndTimeElapsed(actualStart, saved.channel);
    const lineup = helper.createLineup({}, currentProgram, saved.channel, [], false)[0];
    assert.equal(lineup._sourceRef.generation, saved.channel._sourceAutomation.active.id);
    await programming.finishPlayback(7, lineup, { successful: false });
    await programming.finishPlayback(7, { ...lineup, streamDuration: 1000 }, { successful: true });
    await programming.finishPlayback(7, lineup, undefined);
    await programming.finishPlayback(7, lineup, { successful: 'false' });
    assert.deepEqual((await snapshot(7)).channel._sourceAutomation.airedState.sources, {});
    await Promise.all(Array.from({ length: 5 }, () => programming.finishPlayback(7, lineup, { successful: true })));
    let aired = (await snapshot(7)).channel._sourceAutomation;
    assert.deepEqual(aired.airedState.sources[SOURCE.id].seen, ['item-1']);
    assert.deepEqual(aired.active.completed, [0]);
    const airedRevision = aired.airedRevision;
    await programming.finishPlayback(7, lineup, { successful: true });
    assert.equal((await snapshot(7)).channel._sourceAutomation.airedRevision, airedRevision, 'A duplicate completion changed the aired cursor');
    await generations.complete(7, { ...lineup._sourceRef, generation: 'abandoned-generation' }, { successful: true, reachedEnd: true });
    assert.equal((await snapshot(7)).channel._sourceAutomation.airedRevision, airedRevision);

    await setup(8);
    let release, entered;
    const enteredGate = new Promise(resolve => { entered = resolve; });
    const releaseGate = new Promise(resolve => { release = resolve; });
    beforeResolve = async () => { entered(); await releaseGate; };
    const staging = generations.prepare(8, NOW);
    await enteredGate;
    const editing = await snapshot(8);
    await channels.saveChannel(8, { ...editing.channel, name: 'Concurrent intentional edit' }, { expected: editing });
    beforeResolve = async () => {};
    release();
    await assert.rejects(staging, { code: 'GENERATION_STALE' });
    assert.equal((await snapshot(8)).channel.name, 'Concurrent intentional edit');
    assert.equal((await snapshot(8)).channel._sourceAutomation.pending.needsRegeneration, true);
    await generations.prepare(8, NOW + 12 * MINUTE);
    const beforeAutoRebase = await snapshot(8);
    await channels.saveChannel(8, { ...beforeAutoRebase.channel, name: 'Ordinary future edit' }, { expected: beforeAutoRebase });
    await programming.prepareChannel(NOW + 13 * MINUTE, (await snapshot(8)).channel);
    assert.equal((await snapshot(8)).channel._sourceAutomation.enabled, true);
    assert.notEqual((await snapshot(8)).channel._sourceAutomation.pending.id, beforeAutoRebase.channel._sourceAutomation.pending.id);
    assert.equal((await snapshot(8)).channel._sourceAutomation.pending.notBefore, beforeAutoRebase.channel._sourceAutomation.pending.notBefore);

    for (const [number, offset, leadingFlex] of [[10, 0, false], [11, 12 * MINUTE, false], [12, 0, true]]) {
        const programs = fixture(number).programs;
        if (leadingFlex) programs.unshift({ isOffline: true, duration: 5 * MINUTE });
        await setup(number, { programs, onDemand: {
            isOnDemand: true, paused: true, playedOffset: offset, firstProgramModulo: 0, modulo: 5 * MINUTE,
        } });
        // Initial Save runs the real on-demand fixup; explicitly persist a real saved offset.
        const paused = (await snapshot(number)).channel;
        paused.onDemand.playedOffset = offset;
        await channels.saveChannel(number, paused, { ignoreOnDemand: true });
        const waiting = await generations.prepare(number, NOW);
        assert.equal(waiting.waitingForResume, true);
        assert.equal(waiting.start, null);
        const beforeResume = await snapshot(number);
        assert.equal((await generations.activateDue(number, NOW + 2 * 86400000)).onDemand.paused, true);
        assert.equal((await snapshot(number)).channel.onDemand.playedOffset, offset);
        const resumeAt = Date.parse('2026-01-03T08:01:00Z');
        const expectedResume = demand.resumeOnDemandChannel(resumeAt, beforeResume.channel);
        const resumed = await programming.prepareChannel(resumeAt, beforeResume.channel);
        assert.equal(resumed.startTime, expectedResume.startTime);
        assert.deepEqual(resumed.programs, expectedResume.programs);
        assert.equal(resumed.onDemand.playedOffset, expectedResume.onDemand.playedOffset);
        const staged = resumed._sourceAutomation.pending;
        const finishAt = Date.parse(expectedResume.startTime) + expectedResume.programs[0].duration;
        assert.equal(staged.notBefore, waiting.notBefore, 'Resume moved the approved boundary to tomorrow');
        assert.equal(staged.start, finishAt);
        const stillOld = await programming.prepareChannel(finishAt - 3000, (await snapshot(number)).channel);
        assert.equal(programming.getCurrentProgramAndTimeElapsed(finishAt - 3000, stillOld).program.ratingKey, '90');
        const switched = await programming.prepareChannel(finishAt, (await snapshot(number)).channel);
        assert.equal(switched.programs[0].ratingKey, '1');
        assert.equal(switched.onDemand.playedOffset, 0);
        assert.deepEqual(switched._sourceAutomation.airedState.sources, {});
    }

    await setup(20);
    const retained = await snapshot(20);
    connection._sourceAccessId = 'different-grant';
    await assert.rejects(generations.prepare(20, NOW), { code: 'GENERATION_AUTHORIZATION' });
    assert.deepEqual((await snapshot(20)).channel.programs, retained.channel.programs);
    assert.equal((await snapshot(20)).channel._sourceAutomation.pending.needsRegeneration, true);
    connection = clone(CONNECTION);
    const staged = await generations.prepare(20, NOW);
    connection._sourceAccessId = 'another-grant';
    const refused = await programming.prepareChannel(staged.start, (await snapshot(20)).channel);
    assert.deepEqual(refused.programs, retained.channel.programs);
    assert.equal(refused._sourceAutomation.lastError.code, 'GENERATION_AUTHORIZATION');
    connection = clone(CONNECTION);

    await setup(21);
    const diskSave = channels.channelDB.saveChannel.bind(channels.channelDB);
    channels.channelDB.saveChannel = async () => { throw new Error('Synthetic disk refusal'); };
    await assert.rejects(generations.prepare(21, NOW), /Synthetic disk refusal/);
    channels.channelDB.saveChannel = diskSave;
    assert.equal((await snapshot(21)).channel._sourceAutomation.pending, null);
    await generations.prepare(21, NOW);
    await generations.configure(21, null, { expected: await snapshot(21), enabled: false });
    const disabled = await snapshot(21);
    await assert.rejects(generations.prepare(21, NOW), { code: 'GENERATION_DISABLED' });
    assert.deepEqual(await programming.prepareChannel(NOW + 86400000, disabled.channel), disabled.channel);
    const retainedAutomation = disabled.channel._sourceAutomation;
    await channels.deleteChannel(21);
    const deleted = channels.recovery.record(disabled.id);
    const restored = await channels.recovery.version(disabled.id, deleted.versions[0].revision);
    await channels.saveChannel(21, restored, { expected: {
        instance: disabled.instance, id: null, revision: null, recoveryId: disabled.id,
    } });
    assert.deepEqual((await snapshot(21)).channel._sourceAutomation, retainedAutomation);
    await channels.deleteChannel(21);
    await channels.saveChannel(21, fixture(21));
    assert.equal((await snapshot(21)).channel._sourceAutomation, undefined, 'Channel number reuse inherited automation');

    const beforeDelete = await snapshot(7);
    await channels.deleteChannel(7);
    const history = await channels.recovery.versions(beforeDelete.id);
    const old = await channels.recovery.version(beforeDelete.id, history.versions.at(-1).revision);
    await channels.saveChannel(7, old, { expected: {
        instance: beforeDelete.instance, id: null, revision: null, recoveryId: beforeDelete.id,
    } });
    assert.deepEqual((await snapshot(7)).channel._sourceAutomation, beforeDelete.channel._sourceAutomation,
        'Deleted-channel restoration rolled back runtime-only successful-airing state');

    await setup(30, COMPLETION);
    await setup(31, COMPLETION);
    const p30 = await generations.prepare(30, NOW);
    await generations.prepare(31, NOW);
    await streamRouteTests(channels, programming, p30.start, snapshot);

    await setup(40, COMPLETION);
    const staged40 = await generations.prepare(40, NOW);
    const active40 = await programming.prepareChannel(staged40.start, (await snapshot(40)).channel);
    let releaseAiring, enteredAiring;
    const airingEntered = new Promise(resolve => { enteredAiring = resolve; });
    const airingGate = new Promise(resolve => { releaseAiring = resolve; });
    beforeResolve = async () => { enteredAiring(); await airingGate; };
    const beforeAckPlan = generations.prepare(40, staged40.start + MINUTE);
    await airingEntered;
    await generations.complete(40, active40.programs[0]._sourceRef, { successful: true, reachedEnd: true });
    beforeResolve = async () => {};
    releaseAiring();
    await assert.rejects(beforeAckPlan, { code: 'GENERATION_STALE' });
    assert.deepEqual((await snapshot(40)).channel._sourceAutomation.airedState.sources[SOURCE.id].seen, ['item-1']);
    const regenerated = await generations.prepare(40, staged40.start + MINUTE);
    assert.equal(regenerated.candidate.entries.find(entry => entry.phase === 'new').itemId, 'item-2',
        'Regeneration replayed a newly completed item');
    const boundaryBeforeRecipeEdit = regenerated.notBefore;
    await generations.configure(40, { ...RECIPE, seed: 'updated-seed' }, { expected: await snapshot(40), horizonDays: 1 });
    assert.equal((await snapshot(40)).channel._sourceAutomation.pending.notBefore, boundaryBeforeRecipeEdit);

    await setup(41);
    const pending41 = await generations.prepare(41, NOW);
    const rename41 = await snapshot(41);
    await channels.saveChannel(42, { ...rename41.channel, number: 42, _originalChannelNumber: 41 },
        { expected: rename41, allowRenumber: true, atomicRenumber: true });
    const renumbered = await programming.prepareChannel(pending41.start, (await snapshot(42)).channel);
    assert.equal(renumbered.number, 42);
    assert.equal(renumbered.programs[0].ratingKey, '1');
    assert.equal(renumbered.programs[0]._sourceRef.channelId, rename41.id);

    await setup(43);
    const sourceFile = path.join(__dirname, '../src/services/source-generations.js');
    const limitedModule = new Module(sourceFile, module);
    limitedModule.filename = sourceFile;
    limitedModule.paths = Module._nodeModulePaths(path.dirname(sourceFile));
    limitedModule._compile((await fs.readFile(sourceFile, 'utf8')).replace('16 * 1024 * 1024', '4096'), sourceFile);
    const limited = new limitedModule.exports.SourceGenerations({ channelService: channels, onDemandService: demand,
        resolveConnection: async () => clone(CONNECTION), provider });
    const beforeBudget = await snapshot(43);
    await assert.rejects(limited.prepare(43, NOW), { code: 'GENERATION_STORAGE_LIMIT' });
    assert.deepEqual((await snapshot(43)).channel.programs, beforeBudget.channel.programs);
    assert.deepEqual((await snapshot(43)).channel._sourceAutomation.airedState, beforeBudget.channel._sourceAutomation.airedState);
    assert.equal((await snapshot(43)).channel._sourceAutomation.pending.needsRegeneration, true);

    await setup(44);
    const shortSource = clone(SOURCE);
    shortSource.queue = Array.from({ length: 1001 }, (_, index) => ({ ...media(index + 1), duration: MINUTE }));
    shortSource.catalog = shortSource.queue.map(item => item.id);
    await channels.updateSourceState(44, () => ({ version: 1, sources: [shortSource] }));
    const callsBeforeLimit = resolveCalls;
    await assert.rejects(generations.prepare(44, NOW), { code: 'GENERATION_MEDIA_LIMIT' });
    assert.equal(resolveCalls, callsBeforeLimit, 'The unique-hydration guard ran after network resolution');

    await setup(45, { onDemand: { isOnDemand: true, paused: true, playedOffset: 0, firstProgramModulo: 0, modulo: 1 } });
    const first45 = await snapshot(45);
    await channels.saveChannel(45, demand.resumeOnDemandChannel(NOW, first45.channel), { ignoreOnDemand: true });
    let enterPause, releasePause;
    const pauseEntered = new Promise(resolve => { enterPause = resolve; });
    const pauseGate = new Promise(resolve => { releasePause = resolve; });
    beforeResolve = async () => { enterPause(); await pauseGate; };
    const pausingPlan = generations.prepare(45, NOW);
    await pauseEntered;
    const beforePause = await snapshot(45);
    const paused45 = demand.pauseOnDemandChannel(beforePause.channel, NOW + MINUTE);
    await channels.saveChannel(45, paused45, { ignoreOnDemand: true });
    beforeResolve = async () => {};
    releasePause();
    assert.equal((await snapshot(45)).revision, beforePause.revision);
    await assert.rejects(pausingPlan, { code: 'GENERATION_STALE' });
    assert.equal((await snapshot(45)).channel.onDemand.paused, true);
    assert.equal((await snapshot(45)).channel.onDemand.playedOffset, paused45.onDemand.playedOffset);

    await setup(46);
    const staged46 = await generations.prepare(46, NOW);
    channels.recovery.apply = async () => { throw new Error('Synthetic restart after activation journal'); };
    await assert.rejects(generations.activateDue(46, staged46.start), /Synthetic restart after activation journal/);
    channels = new ChannelService(new ChannelDB(folder), { now: () => NOW });
    demand = new OnDemandService(channels);
    generations = make();
    programming = new ProgrammingService(demand, generations);
    const rolledForward = await snapshot(46);
    assert.deepEqual(rolledForward.channel.programs, staged46.programs);
    assert.equal(rolledForward.channel._sourceAutomation.active.id, staged46.id);
    assert.equal(rolledForward.channel._sourceAutomation.pending, null);
    assert.deepEqual(rolledForward.channel._sourceAutomation.airedState.sources, {},
        'Journal recovery treated activated reservations as aired media');

    await setup(47, COMPLETION);
    const staged47 = await generations.prepare(47, NOW);
    const active47 = await programming.prepareChannel(staged47.start, (await snapshot(47)).channel);
    const repeatedEntry = active47._sourceAutomation.active.entries.findIndex(entry => entry.phase === 'repeat' && entry.itemId === 'item-1');
    await generations.complete(47, active47.programs[repeatedEntry]._sourceRef, { successful: true, reachedEnd: true });
    const repeatAired = (await snapshot(47)).channel._sourceAutomation;
    assert.deepEqual(repeatAired.airedState.sources[SOURCE.id].seen, ['item-1'],
        'A successful later repeat must consume an earlier failed new reservation for the same item');
    const afterRepeat = await generations.prepare(47, staged47.start + MINUTE);
    assert.equal(afterRepeat.candidate.entries.find(entry => entry.phase === 'new').itemId, 'item-2');
}

async function streamRouteTests(channels, programming, clock, snapshot) {
    const players = [], module = { exports: {} };
    class FrozenDate extends Date {
        constructor(...args) { super(...(args.length ? args : [clock])); }
        static now() { return clock; }
    }
    vm.runInNewContext(await fs.readFile(path.join(__dirname, '../src/video.js'), 'utf8'), {
        module, Date: FrozenDate, console: { log() {}, error() {} }, setTimeout,
        require(name) {
            if (name === './program-player') return class {
                constructor(context) { this.context = context; this.stream = new EventEmitter(); players.push(this); }
                async play() { return this.stream; }
                cleanUp() { this.stopped = true; }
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
    const open = async (number, extra = {}) => {
        const response = new EventEmitter();
        response.writeHead = () => {};
        response.end = () => { response.emit('finished'); };
        response.finished = new Promise(resolve => response.once('finished', resolve));
        await route({ query: { channel: String(number), session: '1', ...extra } }, response);
        return { response, player: players.at(-1) };
    };
    const a = await open(30), b = await open(31);
    assert.notEqual(a.player.context.lineupItem._sourceRef.generation, b.player.context.lineupItem._sourceRef.generation);
    channels.emit('channel-update', { channelNumber: 30, ignoreOnDemand: true, preservePlayback: true });
    assert(!a.player.stopped && !b.player.stopped);
    a.player.stream.emit('end', { successful: true });
    await a.response.finished;
    assert.deepEqual((await snapshot(30)).channel._sourceAutomation.active.completed, [0],
        'The actual stream route acknowledged another concurrent reader instead of its own media');
    b.response.emit('close');
    await b.response.finished;
    b.player.stream.emit('end', { successful: true });
    assert.deepEqual((await snapshot(31)).channel._sourceAutomation.active.completed, [],
        'Closing a client consumed an unaired program');
    const loadingState = await snapshot(31);
    const loading = await open(31, { first: '0' });
    assert.equal(loading.player.context.lineupItem.type, 'loading');
    loading.player.stream.emit('end', { successful: true });
    await loading.response.finished;
    assert.deepEqual((await snapshot(31)).channel._sourceAutomation, loadingState.channel._sourceAutomation,
        'A loading screen prepared, activated or consumed followed-source programming');
    await channels.saveChannel(60, {
        number: 60, name: 'Filler decision fixture', startTime: new Date(clock - 5000).toISOString(),
        programs: [{ isOffline: true, duration: 60_000 }, { title: 'After Flex', duration: 60_000 }],
        fallback: [], offlineMode: 'pic',
    });
    const loadingFlex = await open(60, { first: '0' });
    loadingFlex.player.stream.emit('end', { successful: true });
    await loadingFlex.response.finished;
    assert.equal((await channels.getFillerDecision(60)).decision, null);
    const flex = await open(60);
    assert.equal(flex.player.context.lineupItem.type, 'offline');
    const decision = (await channels.getFillerDecision(60)).decision;
    assert.equal(decision.outcome, 'fallback-picture');
    assert.equal(decision.windowMs, 55_000);
    flex.player.stream.emit('end', { successful: false });
    await flex.response.finished;
    const cachedFlex = await open(60);
    assert.equal((await channels.getFillerDecision(60)).decision, decision, 'A cached lineup recorded a second decision');
    cachedFlex.player.stream.emit('end', { successful: false });
    await cachedFlex.response.finished;
    assert.equal(channels.listenerCount('channel-update'), 1, 'Stream cleanup leaked playback-update listeners');
}

async function hydrationTests() {
    let mode = 'ready';
    const provider = new PlexSourceDiscovery({ request: async config => {
        if (new URL(config.url).pathname === '/') return mode === 'machine' ?
            { ...identity(), data: { MediaContainer: { machineIdentifier: 'different-machine' } } } : identity();
        if (mode === 'auth') return { status: 403 };
        if (mode === 'redirect') return { status: 302 };
        const response = metadata(1), meta = response.data.MediaContainer.Metadata[0];
        if (mode === 'duration') meta.duration++;
        if (mode === 'parts') meta.Media[0].Part.push({ key: '/library/parts/second/file.mp4' });
        if (mode === 'token') meta.Media[0].Part[0].key += '?X-Plex-Token=synthetic';
        return response;
    } });
    assert.equal((await provider.resolve(media(1), SOURCE, CONNECTION)).plexFile, '/library/parts/1/file.mp4');
    for (const [scenario, code] of [['machine', 'SOURCE_CONNECTION_CHANGED'], ['auth', 'SOURCE_AUTHORIZATION'],
        ['redirect', 'SOURCE_UNAVAILABLE'], ['duration', 'SOURCE_METADATA_CHANGED'],
        ['parts', 'SOURCE_UNSUPPORTED_MEDIA'], ['token', 'SOURCE_INVALID_RESPONSE']]) {
        mode = scenario;
        await assert.rejects(provider.resolve(media(1), SOURCE, CONNECTION), { code });
    }
    mode = 'ready';
    await assert.rejects(provider.resolve(media(1), SOURCE, CONNECTION, { budget: { bytes: 16 * 1024 * 1024 } }),
        { code: 'SOURCE_SCAN_LIMIT' });
    const repeated = [media(1), { ...media(1), id: 'playlist-occurrence-two', title: 'Second occurrence label' }];
    const programs = await new SourceGenerations({ provider }).hydrate({
        entries: repeated.map(item => ({ kind: 'media', sourceId: SOURCE.id, duration: item.duration, media: item })),
    }, [SOURCE], new Map([[SOURCE.id, CONNECTION]]), 'synthetic-channel', 'synthetic-generation');
    assert.deepEqual(programs.map(item => item.title), repeated.map(item => item.title),
        'Metadata deduplication changed an intentional playlist occurrence from its exact preview');
}

async function playerTests() {
    const instances = [], selected = [];
    class FakeFFmpeg extends EventEmitter {
        constructor() { super(); instances.push(this); }
        setAudioOnly() {}
        async spawnStream() { return new PassThrough(); }
        async spawnError() { return new PassThrough(); }
        kill() {}
    }
    const module = { exports: {} };
    vm.runInNewContext(await fs.readFile(path.join(__dirname, '../src/plex-player.js'), 'utf8'), {
        module, console: { log() {}, error() {} },
        require(name) {
            if (name === './ffmpeg') return FakeFFmpeg;
            if (name === './helperFuncs') return {};
            if (name === './constants') return { SLACK: 9999 };
            if (name === './plexTranscoder') return class {
                constructor(client, server) { selected.push(server); }
                async getStream() { return { directPlay: true, streamUrl: 'synthetic', streamStats: {} }; }
                startUpdatingPlex() {}
                stopUpdatingPlex() {}
            };
            return require(name);
        },
    });
    const servers = [clone(CONNECTION), { ...CONNECTION, _id: 'privileged-same-name', _sourceAccessId: 'other-grant' }];
    const context = () => ({
        db: {
            'client-id': { find: () => [{ clientId: 'synthetic' }] },
            'plex-servers': { find: query => servers.filter(server => Object.entries(query).every(([key, value]) => server[key] === value)) },
            'plex-settings': { find: () => [{}] },
        },
        channel: {}, ffmpegSettings: {}, lineupItem: { serverKey: CONNECTION.name, duration: DURATION, start: 0,
            streamDuration: DURATION, _sourceRef: { connectionId: CONNECTION._id, accessId: CONNECTION._sourceAccessId } },
    });
    for (const broken of [false, true]) {
        const player = new module.exports(context());
        const stream = await player.play(new PassThrough());
        assert.equal(selected.at(-1)._id, CONNECTION._id);
        stream.on('error', () => {});
        const ended = new Promise(resolve => stream.once('end', resolve));
        if (broken) {
            const count = instances.length;
            instances.at(-1).emit('error', new Error('Synthetic decoder failure'));
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(instances.length, count + 1);
        }
        instances.at(-1).emit('end');
        assert.equal((await ended).successful, !broken, 'An error screen must not count as successfully aired media');
        player.cleanUp();
    }
    servers[0]._sourceAccessId = 'revoked';
    const revoked = new module.exports(context());
    await assert.rejects(revoked.play(new PassThrough()), /authorization has changed/);
    revoked.cleanUp();
    servers.shift();
    const missing = new module.exports(context());
    await assert.rejects(missing.play(new PassThrough()), /authorization has changed/);
    missing.cleanUp();
}

(async () => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-source-generations-'));
    try {
        await run(folder);
        await hydrationTests();
        await playerTests();
        console.log('Durable generation, real reader/cache boundaries, on-demand resume, hydration and successful-completion checks passed');
    } finally { cache.clear(); await fs.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
