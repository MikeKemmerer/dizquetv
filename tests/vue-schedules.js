const assert = require('assert');
const Vue = require('vue');
const { parse } = require('@vue/compiler-dom');
const { TimeSlotsScheduleEditor: Time, RandomSlotsScheduleEditor: Random, TimeSlotsTimeEditor: TimeEditor } = require('../web/vue/schedules');
const { DAY, WEEK, MINUTE } = require('../web/vue/schedules/shared');
const getShowData = require('../web/services/get-show-data')();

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

function mount(component, api) {
    let linker;
    const done = [];
    const app = renderer.createApp(component, { dizquetv: api, getShowData,
        linker: value => { linker = value; }, onDone: value => done.push(value) });
    const root = node('root');
    const vm = app.mount(root);
    assert.ok(linker && typeof linker.startDialog === 'function');
    return { vm, linker, done, root, app };
}
function plain(value) { return JSON.parse(JSON.stringify(value)); }
function textTree(el) { return [el.text, ...el.children.map(textTree)].join(' '); }
function findNode(el, predicate) {
    if (predicate(el)) return el;
    for (const child of el.children) {
        const found = findNode(child, predicate);
        if (found) return found;
    }
}
function legacy(path, api) {
    let linker;
    const scope = { linker: value => { linker = value; }, onDone() {} };
    const timeout = callback => { if (callback) callback(); };
    require(path)(timeout, api, getShowData).link(scope);
    return { scope, linker };
}

async function run() {
    for (const component of [Time, Random, TimeEditor]) {
        parse(component.template);
        assert.strictEqual(typeof Vue.compile(component.template), 'function');
    }
    const programs = [
        { type: 'episode', showTitle: 'Synthetic', season: 1, episode: 1, duration: 1800000 },
        { type: 'episode', showTitle: 'Synthetic', season: 1, episode: 2, duration: 1800000 },
        { type: 'movie', title: 'Synthetic movie', key: 'movie', duration: 1800000 },
        { isOffline: true, type: 'redirect', channel: 5, duration: 1000 },
        { isOffline: true, duration: 1000 },
    ];
    const calls = [];
    const api = {
        calculateTimeSlots: async (p, s) => { calls.push(['time', plain(p), plain(s)]); return { programs: [{ title: 'generated' }], startTime: 123 }; },
        calculateRandomSlots: async (p, s) => { calls.push(['random', plain(p), plain(s)]); return { programs: [{ title: 'generated random' }], startTime: 456 }; },
    };
    const t = mount(Time, api);
    t.linker.startDialog(programs, 500);
    await Vue.nextTick();
    assert.ok(textTree(t.root).includes('Time Slots'));
    assert.deepStrictEqual(t.vm.showOptions.map(o => o.id), ['tv.Synthetic', 'movie.', 'redirect.5', 'flex.']);
    assert.strictEqual(t.vm.disableCreateLineup(), true);
    findNode(t.root, el => el.type === 'button' && el.text === 'Add Slot').onClick();
    await Vue.nextTick();
    assert.ok(textTree(t.root).includes('New time slot'));
    findNode(t.root, el => el.type === 'button' && el.text === 'Done').onClick();
    assert.strictEqual(t.vm.schedule.slots[0].time, 0);
    t.vm.finishedAddingTime({ time: 60000 });
    t.vm.finishedAddingTime({ time: 0 });
    assert.strictEqual(t.vm.badTimes, true);
    assert.strictEqual(t.vm.schedule.slots[0].timeError, 'Please select a unique time.');
    t.vm.finishedTimeEdit({ index: 1, time: 120000 });
    assert.strictEqual(t.vm.badTimes, false);
    t.vm.schedule.slots[0].showId = 'movie.';
    t.vm.refreshSlots();
    assert.strictEqual(t.vm.schedule.slots[0].order, 'shuffle');
    assert.strictEqual(t.vm.canShowSlot({ showId: 'redirect.5' }), false);
    t.vm.schedule.period = WEEK;
    t.vm.periodChanged();
    assert.strictEqual(t.vm.schedule.slots.length, 21);
    assert.deepStrictEqual(t.vm.schedule.slots.map(s => s.time), Array.from({ length: 7 }, (_, day) => [0, 60000, 120000].map(time => day * DAY + time)).flat());
    t.vm.schedule.period = DAY;
    t.vm.periodChanged();
    assert.deepStrictEqual(t.vm.schedule.slots.map(s => s.time), [0, 60000, 120000]);
    t.vm.finishedAddingTime({ time: 0 });
    t.vm.deleteSlot(0);
    assert.strictEqual(t.vm.badTimes, false);
    assert.ok(t.vm.schedule.slots.every(slot => !slot.timeError));
    for (const invalid of ['', null, 0, 3653]) {
        t.vm.schedule.maxDays = invalid;
        assert.strictEqual(t.vm.disableCreateLineup(), true);
    }
    t.vm.schedule.maxDays = 1;
    assert.strictEqual(t.vm.disableCreateLineup(), false);
    await t.vm.finished(false);
    assert.strictEqual(calls[0][0], 'time');
    assert.strictEqual(calls[0][2].timeZoneOffset, new Date().getTimezoneOffset());
    assert.ok(calls[0][2].fake);
    assert.strictEqual(t.done[0].schedule.fake, undefined);
    assert.strictEqual(t.vm.visible, false);

    const backup = { slots: [{ time: 0, showId: 'tv.Missing', order: 'next' }], lateness: 0, maxDays: 2 };
    t.linker.startDialog(programs, 2, backup);
    assert.strictEqual(backup.slots[0].showId, 'tv.Missing');
    assert.deepStrictEqual(plain(t.vm.schedule.slots[0]), { time: 0, showId: 'flex.', order: 'shuffle' });
    assert.strictEqual(t.vm.schedule.period, DAY);
    assert.strictEqual(t.vm.schedule.pad, 1);
    t.vm.deleteSlot(0);
    assert.strictEqual(t.vm.showResetSlots(), true);
    await t.vm.finished(false);
    assert.strictEqual(t.done[1], null);
    t.linker.startDialog(programs, 1);
    t.vm.addSlot();
    await t.vm.finished(true);
    assert.strictEqual(t.done.length, 2);
    t.linker.startDialog(programs, 1);
    assert.strictEqual(t.vm.addedTime, null);
    t.linker.startDialog(programs, 1, { period: WEEK, maxDays: 1, slots: [
        { time: 3 * DAY + MINUTE, showId: 'flex.', order: 'next' },
        { time: 4 * DAY + MINUTE, showId: 'flex.', order: 'next' },
    ] });
    t.vm.schedule.period = DAY;
    t.vm.periodChanged();
    assert.deepStrictEqual(t.vm.schedule.slots.map(slot => slot.time), [MINUTE]);
    t.linker.startDialog(programs, 1, { maxDays: 1, slots: [
        { time: 0, showId: 'flex.', order: 'next' },
        { time: 0, showId: 'flex.', order: 'next' },
    ] });
    assert.strictEqual(t.vm.disableCreateLineup(), true);
    t.vm.deleteSlot(0);
    assert.strictEqual(t.vm.disableCreateLineup(), false);

    const r = mount(Random, api);
    r.linker.startDialog(programs, 500);
    r.vm.addSlot();
    r.vm.addSlot();
    assert.strictEqual(r.vm.schedule.slots[0].duration, 30 * MINUTE);
    r.vm.schedule.randomDistribution = 'weighted';
    r.vm.randomDistributionChanged();
    r.vm.schedule.slots[0].weight = 100;
    r.vm.schedule.slots[1].weight = 300;
    r.vm.schedule.slots[1].showId = 'movie.';
    r.vm.schedule.slots[1].cooldown = NaN;
    r.vm.refreshSlots();
    assert.deepStrictEqual(r.vm.schedule.slots.map(s => s.weightPercentage), ['25.00%', '75.00%']);
    assert.strictEqual(r.vm.schedule.slots[1].order, 'shuffle');
    assert.strictEqual(r.vm.schedule.slots[1].cooldown, 0);
    await Vue.nextTick();
    assert.ok(textTree(r.root).includes('Random Distribution'));
    await r.vm.finished(false);
    assert.strictEqual(calls[1][0], 'random');
    assert.strictEqual(calls[1][2].slots[0].weightPercentage, '25.00%');
    assert.strictEqual(r.done[0].schedule.slots[0].weightPercentage, undefined);
    assert.strictEqual(r.done[0].schedule.slots[0].weight, 100);
    r.linker.startDialog(programs, 5, { maxDays: 1, slots: [{ showId: 'missing', duration: MINUTE }] });
    assert.strictEqual(r.vm.schedule.padStyle, 'slot');
    assert.strictEqual(r.vm.schedule.randomDistribution, 'uniform');
    assert.strictEqual(r.vm.schedule.slots[0].showId, 'flex.');
    r.vm.schedule.randomDistribution = 'uniform';
    r.vm.randomDistributionChanged();
    assert.strictEqual(r.vm.schedule.slots[0].weight, 1);
    r.vm.schedule.randomDistribution = 'weighted';
    r.vm.randomDistributionChanged();
    await Vue.nextTick();
    findNode(r.root, el => el.type === 'button' && el.text === 'Add Slot').onClick();
    assert.deepStrictEqual(r.vm.schedule.slots.map(slot => slot.weight), [300, 300]);
    assert.deepStrictEqual(r.vm.schedule.slots.map(slot => slot.weightPercentage), ['50.00%', '50.00%']);
    r.vm.deleteSlot(0);
    assert.strictEqual(r.vm.schedule.slots[0].weightPercentage, '100.00%');
    assert.strictEqual(r.vm.cooldownOptions.find(o => o.description === '2 Days').id, 2 * DAY);
    r.linker.startDialog(programs, 5, { maxDays: 1, randomDistribution: 'weighted', slots: [
        { showId: 'flex.', duration: MINUTE, cooldown: 0 },
        { showId: 'flex.', duration: MINUTE, cooldown: 0, weight: 600 },
    ] });
    assert.deepStrictEqual(r.vm.schedule.slots.map(slot => slot.weightPercentage), ['33.33%', '66.67%']);

    // Compare options and state transitions with the still-shipped Angular editors.
    global.angular = { toJson: JSON.stringify };
    const oldTime = legacy('../web/directives/time-slots-schedule-editor', api);
    const oldRandom = legacy('../web/directives/random-slots-schedule-editor', api);
    oldTime.linker.startDialog(programs, 500);
    t.linker.startDialog(programs, 500);
    for (const key of ['periodOptions', 'latenessOptions', 'padOptions', 'flexOptions', 'orderOptions']) {
        assert.deepStrictEqual(plain(t.vm[key]), oldTime.scope[key], key);
    }
    assert.deepStrictEqual(plain(t.vm.schedule), oldTime.scope.schedule);
    oldTime.scope.finishedAddingTime({ time: 60000 });
    t.vm.finishedAddingTime({ time: 60000 });
    oldTime.scope.schedule.period = WEEK;
    t.vm.schedule.period = WEEK;
    oldTime.scope.periodChanged();
    t.vm.periodChanged();
    assert.deepStrictEqual(plain(t.vm.schedule), oldTime.scope.schedule);
    oldTime.scope.schedule.period = DAY;
    t.vm.schedule.period = DAY;
    oldTime.scope.periodChanged();
    t.vm.periodChanged();
    assert.deepStrictEqual(plain(t.vm.schedule), oldTime.scope.schedule);
    oldRandom.linker.startDialog(programs, 500);
    r.linker.startDialog(programs, 500);
    for (const key of ['durationOptions', 'padOptions', 'padStyleOptions', 'distributionOptions', 'flexOptions', 'orderOptions']) {
        assert.deepStrictEqual(plain(r.vm[key]), oldRandom.scope[key], key);
    }
    const oldCooldown = plain(oldRandom.scope.cooldownOptions);
    oldCooldown.find(o => o.description === '2 Days').id = 2 * DAY;
    assert.deepStrictEqual(plain(r.vm.cooldownOptions), oldCooldown);
    oldRandom.scope.addSlot();
    r.vm.addSlot();
    oldRandom.scope.schedule.randomDistribution = 'weighted';
    r.vm.schedule.randomDistribution = 'weighted';
    oldRandom.scope.randomDistributionChanged();
    r.vm.randomDistributionChanged();
    assert.deepStrictEqual(plain(r.vm.schedule), oldRandom.scope.schedule);
    delete global.angular;

    const nestedDone = [];
    const nested = renderer.createApp(TimeEditor, {
        slot: { title: 'Edit', time: 4 * DAY + 12 * 3600000 + 34 * MINUTE + 56000, isWeekly: true },
        onDone: slot => nestedDone.push(slot),
    });
    const editor = nested.mount(node('root'));
    assert.deepStrictEqual([editor.edited.w, editor.edited.h, editor.edited.m, editor.edited.s], [4, 12, 34, 56]);
    editor.edited.s = 61;
    editor.finished();
    assert.strictEqual(editor.error, 'Invalid seconds');
    editor.edited.s = 5;
    editor.finished();
    assert.strictEqual(nestedDone[0].time, 4 * DAY + 12 * 3600000 + 34 * MINUTE + 5000);
    nested.unmount();

    const failure = mount(Time, { calculateTimeSlots: async () => { throw new Error('synthetic error'); } });
    failure.linker.startDialog(programs, 5, backup);
    const originalError = console.error;
    console.error = () => {};
    try { await failure.vm.finished(false); } finally { console.error = originalError; }
    assert.strictEqual(failure.vm.error, 'There was an error processing the schedule');
    assert.strictEqual(failure.vm.visible, true);
    assert.strictEqual(failure.vm.loading, false);
    assert.strictEqual(failure.done.length, 0);
    const start = Date.now();
    await r.linker.startDialog(programs, 5, { maxDays: 1, slots: [{ showId: 'flex.', duration: MINUTE, cooldown: 0, weight: 1 }] }, true);
    assert.ok(Date.now() - start >= 230);
    assert.strictEqual(r.done.length, 2);

    // Exercise the real generation services behind an HTTP-like JSON boundary.
    const serverApi = {
        calculateTimeSlots: (p, s) => require('../src/services/time-slots-service')(plain(p), plain(s)),
        calculateRandomSlots: (p, s) => require('../src/services/random-slots-service')(plain(p), plain(s)),
    };
    const realTime = mount(Time, serverApi);
    realTime.linker.startDialog([], 10);
    realTime.vm.finishedAddingTime({ time: 0 });
    realTime.vm.schedule.maxDays = 1;
    await realTime.vm.finished(false);
    assert.ok(realTime.done[0].programs.length > 0);
    assert.strictEqual(realTime.done[0].programs[0].isOffline, true);
    assert.strictEqual(realTime.done[0].schedule.slots[0].time, 0);
    realTime.linker.startDialog([{ ...programs[0], key: 'synthetic-episode', serverKey: 'synthetic-server' }], 10);
    realTime.vm.finishedAddingTime({ time: 0 });
    realTime.vm.schedule.slots[0].showId = 'tv.Synthetic';
    realTime.vm.schedule.maxDays = 1;
    realTime.vm.schedule.lateness = DAY;
    await realTime.vm.finished(false);
    assert.ok(realTime.done[1].programs.some(p => p.type === 'episode' && p.key === 'synthetic-episode'));
    realTime.linker.startDialog([], 10, { period: WEEK, lateness: 0, maxDays: 1, slots: [
        { time: 3 * DAY + MINUTE, showId: 'flex.', order: 'next' },
    ] });
    realTime.vm.schedule.period = DAY;
    realTime.vm.periodChanged();
    await realTime.vm.finished(false);
    assert.ok(realTime.done[2].programs.length > 0);
    const realRandom = mount(Random, serverApi);
    realRandom.linker.startDialog([], 10);
    realRandom.vm.addSlot();
    realRandom.vm.schedule.maxDays = 1;
    await realRandom.vm.finished(false);
    assert.ok(realRandom.done[0].programs.length > 0);
    assert.strictEqual(realRandom.done[0].programs[0].isOffline, true);
    realTime.app.unmount(); realRandom.app.unmount();
    t.app.unmount(); r.app.unmount(); failure.app.unmount();
    console.log('Vue schedule editor tests passed.');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
