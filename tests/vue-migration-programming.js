const assert = require('assert');

const helperFuncs = require('../src/helperFuncs');
const channelCache = require('../src/channel-cache');
const showOrderers = require('../src/services/show-orderers');
const timeSlots = require('../src/services/time-slots-service');
const randomSlots = require('../src/services/random-slots-service');

async function run() {
    const channelStart = 1700000000000;
    const channel = {
        startTime: channelStart,
        duration: 60000,
        programs: [
            {title: 'Synthetic first', duration: 30000},
            {title: 'Synthetic second', duration: 30000},
        ],
    };

    const beforeStart = helperFuncs.getCurrentProgramAndTimeElapsed(channelStart - 1200, channel);
    assert.strictEqual(beforeStart.programIndex, -1);
    assert.strictEqual(beforeStart.program.isOffline, true);
    assert.strictEqual(beforeStart.program.duration, 1200);
    const atStart = helperFuncs.getCurrentProgramAndTimeElapsed(channelStart, channel);
    assert.strictEqual(atStart.programIndex, 0);
    assert.strictEqual(atStart.timeElapsed, 0);
    const atBoundary = helperFuncs.getCurrentProgramAndTimeElapsed(channelStart + 30000, channel);
    assert.strictEqual(atBoundary.programIndex, 1);
    assert.strictEqual(atBoundary.timeElapsed, 0);
    const nextCycle = helperFuncs.getCurrentProgramAndTimeElapsed(channelStart + 60000, channel);
    assert.strictEqual(nextCycle.programIndex, 0);
    assert.strictEqual(nextCycle.timeElapsed, 0);

    const nearEnd = helperFuncs.getCurrentProgramAndTimeElapsed(channelStart + 55000, {
        ...channel,
        duration: 120000,
        programs: [
            {title: 'Synthetic long item', duration: 60000},
            {title: 'Synthetic next item', duration: 60000},
        ],
    });
    assert.strictEqual(nearEnd.programIndex, 1);
    assert.strictEqual(nearEnd.timeElapsed, 0);

    const nearBeginning = helperFuncs.createLineup(null, {
        program: {title: 'Synthetic episode', duration: 90000, key: 'ep-1', serverKey: 'server-1'},
        timeElapsed: 12000,
    }, {}, [], false);
    assert.deepStrictEqual(nearBeginning, [{
        type: 'program',
        title: 'Synthetic episode',
        key: 'ep-1',
        plexFile: undefined,
        file: undefined,
        ratingKey: undefined,
        start: 0,
        streamDuration: 90000,
        beginningOffset: 12000,
        duration: 90000,
        serverKey: 'server-1',
    }]);
    const laterInProgram = helperFuncs.createLineup(null, {
        program: {title: 'Synthetic later episode', duration: 90000},
        timeElapsed: 30000,
    }, {}, [], false);
    assert.strictEqual(laterInProgram[0].start, 30000);
    assert.strictEqual(laterInProgram[0].streamDuration, 60000);

    const errorLineup = helperFuncs.createLineup(null, {
        program: {err: 'synthetic playback failure', duration: 5000},
        timeElapsed: 2000,
    }, {}, [], false);
    assert.deepStrictEqual(errorLineup, [{
        type: 'offline',
        title: 'Error',
        err: 'synthetic playback failure',
        streamDuration: 3000,
        duration: 3000,
        start: 0,
        beginningOffset: 0,
    }]);

    const context = helperFuncs.generateChannelContext({
        name: 'Synthetic Channel',
        number: 12,
        watermark: {enabled: true, url: 'synthetic.png'},
        icon: 'icon.png',
        ignored: 'not copied',
    });
    assert.deepStrictEqual(context, {
        name: 'Synthetic Channel',
        number: 12,
        watermark: {enabled: true, url: 'synthetic.png'},
        icon: 'icon.png',
    });
    context.watermark.enabled = false;
    assert.strictEqual(context.watermark.enabled, false);
    assert.strictEqual(context.watermark.url, 'synthetic.png');

    const ffmpegSettings = {enableFFMPEGTranscoding: true, disableChannelOverlay: false};
    const watermarkChannel = {
        icon: 'channel-icon.png',
        watermark: {enabled: true, width: 20, position: 'top-left'},
    };
    assert.deepStrictEqual(helperFuncs.getWatermark(ffmpegSettings, watermarkChannel), {
        url: 'channel-icon.png',
        width: 20,
        verticalMargin: undefined,
        horizontalMargin: undefined,
        duration: undefined,
        position: 'top-left',
        fixedSize: false,
        animated: false,
    });
    assert.strictEqual(helperFuncs.getWatermark(ffmpegSettings, watermarkChannel, 'commercial'), null);
    assert.strictEqual(helperFuncs.getWatermark({...ffmpegSettings, disableChannelOverlay: true}, watermarkChannel), null);
    assert.strictEqual(helperFuncs.getWatermark(ffmpegSettings, {watermark: {enabled: true}}), null);

    const makeOrderShow = () => {
        const programs = [
            {type: 'episode', showTitle: 'Synthetic Ordered Show', season: 1, episode: 2, title: 'Second', key: 'second'},
            {type: 'episode', showTitle: 'Synthetic Ordered Show', season: 1, episode: 1, title: 'First', key: 'first'},
            {type: 'episode', showTitle: 'Synthetic Ordered Show', season: 1, episode: 3, title: 'Third', key: 'third'},
        ];
        return {
            id: 'tv.Synthetic Ordered Show',
            showId: 'tv.Synthetic Ordered Show',
            programs,
            founder: programs[0],
        };
    };
    const orderedShow = makeOrderShow();
    const orderer = showOrderers.getShowOrderer(orderedShow);
    assert.strictEqual(orderer.current().title, 'Second');
    orderer.next();
    assert.strictEqual(orderer.current().title, 'Third');
    orderer.next();
    assert.strictEqual(orderer.current().title, 'First');
    orderer.next();
    assert.strictEqual(orderer.current().title, 'Second');

    const shuffleShowA = makeOrderShow();
    const shuffleShowB = makeOrderShow();
    const shuffleA = showOrderers.getShowShuffler(shuffleShowA);
    const shuffleB = showOrderers.getShowShuffler(shuffleShowB);
    const firstShuffled = shuffleA.current();
    assert.deepStrictEqual(firstShuffled, shuffleB.current());
    firstShuffled.title = 'mutated copy';
    assert.notStrictEqual(shuffleA.current().title, 'mutated copy');
    const shuffledTitles = new Set([shuffleA.current().title]);
    shuffleA.next();
    shuffledTitles.add(shuffleA.current().title);
    shuffleA.next();
    shuffledTitles.add(shuffleA.current().title);
    assert.deepStrictEqual(shuffledTitles, new Set(['First', 'Second', 'Third']));
    shuffleA.next();
    assert.strictEqual(shuffleA.current().shuffleOrder, 3);

    channelCache.clear();
    const updateCalls = [];
    const programPlayTime = {
        update: (...args) => updateCalls.push(args),
        getProgramLastPlayTime: (channelNumber, key) => `${channelNumber}|${key}`,
    };
    const playbackItem = {
        type: 'program',
        duration: 90000,
        start: 1000,
        streamDuration: 50000,
        serverKey: 'synthetic-server',
        key: 'synthetic-key',
        fillerId: 'synthetic-filler',
        redirectChannels: [],
    };
    channelCache.recordPlayback(programPlayTime, 12, 10000, playbackItem);
    assert.deepStrictEqual(updateCalls, [[
        12,
        'plex|synthetic-server|synthetic-key',
        60000,
    ]]);
    assert.strictEqual(channelCache.getProgramLastPlayTime(programPlayTime, 12, playbackItem), '12|plex|synthetic-server|synthetic-key');
    assert.strictEqual(channelCache.getFillerLastPlayTime(12, 'synthetic-filler'), 60000);

    const firstCurrent = channelCache.getCurrentLineupItem(12, 12000);
    assert.strictEqual(firstCurrent.start, 1000);
    assert.strictEqual(firstCurrent.streamDuration, 50000);
    const progressedCurrent = channelCache.getCurrentLineupItem(12, 30001);
    assert.strictEqual(progressedCurrent.start, 21001);
    assert.strictEqual(progressedCurrent.streamDuration, 29999);
    assert.strictEqual(playbackItem.start, 1000);
    assert.strictEqual(playbackItem.streamDuration, 50000);
    assert.strictEqual(channelCache.getCurrentLineupItem(12, 70000), null);
    channelCache.clearPlayback(12);
    assert.strictEqual(channelCache.getCurrentLineupItem(12, 12000), null);

    assert.deepStrictEqual(await timeSlots([], undefined), {userError: 'Expected a schedule'});
    assert.deepStrictEqual(await timeSlots([], {slots: []}), {userError: 'Expected a time zone offset'});
    assert.deepStrictEqual(await timeSlots([], {timeZoneOffset: 0, slots: [{}]}), {
        userError: 'Each slot should have a time',
    });
    assert.deepStrictEqual(await randomSlots([], undefined), {userError: 'Expected a schedule'});
    assert.deepStrictEqual(await randomSlots([], {slots: [{}]}), {
        userError: 'Each slot should have a duration',
    });
    assert.deepStrictEqual(await randomSlots([], {slots: [{duration: 1000}]}), {
        userError: 'Each slot should have a showId',
    });

    channelCache.clear();
    console.log('Vue-migration programming utility characterizations passed.');
}

run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
