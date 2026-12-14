const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { planHardBreaks, transitionOnDemandBreakClock, recoverScheduledBreakClock } = require('../src/services/hard-break-timeline');
const { HardBreakSchedule, projectHardBreaks } = require('../src/services/hard-break-schedule');
const { selectHardBreakItem, createHardBreakProgramItem } = require('../src/helperFuncs');
const channelCache = require('../src/channel-cache');
const ChannelDB = require('../src/dao/channel-db');
const ChannelService = require('../src/services/channel-service');

const start = Date.parse('2026-01-01T00:00:00Z');
const program = (from, duration, index, offset) => ({ kind: 'program', start: start + from, duration, index, offset });
const interruption = (from, duration) => ({ kind: 'break', start: start + from, duration });
const rules = {
    programs: [{ duration: 90000 }, { duration: 20000, isOffline: true }],
    wallClock: [{ minute: 1, duration: 80000 }, { minute: 2, duration: 10000 }],
    timeZone: 'UTC',
    elapsedContent: { interval: 60000, duration: 2000 },
};

const complete = planHardBreaks({ ...rules, start, end: start + 210000 });
assert.deepEqual(complete.segments, [
    program(0, 60000, 0, 0),
    interruption(60000, 80000),
    program(140000, 30000, 0, 60000),
    program(170000, 20000, 1, 0),
    program(190000, 20000, 0, 0),
]);
assert.deepEqual(complete.cursor, { index: 0, offset: 20000, content: 50000, breakRemaining: 0 });

const checkpoint = planHardBreaks({ ...rules, start, end: start + 90000 });
assert.deepEqual(checkpoint.cursor, { index: 0, offset: 60000, content: 0, breakRemaining: 50000 });
const resumed = planHardBreaks({ ...rules, start: start + 90000, end: start + 210000, cursor: checkpoint.cursor });
assert.deepEqual(resumed.segments, [interruption(90000, 50000), ...complete.segments.slice(2)]);
assert.deepEqual(resumed.cursor, complete.cursor);

const finiteRules = { ...rules, finite: true };
const finiteBeforeEnd = planHardBreaks({ ...finiteRules, start, end: start + 139999 });
assert.deepEqual(finiteBeforeEnd.cursor, { index: 0, offset: 60000, content: 0, breakRemaining: 1 });
const finite = planHardBreaks({ ...finiteRules, start, end: start + 210000 });
const hold = (from, duration) => ({ kind: 'hold', start: start + from, duration });
assert.deepEqual(finite.segments, [...complete.segments.slice(0, 4), hold(190000, 20000)]);
assert.deepEqual(finite.cursor, { index: 2, offset: 0, content: 30000, breakRemaining: 0 });
const afterHold = planHardBreaks({ ...finiteRules, start: start + 86400000, end: start + 86400000 + 90000,
    cursor: JSON.parse(JSON.stringify(finite.cursor)), firstOnly: true });
assert.deepEqual(afterHold, { segments: [hold(86400000, 90000)], cursor: finite.cursor });
assert.throws(() => planHardBreaks({ ...finiteRules, start, end: start + 1,
    cursor: { ...finite.cursor, breakRemaining: 1 } }), /Invalid hard break cursor/);
const finiteAtTrigger = planHardBreaks({ ...finiteRules, programs: [{ duration: 60000 }], start, end: start + 61000 });
assert.deepEqual(finiteAtTrigger.segments, [program(0, 60000, 0, 0), hold(60000, 1000)]);
assert.equal(finiteAtTrigger.cursor.content, 60000, 'A trigger due on the handoff belongs to the next generation');

const paused = transitionOnDemandBreakClock(rules, {
    at: start, running: true, cursor: { index: 0, offset: 0, content: 0, breakRemaining: 0 },
}, start + 90000, false);
assert.deepEqual(paused.state.cursor, checkpoint.cursor);
const returned = transitionOnDemandBreakClock(rules, JSON.parse(JSON.stringify(paused.state)), start + 200000, true);
assert.deepEqual(returned.segments, []);
assert.deepEqual(returned.state.cursor, paused.state.cursor);
const playing = transitionOnDemandBreakClock(rules, returned.state, start + 260000, true);
assert.deepEqual(playing.segments, [interruption(200000, 50000), program(250000, 10000, 0, 60000)]);
assert.throws(() => transitionOnDemandBreakClock(rules, paused.state, start, true), /clock transition/);

const restarted = planHardBreaks({ ...rules, start: start + 150000, end: start + 165000,
    cursor: { index: 0, offset: 30000, content: 50000, breakRemaining: 0 } });
assert.deepEqual(restarted.segments, [program(150000, 10000, 0, 30000), interruption(160000, 2000),
    program(162000, 3000, 0, 40000)]);

const atBoundary = planHardBreaks({ ...rules, start, end: start + 60000 });
const nextWindow = planHardBreaks({ ...rules, start: start + 60000, end: start + 62000, cursor: atBoundary.cursor });
assert.deepEqual(nextWindow.segments, [interruption(60000, 2000)]);
assert.equal(nextWindow.cursor.breakRemaining, 78000);

for (const [from, to, wallMinute, expected] of [
    ['2026-03-08T05:00Z', '2026-03-08T10:00Z', 150, []],
    ['2026-11-01T04:00Z', '2026-11-01T09:00Z', 90, ['2026-11-01T05:30Z']],
    ['2026-11-01T06:00Z', '2026-11-01T09:00Z', 90, []],
]) {
    const result = planHardBreaks({ start: Date.parse(from), end: Date.parse(to), programs: [{ duration: 100000000 }],
        timeZone: 'America/New_York', wallClock: [{ minute: wallMinute, duration: 5000 }] });
    assert.deepEqual(result.segments.filter(segment => segment.kind === 'break').map(segment => segment.start),
        expected.map(value => Date.parse(value)));
}
assert.throws(() => planHardBreaks({ ...rules, start, end: start + 40001, programs: [{ duration: 1 }] }),
    /Too many hard break segments/);
assert.throws(() => planHardBreaks({ ...rules, start, end: start + 100, wallClock: [rules.wallClock[0], rules.wallClock[0]] }),
    /duplicate wall-clock/);

const recoveryRules = {
    ...rules, programs: [{ duration: 60000 }, { duration: 15000, isOffline: true }],
};
const running = { at: start, running: true, cursor: { index: 0, offset: 0, content: 0, breakRemaining: 0 } };
const recoveryAt = delta => recoverScheduledBreakClock(recoveryRules, running, start + delta);
assert.deepEqual(recoveryAt(60000).cursor, { index: 1, offset: 0, content: 60000, breakRemaining: 0 });
assert.deepEqual(recoveryAt(60001).cursor, { index: 1, offset: 1, content: 0, breakRemaining: 0 });
assert.deepEqual(recoveryAt(130000).cursor, { index: 0, offset: 55000, content: 55000, breakRemaining: 0 });
assert.deepEqual(planHardBreaks({ ...recoveryRules, start: start + 120000, end: start + 130000,
    cursor: recoveryAt(120000).cursor }).segments, [interruption(120000, 10000)]);
const days400 = 400 * 86400000;
assert.deepEqual(recoveryAt(days400).cursor, { index: 0, offset: 0, content: 0, breakRemaining: 0 });
const finiteRecovered = recoverScheduledBreakClock(finiteRules, {
    at: start + 90000, running: true, cursor: checkpoint.cursor,
}, start + days400);
assert.deepEqual(finiteRecovered.cursor, finite.cursor, 'Offline catch-up wrapped a generation or counted filler as content');
const heldRecovery = recoverScheduledBreakClock(finiteRules, finiteRecovered, start + days400 + 60000);
assert.deepEqual(heldRecovery.cursor, finite.cursor);
assert.deepEqual(recoverScheduledBreakClock(recoveryRules, {
    ...running, cursor: { ...running.cursor, breakRemaining: 4500 },
}, start + 3000).cursor, { index: 0, offset: 0, content: 0, breakRemaining: 1500 });
assert.throws(() => recoveryAt(-1), /scheduled break recovery instant/);

const lastPlayed = new Map();
const plays = {
    getProgramLastPlayTime: (number, key) => lastPlayed.get(key) || 0,
    update: (number, key, time) => lastPlayed.set(key, time),
};
const clip = { title: 'Station ID', duration: 2000, generatedClipId: '4b8ab331-16ba-4ec1-ad7c-287763035655' };
const channel = { number: 7, fillerRepeatCooldown: 30000, offlineMode: 'clip', fallback: [clip] };
const fillers = [{ id: 'list-1', weight: 1, cooldown: 30000, content: [clip] }];
const full = selectHardBreakItem(plays, channel, fillers, 2000, start);
assert.deepEqual([full.type, full.start, full.duration, full.streamDuration, full.generatedClipId, full.fillerId],
    ['commercial', 0, 2000, 2000, clip.generatedClipId, 'list-1']);
const remainder = selectHardBreakItem(plays, channel, fillers, 1999, start);
assert.deepEqual([remainder.type, remainder.start, remainder.streamDuration], ['offline', 0, 1999]);
channelCache.recordPlayback(plays, channel.number, start, full);
assert.equal(selectHardBreakItem(plays, channel, fillers, 5000, start + 31999).type, 'offline');
assert.equal(selectHardBreakItem(plays, channel, fillers, 5000, start + 32000).type, 'commercial');

const source = { title: 'Program', duration: 4000, serverKey: 'Plex', key: '/library/metadata/1',
    _sourceRef: { generation: 'generation', entry: 2 } };
const segment = createHardBreakProgramItem(source, 1125, 875);
assert.deepEqual([segment.start, segment.streamDuration, segment.duration, segment.beginningOffset, segment.exactBounds],
    [1125, 875, 4000, 0, true]);
assert.deepEqual(segment._sourceRef, source._sourceRef);
assert.throws(() => createHardBreakProgramItem(source, 3900, 101), /Invalid interrupted program interval/);

const longSegment = createHardBreakProgramItem({ ...source, duration: 180000 }, 29000, 20000);
channelCache.recordPlayback(plays, 8, start, longSegment);
assert.equal(channelCache.getCurrentLineupItem(8, start - 1), null);
assert.equal(channelCache.getCurrentLineupItem(8, start + 500).start, 29500);
const lastMillisecond = channelCache.getCurrentLineupItem(8, start + 19999);
assert.deepEqual([lastMillisecond.start, lastMillisecond.streamDuration], [48999, 1]);
assert.equal(channelCache.getCurrentLineupItem(8, start + 20000), null);
channelCache.recordPlayback(plays, 8, start, { ...longSegment, exactBounds: false });
assert.equal(channelCache.getCurrentLineupItem(8, start + 500).start, 29000);
assert.equal(channelCache.getCurrentLineupItem(8, start + 19999), null);

async function durableSchedule() {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-hard-break-'));
    try {
        const db = new ChannelDB(folder);
        const unusedClips = { getProgramLastPlayTime: () => 0 };
        let saveNow = start;
        const options = { now: () => saveNow };
        let service = new ChannelService(db, options);
        let schedule = new HardBreakSchedule(service, unusedClips);
        const fixture = {
            number: 9, name: 'Hard break fixture', startTime: new Date(start).toISOString(),
            programs: [{ ...source, duration: 180000 }], fallback: [], onDemand: { isOnDemand: true },
            _hardBreaks: { injected: true },
        };
        await service.saveChannel(9, fixture);
        let expected = await service.recovery.snapshot(9);
        assert.equal(expected.channel._hardBreaks, undefined);
        const setup = { at: start, index: 0, offset: 10000, running: true, ffmpegEnabled: true };
        const config = { wallClock: [{ minute: 1, duration: 8000 }, { minute: 2, duration: 3000 }], timeZone: 'UTC' };
        await assert.rejects(schedule.configure(9, expected, config, { ...setup, forceDirectPlay: true }),
            /compatible transcoding/);
        await assert.rejects(schedule.configure(9, expected, { ...config, timeZone: 'Not/AZone' }, setup), /IANA channel timezone/);
        assert.equal((await service.recovery.snapshot(9)).revision, expected.revision);
        await schedule.configure(9, expected, config, setup);
        await assert.rejects(schedule.checkpoint(9, expected, start, { running: true }), { code: 'CHANNEL_CONFLICT' });
        expected = await service.recovery.snapshot(9);
        const opening = await schedule.checkpoint(9, expected, start, { running: true, forPlayback: true });
        assert.deepEqual([opening.selection.lineup.start, opening.selection.lineup.streamDuration], [10000, 60000]);
        const atBreak = start + 60000;
        const firstView = { running: true, forPlayback: true, fillers };
        const [first, second] = await Promise.all([
            schedule.checkpoint(9, expected, atBreak, firstView),
            schedule.checkpoint(9, expected, atBreak, { ...firstView, fillers: [] }),
        ]);
        assert.deepEqual(first.selection.lineup, second.selection.lineup);
        assert.equal(second.selection.lineup.generatedClipId, clip.generatedClipId);
        assert.deepEqual(projectHardBreaks(second.channel, atBreak + 9000).segments,
            [interruption(60000, 8000), program(68000, 1000, 0, 70000)]);
        const save = db.saveChannel.bind(db);
        db.saveChannel = async () => { throw new Error('injected checkpoint write failure'); };
        await assert.rejects(schedule.checkpoint(9, expected, atBreak + 500, { running: false }), /injected checkpoint/);
        db.saveChannel = save;
        assert.equal((await db.getChannel(9))._hardBreaks.clock.at, atBreak);

        const paused = await schedule.checkpoint(9, expected, atBreak + 500, { running: false });
        assert.equal(projectHardBreaks(paused.channel, atBreak + 9000), null);
        channelCache.clear();
        service = new ChannelService(db, options);
        schedule = new HardBreakSchedule(service, unusedClips);
        assert.equal((await service.recovery.snapshot(9)).revision, expected.revision);
        const returnAt = start + 140000;
        const resumed = await schedule.checkpoint(9, expected, returnAt, { running: true, forPlayback: true });
        assert.deepEqual([resumed.selection.lineup.generatedClipId, resumed.selection.lineup.start,
            resumed.selection.lineup.streamDuration], [clip.generatedClipId, 500, 1500]);
        service.assertGeneratedClips = async () => {
            throw Object.assign(new Error('Deleted clip'), { code: 'FILLER_CLIP_REMOVED' });
        };
        const tail = await schedule.checkpoint(9, expected, returnAt + 1500, firstView);
        assert.deepEqual([tail.selection.lineup.type, tail.selection.lineup.streamDuration], ['offline', 6000]);
        delete service.assertGeneratedClips;
        const continued = await schedule.checkpoint(9, expected, returnAt + 7500, { running: true, forPlayback: true });
        assert.deepEqual([continued.selection.lineup.type, continued.selection.lineup.start], ['program', 70000]);
        const renamed = await service.saveChannel(9, { ...fixture, name: 'Renamed' }, { expected });
        assert.equal(renamed._hardBreaks.clock.at, returnAt + 7500);
        expected = await service.recovery.snapshot(9);
        const edited = await service.saveChannel(9, { ...fixture, programs: [{ ...source, duration: 150000 }],
            onDemand: { isOnDemand: true, paused: true, playedOffset: 1250 } }, { expected });
        assert.deepEqual(edited._hardBreaks, { rules: config, clock: { at: start, running: false,
            cursor: { index: 0, offset: 1250, content: 0, breakRemaining: 0 } } });
        assert.equal(projectHardBreaks(edited, returnAt + 8000), null);
        await service.deleteChannel(9);
        assert.equal((await service.saveChannel(9, fixture))._hardBreaks, undefined);

        const scheduled = { ...fixture, number: 10, onDemand: { isOnDemand: false } };
        await service.saveChannel(10, scheduled);
        await schedule.configure(10, await service.recovery.snapshot(10), config, { ...setup, offset: 0 });
        expected = await service.recovery.snapshot(10);
        const beforeStop = await schedule.checkpoint(10, expected, atBreak, firstView);
        const duringBreak = await schedule.recoverScheduled(10, expected, atBreak + 500);
        assert.equal(duringBreak._hardBreaks.clip.generatedClipId, beforeStop.selection.lineup.generatedClipId);
        assert.equal(duringBreak._hardBreaks.clip.start, 500);
        const recoveredAt = start + 125000;
        const recovered = await schedule.recoverScheduled(10, expected, recoveredAt);
        assert.deepEqual(recovered._hardBreaks.clock.cursor, { index: 0, offset: 117000, content: 0, breakRemaining: 0 });
        assert.equal(recovered._hardBreaks.clip, undefined);
        assert.equal((await service.recovery.snapshot(10)).revision, expected.revision);
        const projected = projectHardBreaks(recovered, recoveredAt + 5000);
        assert.deepEqual(projected.segments, [program(125000, 5000, 0, 117000)]);
        assert.deepEqual((await schedule.recoverScheduled(10, expected, recoveredAt))._hardBreaks, recovered._hardBreaks);

        const future = recoveredAt + 10000;
        saveNow = recoveredAt;
        const rebased = await service.saveChannel(10, { ...scheduled, startTime: new Date(future).toISOString(),
            programs: [{ title: 'Replacement', duration: 72000 }] }, { expected });
        assert.deepEqual(rebased._hardBreaks.clock, { ...running, at: future });
        assert.deepEqual(rebased._hardBreaks.rules, config);
        await assert.rejects(schedule.checkpoint(10, expected, future, firstView), { code: 'CHANNEL_CONFLICT' });
        expected = await service.recovery.snapshot(10);
        const before = await schedule.checkpoint(10, expected, future - 1000, firstView);
        assert.equal(before.selection.span.duration, 1000);
        assert.equal(before.selection.lineup, null);
        assert.equal((await schedule.checkpoint(10, expected, future, firstView)).selection.lineup.title, 'Replacement');
        saveNow = future + 25000;
        const reordered = await service.saveChannel(10, { ...rebased, programs: [
            { title: 'First', duration: 20000 }, { title: 'Second', duration: 52000 },
        ] }, { expected });
        assert.deepEqual(reordered._hardBreaks.clock, {
            ...running, at: saveNow, cursor: { ...running.cursor, index: 1, offset: 5000 },
        });
    } finally {
        channelCache.clear();
        await fs.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}

durableSchedule().then(() => {
    console.log('Hard break timing, selection, exact continuation, checkpoint durability and DST checks passed.');
}).catch(error => {
    console.error(error);
    process.exitCode = 1;
});
