const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const days = ['Thursday', 'Friday', 'Saturday', 'Sunday', 'Monday', 'Tuesday', 'Wednesday'];
const option = (id, description) => ({ id, description });
const flexOptions = [option('distribute', 'Between videos'), option('end', 'End of the slot')];
const orderOptions = [option('next', 'Play Next'), option('shuffle', 'Shuffle')];
const padOptions = [
    option(1, 'Do not pad'),
    option(5 * MINUTE, '0:00, 0:05, 0:10, ..., 0:55'),
    option(10 * MINUTE, '0:00, 0:10, 0:20, ..., 0:50'),
    option(15 * MINUTE, '0:00, 0:15, 0:30, ..., 0:45'),
    option(30 * MINUTE, '0:00, 0:30'),
    option(HOUR, '0:00'),
];
const durationOptions = [
    ...[5, 10, 15, 20, 25, 30, 45].map(n => option(n * MINUTE, `${n} Minutes`)),
    option(HOUR, '1 Hour'),
    ...[90, 100].map(n => option(n * MINUTE, `${n} Minutes`)),
    ...[2, 3, 4, 5, 6, 8, 10, 12].map(n => option(n * HOUR, `${n} Hours`)),
    option(DAY, '1 Day'),
];
const cooldownOptions = [
    option(0, 'No cooldown'), option(MINUTE, '1 Minute'), ...durationOptions,
    option(2 * DAY, '2 Days'), option(3 * DAY + 12 * HOUR, '3.5 Days'), option(WEEK, '1 Week'),
];

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function showOptions(programs, getShowData) {
    const seen = new Set();
    const result = [];
    programs.forEach(program => {
        const show = getShowData(program);
        if (show.hasShow && !seen.has(show.showId)) {
            seen.add(show.showId);
            result.push({ ...show, id: show.showId, description: show.showDisplayName });
        }
    });
    result.push(option('flex.', 'Flex'));
    return result;
}

function restore(backup, options, random) {
    const schedule = clone(backup);
    if (schedule.pad === undefined) schedule.pad = 1;
    if (schedule.flexPreference === undefined) schedule.flexPreference = 'distribute';
    if (random) {
        if (schedule.padStyle === undefined) schedule.padStyle = 'slot';
        if (schedule.randomDistribution === undefined) schedule.randomDistribution = 'uniform';
    } else {
        if (schedule.period === undefined) schedule.period = DAY;
        schedule.fake = { time: -1 };
    }
    schedule.slots.forEach(slot => {
        if (!options.some(o => o.id == slot.showId)) {
            slot.showId = 'flex.';
            slot.order = 'shuffle';
        }
    });
    return schedule;
}

function makeBase(random) {
    return {
        props: {
            dizquetv: { type: Object, required: true },
            getShowData: { type: Function, required: true },
            linker: { type: Function, required: true },
            onDone: { type: Function, required: true },
        },
        data() {
            return {
                limit: 50000, visible: false, loading: false, error: null, badTimes: false,
                schedule: this.newSchedule(), programs: [], showOptions: [], hadBackup: false,
                flexOptions, orderOptions, padOptions: random
                    ? [padOptions[0], option(MINUTE, '0:00, 0:01, 0:02, ..., 0:59'), ...padOptions.slice(1)]
                    : padOptions,
            };
        },
        mounted() {
            this.linker({ startDialog: this.startDialog });
        },
        methods: {
            newSchedule() {
                return random
                    ? { maxDays: 365, flexPreference: 'distribute', padStyle: 'slot', randomDistribution: 'uniform', slots: [], pad: 1 }
                    : { period: DAY, lateness: 0, maxDays: 365, flexPreference: 'distribute', slots: [], pad: 1, fake: { time: -1 } };
            },
            startDialog(programs, limit, backup, instant) {
                this.limit = limit;
                this.programs = programs;
                this.schedule = this.newSchedule();
                this.showOptions = showOptions(programs, this.getShowData);
                this.hadBackup = backup !== undefined;
                this.error = null;
                this.badTimes = false;
                if (!random) {
                    this.editedTime = null;
                    this.addedTime = null;
                }
                if (this.hadBackup) {
                    this.schedule = restore(backup, this.showOptions, random);
                    this.refreshSlots();
                }
                this.visible = true;
                if (instant) return this.finished(false, true);
            },
            async finished(cancel, fromInstant) {
                this.error = null;
                if (cancel) {
                    this.visible = false;
                    return;
                }
                if (this.schedule.slots.length === 0) {
                    this.onDone(null);
                    this.visible = false;
                    return;
                }
                try {
                    this.loading = true;
                    if (!random) this.schedule.timeZoneOffset = new Date().getTimezoneOffset();
                    const start = Date.now();
                    const result = await this.dizquetv[random ? 'calculateRandomSlots' : 'calculateTimeSlots'](this.programs, this.schedule);
                    const delay = Math.max(0, 250 - (Date.now() - start));
                    if (fromInstant && delay) await new Promise(resolve => setTimeout(resolve, delay));
                    if (random) this.schedule.slots.forEach(slot => { delete slot.weightPercentage; });
                    else delete this.schedule.fake;
                    result.schedule = this.schedule;
                    this.onDone(result);
                    this.visible = false;
                } catch (err) {
                    console.error('Unable to generate channel lineup', err);
                    this.error = 'There was an error processing the schedule';
                } finally {
                    this.loading = false;
                }
            },
            deleteSlot(index) {
                this.schedule.slots.splice(index, 1);
                this.refreshSlots();
            },
            canShowSlot(slot) { return slot.showId !== 'flex.' && !slot.showId.startsWith('redirect.'); },
            disableCreateLineup() {
                const days = this.schedule.maxDays;
                return this.badTimes || days === '' || days == null || !Number.isFinite(Number(days)) ||
                    Number(days) < 1 || Number(days) > 3652 || this.schedule.slots.length === 0;
            },
            hideCreateLineup() {
                return this.disableCreateLineup() && this.schedule.slots.length === 0 && this.hadBackup;
            },
            showResetSlots() { return this.hideCreateLineup(); },
        },
    };
}

module.exports = { MINUTE, HOUR, DAY, WEEK, days, option, durationOptions, cooldownOptions, makeBase, clone };
