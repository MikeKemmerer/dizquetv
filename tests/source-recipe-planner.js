const assert = require('node:assert/strict');
const { calendar, protectedBoundary, MINUTE, DAY } = require('../src/services/broadcast-calendar');
const { plan, isCurrent } = require('../src/services/source-recipe-planner');
const OnDemandService = require('../src/services/on-demand-service');

const clone = value => JSON.parse(JSON.stringify(value));
const instant = value => new Date(value).getTime();
const versions = { channel: 'channel-revision', channelId: 'channel-identity', instance: 'synthetic-instance' };
const media = (id, extra = {}) => ({ id: String(id), ratingKey: String(id), key: `/library/metadata/${id}`,
    type: 'episode', title: `Synthetic episode ${id}`, season: 1, episode: Number(id), duration: 30 * MINUTE, ...extra });
const source = (id, queue, seeded = []) => ({ id, revision: `${id}-revision`, queue, seeded, catalog: [...seeded, ...queue].map(item => item.id) });
const rule = (id, extra = {}) => ({ id, order: 'source', exhausted: 'repeat', weight: 1, ...extra });
const baseRecipe = refs => ({ version: 1, revision: 'recipe-revision', seed: 'synthetic-seed',
    timeZone: 'America/New_York', mode: 'continuous', mix: 'round-robin', sources: refs });
const input = (sources, recipe = baseRecipe(sources.map(item => rule(item.id)))) => ({
    sources, recipe, versions, start: instant('2026-01-01T05:00:00Z'), end: instant('2026-01-01T09:00:00Z'),
});
const mediaIds = candidate => candidate.entries.filter(entry => entry.kind === 'media').map(entry => `${entry.sourceId}:${entry.itemId}`);

function assertTimeline(candidate) {
    let time = candidate.start;
    for (const entry of candidate.entries) {
        assert.equal(entry.start, time);
        assert(entry.duration > 0);
        assert.equal(entry.end, entry.start + entry.duration);
        if (entry.kind === 'media') assert.equal(entry.duration, entry.media.duration, 'An episode was cut to fit');
        time = entry.end;
    }
    assert.equal(time, candidate.end);
}

function calendarTests() {
    const ny = calendar('America/New_York');
    const spring = { year: 2026, month: 3, day: 8 };
    const fall = { year: 2026, month: 11, day: 1 };
    assert.equal(ny.nextDay(ny.startOfDay(spring)) - ny.startOfDay(spring), 23 * 60 * MINUTE);
    assert.equal(ny.nextDay(ny.startOfDay(fall)) - ny.startOfDay(fall), 25 * 60 * MINUTE);
    assert.deepEqual(ny.resolve(spring, 150), [], 'Spring-forward 02:30 must not be invented');
    assert.deepEqual(ny.resolve(fall, 90).map(value => new Date(value).toISOString()),
        ['2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z']);
    const lordHowe = calendar('Australia/Lord_Howe');
    assert.equal(lordHowe.nextDay(lordHowe.startOfDay({ year: 2026, month: 10, day: 4 })) -
        lordHowe.startOfDay({ year: 2026, month: 10, day: 4 }), 23.5 * 60 * MINUTE);
    const midnight = calendar('America/Sao_Paulo');
    const skippedMidnight = midnight.startOfDay({ year: 2018, month: 11, day: 4 });
    assert.equal(midnight.parts(skippedMidnight).hour, 1);
    const apia = calendar('Pacific/Apia');
    assert.equal(apia.startOfDay({ year: 2011, month: 12, day: 30 }), null);
    assert.equal(apia.parts(apia.nextDay(instant('2011-12-29T22:00:00Z'))).day, 31);
    assert.throws(() => calendar('Definitely/NotAZone'), { code: 'RECIPE_CALENDAR' });
    assert.throws(() => calendar(undefined), { code: 'RECIPE_CALENDAR' });
    const crossing = { startTime: '2026-01-02T04:50:00Z', programs: [media(1, { duration: 42 * MINUTE })] };
    const protectedAt = protectedBoundary({ channel: crossing, now: instant('2026-01-01T17:00:00Z'), timeZone: 'America/New_York' });
    assert.equal(new Date(protectedAt.notBefore).toISOString(), '2026-01-02T05:00:00.000Z');
    assert.equal(new Date(protectedAt.activateAt).toISOString(), '2026-01-02T05:32:00.000Z');
    const exact = protectedBoundary({ channel: { startTime: '2026-01-01T05:00:00Z', programs: [media(1)] },
        now: instant('2026-01-01T17:00:00Z'), timeZone: 'America/New_York' });
    assert.equal(exact.activateAt, exact.notBefore, 'A program ending exactly at midnight should not delay activation');
    const paused = {
        name: 'Synthetic paused fixture', startTime: '2026-01-01T05:00:00Z',
        programs: [media(1), media(2), media(3)],
        onDemand: { isOnDemand: true, paused: true, playedOffset: 10 * MINUTE, firstProgramModulo: 0, modulo: 1 },
    };
    const original = clone(paused);
    const waiting = protectedBoundary({ channel: paused, now: instant('2026-01-01T17:00:00Z'), timeZone: 'America/New_York' });
    assert.equal(waiting.waitForResume, true);
    assert.equal(waiting.activateAt, null);
    assert.equal(waiting.remainingMs, 20 * MINUTE);
    const stillWaiting = protectedBoundary({ channel: paused, now: instant('2026-01-05T17:00:00Z'),
        notBefore: waiting.notBefore, timeZone: 'America/New_York' });
    assert.equal(stillWaiting.remainingMs, waiting.remainingMs, 'Unwatched media advanced while paused');
    assert.deepEqual(paused, original);
    const onDemand = new OnDemandService({ setOnDemandService: () => {} });
    const resumeAt = instant('2026-01-05T17:00:00Z');
    const resumed = onDemand.resumeOnDemandChannel(resumeAt, paused);
    const afterResume = protectedBoundary({ channel: resumed, now: resumeAt, notBefore: waiting.notBefore, timeZone: 'America/New_York' });
    assert.equal(afterResume.activateAt, resumeAt + 20 * MINUTE);
    assert.deepEqual(resumed.programs, paused.programs, 'Boundary planning reordered unaired items');
    const freshResume = onDemand.resumeOnDemandChannel(resumeAt, { ...paused, onDemand: { ...paused.onDemand, playedOffset: 0 } });
    assert.equal(protectedBoundary({ channel: freshResume, now: resumeAt, notBefore: waiting.notBefore,
        timeZone: 'America/New_York' }).activateAt, resumeAt + 30 * MINUTE, 'A saved item at offset zero must still finish after resume');
    assert.throws(() => protectedBoundary({ channel: { ...paused, onDemand: { ...paused.onDemand, playedOffset: -1 } },
        now: resumeAt, timeZone: 'UTC' }), { code: 'RECIPE_CALENDAR' });
    for (const channel of [{ ...crossing, duration: 1 }, { ...crossing, startTime: '2026-01-02T04:50:00' }]) {
        assert.throws(() => protectedBoundary({ channel, now: resumeAt, timeZone: 'UTC' }), { code: 'RECIPE_CALENDAR' });
    }
}

async function plannerTests() {
    const a = source('a', [media(2), media(1)], [media(3)]);
    const b = source('b', [media(4), media(5)]);
    let options = input([a, b]);
    const unchanged = clone(options);
    const first = await plan(options);
    assert.deepEqual(mediaIds(first).slice(0, 4), ['a:2', 'b:4', 'a:1', 'b:5']);
    assert.deepEqual(await plan(options), first, 'The same captured inputs did not generate the same preview');
    assert.deepEqual(options, unchanged, 'Planning consumed an aired cursor or changed source data');
    assertTimeline(first);
    assert.equal(isCurrent(first, options), true);
    const incompleteFingerprint = clone(first);
    delete incompleteFingerprint.versions.sources.a;
    assert.equal(isCurrent(incompleteFingerprint, options), false);
    assert.equal(isCurrent(first, { ...options, versions: { ...versions, channel: 'newer' } }), false);
    assert.equal(isCurrent(first, { ...options, recipe: { ...options.recipe, seed: 'changed-without-revision' } }), false);
    assert.equal(isCurrent(first, { ...options, sources: [a] }), false);
    const changedSources = clone(options.sources);
    changedSources[0].queue.push(media(6));
    assert.equal(isCurrent(first, { ...options, sources: changedSources }), false);
    const ordered = await plan(input([a], baseRecipe([rule('a', { order: 'episode' })])));
    assert.deepEqual(mediaIds(ordered).slice(0, 5), ['a:1', 'a:2', 'a:1', 'a:2', 'a:3']);
    const noRepeat = await plan(input([a], baseRecipe([rule('a', { exhausted: 'flex' })])));
    assert.deepEqual(mediaIds(noRepeat), ['a:2', 'a:1']);
    assert.equal(noRepeat.entries.at(-1).kind, 'flex');
    const empty = await plan(input([source('a', [])]));
    assert.equal(empty.entries.length, 1);
    assert.equal(empty.entries[0].kind, 'flex');
    const seededOnly = await plan(input([source('a', [], [media(1)])]));
    assert.equal(mediaIds(seededOnly).length, 8, 'Already-scheduled imported media must remain repeatable');
    const advance = await plan({ ...options, start: first.end, end: first.end + 4 * 60 * MINUTE, state: first.reservedState });
    assert.equal(advance.entries.filter(entry => entry.kind === 'media').every(entry => entry.phase === 'repeat'), true);
    assert.deepEqual(options, unchanged, 'A discarded reserved plan advanced actual consumption');
    const appended = clone(a);
    appended.queue.push(media(6)); appended.catalog.push('6');
    const next = await plan({ ...input([appended]), state: ordered.reservedState });
    assert.equal(next.entries[0].itemId, '6', 'New discoveries must take priority over repeats without resetting aired history');
    const seasons = source('a', [media(1, { season: 0 }), media(2, { season: 2 }), media(3, { season: 1 })]);
    const filtered = await plan(input([seasons], baseRecipe([rule('a', { includeSpecials: false, seasons: [2], exhausted: 'flex' })])));
    assert.deepEqual(mediaIds(filtered), ['a:2']);
    const shuffleSources = [source('a', Array.from({ length: 10 }, (_, i) => media(i + 1)))];
    options = input(shuffleSources, baseRecipe([rule('a', { order: 'shuffle' })]));
    const shuffled = await plan(options);
    assert.deepEqual(await plan(options), shuffled);
    assert.notDeepEqual(mediaIds(shuffled), mediaIds(await plan({ ...options, recipe: { ...options.recipe, seed: 'different-seed' } })));
    const weightedRecipe = { ...baseRecipe([rule('a', { weight: 1 }), rule('b', { weight: 20 })]), mix: 'weighted' };
    const weighted = await plan(input([a, b], weightedRecipe));
    assert.deepEqual(await plan(input([a, b], weightedRecipe)), weighted);
    assert(weighted.entries.filter(entry => entry.sourceId === 'b').length > weighted.entries.filter(entry => entry.sourceId === 'a').length);
    const padded = await plan(input([source('a', [media(1, { duration: 21 * MINUTE })])],
        { ...baseRecipe([rule('a')]), paddingMs: 30 * MINUTE }));
    assert.equal(padded.entries[1].kind, 'flex');
    assert.equal(padded.entries[1].duration, 9 * MINUTE);
    assertTimeline(padded);
    const slots = [{ minute: 0, sources: ['a'] }, { minute: 60, sources: ['b'] }];
    const timed = await plan(input([a, b], { ...baseRecipe([rule('a'), rule('b')]), mode: 'time-slots', slots }));
    assert.deepEqual(mediaIds(timed).slice(0, 4), ['a:2', 'a:1', 'b:4', 'b:5']);
    const shortWindow = await plan({ ...input([a, b], { ...baseRecipe([rule('a'), rule('b')]), mode: 'time-slots',
        slots: [{ minute: 0, sources: ['a'] }, { minute: 10, sources: ['b'] }] }), end: instant('2026-01-01T06:00:00Z') });
    assert.equal(shortWindow.entries[0].kind, 'flex');
    assert.equal(shortWindow.entries[0].duration, 10 * MINUTE);
    assertTimeline(shortWindow);
    const randomOptions = input([a, b], { ...baseRecipe([rule('a'), rule('b')]), mode: 'random-slots',
        slots: [{ durationMs: 60 * MINUTE, weight: 1, sources: ['a'] }, { durationMs: 60 * MINUTE, weight: 2, sources: ['b'] }] });
    const random = await plan(randomOptions);
    assert.deepEqual(await plan(randomOptions), random);
    assertTimeline(random);
    for (const date of [{ year: 2026, month: 3, day: 8 }, { year: 2026, month: 11, day: 1 }]) {
        const dates = calendar('America/New_York');
        const start = dates.startOfDay(date);
        const end = dates.nextDay(start);
        const hour = date.month === 3 ? 150 : 90;
        const recipe = { ...baseRecipe([rule('a'), rule('b')]), mode: 'time-slots',
            slots: [{ minute: 0, sources: ['a'] }, { minute: hour, sources: ['b'] }, { minute: 180, sources: ['a'] }] };
        const candidate = await plan({ ...input([source('a', [media(1, { duration: MINUTE })]),
            source('b', [media(2, { duration: MINUTE })])], recipe), start, end });
        const bEntries = candidate.entries.filter(entry => entry.sourceId === 'b');
        assert.equal(bEntries.length, date.month === 3 ? 0 : 150, 'DST slot was invented or repeated');
        if (bEntries.length) assert.equal(new Date(bEntries[0].start).toISOString(), '2026-11-01T05:30:00.000Z');
        assertTimeline(candidate);
    }
    const cancelled = new AbortController();
    cancelled.abort();
    await assert.rejects(plan({ ...input([a]), signal: cancelled.signal }), { code: 'RECIPE_CANCELLED' });
    const during = new AbortController();
    const long = plan({ ...input([source('a', [media(1, { duration: 1000 })])]), signal: during.signal });
    setImmediate(() => during.abort());
    await assert.rejects(long, { code: 'RECIPE_CANCELLED' });
    for (const mutate of [
        value => { value.recipe.timeZone = 'Invalid/Zone'; },
        value => { value.recipe.sources[0].weight = 0; },
        value => { value.recipe.sources[0].exhausted = 'silently-stop'; },
        value => { value.recipe.paddingMs = -1; },
        value => { value.end = value.start; },
    ]) {
        const invalid = input([clone(a)]);
        mutate(invalid);
        await assert.rejects(plan(invalid));
    }
    const smallItems = [source('a', [media(1, { duration: 1 })])];
    await assert.rejects(plan(input(smallItems)), { code: 'RECIPE_LIMIT' });
    const tinySlots = { ...baseRecipe([rule('a')]), mode: 'random-slots',
        slots: [{ durationMs: 1, weight: 1, sources: ['a'] }] };
    await assert.rejects(plan({ ...input([a], tinySlots), end: instant('2026-01-01T05:10:00Z') }), { code: 'RECIPE_LIMIT' });
    const originalRecipe = baseRecipe([rule('a')]);
    const mutable = input([source('a', [media(1, { duration: 1000 })])], originalRecipe);
    const generating = plan(mutable);
    mutable.recipe.seed = 'changed-after-start';
    const captured = await generating;
    assert.equal(isCurrent(captured, mutable), false, 'A changed input was included in a captured preview');
    const scale = input([source('a', Array.from({ length: 10000 }, (_, i) => media(i + 1, { duration: 1000 })))]);
    scale.end = scale.start + 10000 * 1000;
    const before = performance.now();
    const large = await plan(scale);
    assert.equal(large.entries.length, 10000);
    assert.equal(large.reservedState.sources.a.seen.length, 10000);
    assertTimeline(large);
    console.log(`Synthetic 10000-program recipe: ${Math.round(performance.now() - before)} ms; exact deterministic reservations without aired-state writes`);
}

async function run() {
    calendarTests();
    await plannerTests();
    console.log('Pure recipe, deterministic mixing, reservation, exhaustion, padding/Flex, time/random slots, DST and paused-boundary checks passed');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
