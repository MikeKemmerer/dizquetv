const assert = require('assert');
const Vue = require('vue');
const { TimeSlotsScheduleEditor: Time } = require('../web/vue/schedules');
const { DAY, HOUR } = require('../web/vue/schedules/shared');
const getShowData = require('../web/services/get-show-data')();
const {
    channelForSave,
    decoratePrograms,
    normalizeChannel,
} = require('../web/vue/channel');
const calculateTimeSlots = require('../src/services/time-slots-service');

global.Document = class Document {};
global.ShadowRoot = class ShadowRoot {};

function node(type, text = '') {
    return {
        type, text, children: [], parent: null, style: {}, value: '', selected: false,
        addEventListener(name, fn) { (this.listeners || (this.listeners = {}))[name] = fn; },
        removeEventListener() {},
        getRootNode() { return {}; },
        get options() { return this.children.filter(child => child.type === 'option'); },
        getAttribute() { return null; },
        setAttribute(name, value) { this[name] = value; },
        removeAttribute(name) { delete this[name]; },
    };
}

const renderer = Vue.createRenderer({
    createElement: type => node(type),
    createText: text => node('#text', text),
    createComment: text => node('#comment', text),
    setText: (el, text) => { el.text = text; },
    setElementText: (el, text) => { el.text = text; el.children = []; },
    parentNode: el => el.parent,
    nextSibling: el => el.parent && el.parent.children[el.parent.children.indexOf(el) + 1],
    insert(el, parent, anchor) {
        if (el.parent) {
            const index = el.parent.children.indexOf(el);
            if (index >= 0) el.parent.children.splice(index, 1);
        }
        el.parent = parent;
        const index = anchor ? parent.children.indexOf(anchor) : -1;
        if (index < 0) parent.children.push(el); else parent.children.splice(index, 0, el);
    },
    remove(el) {
        if (el.parent) {
            const index = el.parent.children.indexOf(el);
            if (index >= 0) el.parent.children.splice(index, 1);
            el.parent = null;
        }
    },
    patchProp(el, key, oldValue, value) {
        if (key === 'value') { el.value = value; el._value = value; }
        else el[key] = value;
    },
});

const PROGRAM_COUNT = 40000;
const START_TIME = Date.parse('2030-01-02T03:04:05.000Z');
const NOW = new Date('2024-01-02T03:04:05.000Z');

function makePrograms() {
    return Array.from({ length: PROGRAM_COUNT }, (_, index) => ({
        type: 'episode',
        title: `Synthetic episode ${index}`,
        showTitle: 'Synthetic Marathon',
        season: 1 + Math.floor(index / 1000),
        episode: index,
        key: `episode-${index}`,
        serverKey: 'synthetic-server',
        duration: 60000 + (index % 7),
        startTime: START_TIME + index * 60000,
        extra: { ordinal: index, retained: `marker-${index}` },
    }));
}

async function run() {
    const sourcePrograms = makePrograms();
    const sourceChannel = {
        number: 44,
        name: 'Synthetic Large Schedule',
        startTime: START_TIME,
        programs: sourcePrograms,
        fillerCollections: [],
        fallback: [],
        onDemand: { isOnDemand: false, modulo: 1 },
        customChannelField: { keep: true },
    };
    const { channel, originalProgramming } = normalizeChannel(
        sourceChannel, [], 'http://fixture.invalid', NOW);

    assert.strictEqual(channel.programs.length, PROGRAM_COUNT);
    assert.strictEqual(channel.startTime.getTime(), START_TIME);
    assert.strictEqual(originalProgramming.startTime.getTime(), START_TIME);
    for (const index of [0, 1, 19999, 39999]) {
        assert.strictEqual(channel.programs[index].key, `episode-${index}`);
        assert.strictEqual(channel.programs[index].extra.ordinal, index);
        assert.strictEqual(sourcePrograms[index].title, `Synthetic episode ${index}`);
    }

    const summary = decoratePrograms(channel);
    assert.strictEqual(channel.programs.length, PROGRAM_COUNT);
    assert.strictEqual(channel.programs[0].$index, 0);
    assert.strictEqual(channel.programs[19999].$index, 19999);
    assert.strictEqual(channel.programs[39999].$index, 39999);
    assert.strictEqual(channel.programs[0].start.getTime(), START_TIME);
    assert.strictEqual(channel.programs[39999].start.getTime(),
        START_TIME + sourcePrograms.slice(0, 39999).reduce((sum, p) => sum + p.duration, 0));
    assert.strictEqual(summary.duration,
        sourcePrograms.reduce((sum, program) => sum + program.duration, 0));

    let linker;
    const completed = [];
    let generationCalls = 0;
    const app = renderer.createApp(Time, {
        getShowData,
        linker: value => { linker = value; },
        onDone: value => completed.push(value),
        dizquetv: {
            async calculateTimeSlots(programs, schedule) {
                generationCalls++;
                assert.strictEqual(programs.length, PROGRAM_COUNT);
                for (let index = 0; index < PROGRAM_COUNT; index++) {
                    assert.strictEqual(programs[index].key, `episode-${index}`);
                    assert.strictEqual(programs[index].extra.retained, `marker-${index}`);
                }
                assert.strictEqual(schedule.slots.length, 2);
                return {
                    programs: programs.map((program, index) => ({
                        ...program,
                        generatedOrdinal: index,
                    })),
                    startTime: START_TIME,
                };
            },
        },
    });
    const vm = app.mount(node('root'));
    linker.startDialog(channel.programs, PROGRAM_COUNT, {
        period: DAY,
        lateness: 0,
        maxDays: 1,
        slots: [
            { time: 0, showId: 'tv.Synthetic Marathon', order: 'next' },
            { time: HOUR, showId: 'tv.Synthetic Marathon', order: 'next' },
        ],
    });
    assert.strictEqual(vm.programs.length, PROGRAM_COUNT);
    assert.strictEqual(vm.showOptions.length, 2);
    vm.editTime(1);
    vm.finishedTimeEdit({ index: 1, time: 2 * HOUR });
    assert.deepStrictEqual(vm.schedule.slots.map(slot => slot.time), [0, 2 * HOUR]);
    await vm.finished(false);
    assert.strictEqual(generationCalls, 1);
    assert.strictEqual(completed.length, 1);
    assert.strictEqual(completed[0].programs.length, PROGRAM_COUNT);
    assert.strictEqual(completed[0].startTime, START_TIME);
    assert.deepStrictEqual(completed[0].schedule.slots.map(slot => slot.time), [0, 2 * HOUR]);

    channel.programs = completed[0].programs;
    channel.startTime = new Date(completed[0].startTime);
    const saved = channelForSave(channel, NOW);
    assert.strictEqual(saved.programs.length, PROGRAM_COUNT);
    assert.strictEqual(saved.startTime, new Date(START_TIME).toJSON());
    assert.deepStrictEqual(saved.customChannelField, { keep: true });
    for (let index = 0; index < PROGRAM_COUNT; index++) {
        const savedProgram = saved.programs[index];
        const originalProgram = sourcePrograms[index];
        assert.strictEqual(savedProgram.generatedOrdinal, index);
        assert.strictEqual(savedProgram.key, originalProgram.key);
        assert.strictEqual(savedProgram.title, originalProgram.title);
        assert.strictEqual(savedProgram.type, originalProgram.type);
        assert.strictEqual(savedProgram.showTitle, originalProgram.showTitle);
        assert.strictEqual(savedProgram.season, originalProgram.season);
        assert.strictEqual(savedProgram.episode, originalProgram.episode);
        assert.strictEqual(savedProgram.serverKey, originalProgram.serverKey);
        assert.strictEqual(savedProgram.duration, originalProgram.duration);
        assert.strictEqual(savedProgram.startTime, originalProgram.startTime);
        assert.deepStrictEqual(savedProgram.extra, originalProgram.extra);
        assert.strictEqual(savedProgram.$index, undefined);
    }
    assert.strictEqual(saved.programs[0].title, 'Synthetic episode 0');
    assert.strictEqual(saved.programs[PROGRAM_COUNT - 1].title,
        `Synthetic episode ${PROGRAM_COUNT - 1}`);
    assert.strictEqual(sourceChannel.programs[0].start, undefined,
        'decoration and serialization do not mutate the source program list');
    assert.strictEqual(sourceChannel.programs[PROGRAM_COUNT - 1].$index, undefined);

    const RealDate = global.Date;
    const fixedNow = Date.parse('2024-01-02T12:00:00.000Z');
    global.Date = class FixedDate extends RealDate {
        constructor(...args) { super(...(args.length ? args : [fixedNow])); }
        static now() { return fixedNow; }
    };
    let generated;
    let generatedAgain;
    try {
        const makeServerSchedule = () => ({
            period: DAY,
            timeZoneOffset: 0,
            lateness: DAY,
            maxDays: 1,
            pad: 1,
            flexPreference: 'end',
            slots: [{ time: 0, showId: 'tv.Synthetic Marathon', order: 'next' }],
        });
        generated = await calculateTimeSlots(sourcePrograms, makeServerSchedule());
        generatedAgain = await calculateTimeSlots(sourcePrograms, makeServerSchedule());
    } finally {
        global.Date = RealDate;
    }
    assert.ok(Array.isArray(generated.programs), 'real schedule service returns generated programs');
    assert.deepStrictEqual(generatedAgain, generated, 'fixed-time real generation is deterministic');
    assert.strictEqual(generated.startTime, '2024-01-02T00:00:00.000Z');
    assert.ok(generated.programs.length > 0 && generated.programs.length < PROGRAM_COUNT,
        'one-day generation stays within the service program limit');
    assert.strictEqual(generated.programs.reduce((sum, program) => sum + program.duration, 0), DAY,
        'real generated lineup spans exactly the one-day schedule');
    const generatedEpisodes = generated.programs.filter(program => !program.isOffline);
    assert.ok(generatedEpisodes.length > 0);
    assert.ok(generatedEpisodes.length < PROGRAM_COUNT);
    generatedEpisodes.forEach((program, index) => {
        const original = sourcePrograms[index];
        assert.strictEqual(program.key, original.key, `generated order at episode ${index}`);
        assert.strictEqual(program.title, original.title);
        assert.strictEqual(program.type, original.type);
        assert.strictEqual(program.showTitle, original.showTitle);
        assert.strictEqual(program.season, original.season);
        assert.strictEqual(program.episode, original.episode);
        assert.strictEqual(program.serverKey, original.serverKey);
        assert.strictEqual(program.duration, original.duration);
        assert.strictEqual(program.startTime, original.startTime);
        assert.deepStrictEqual(program.extra, original.extra);
    });

    app.unmount();
    console.log(`Large schedule/editor preservation passed (${PROGRAM_COUNT} programs); real server generated ${generatedEpisodes.length} episodes in ${generated.programs.length} output entries.`);
}

run().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
