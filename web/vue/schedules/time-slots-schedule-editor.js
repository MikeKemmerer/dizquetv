const { DAY, HOUR, WEEK, days, option, makeBase, clone } = require('./shared');
const TimeEditor = require('./time-editor');
const base = makeBase(false);

module.exports = {
    ...base,
    name: 'TimeSlotsScheduleEditor',
    components: { TimeEditor },
    data() {
        return {
            ...base.data.call(this), editedTime: null, addedTime: null,
            periodOptions: [option(DAY, 'Daily'), option(WEEK, 'Weekly')],
            latenessOptions: [
                option(0, 'Do not allow'), ...[5, 10, 15].map(n => option(n * 60000, `${n} minutes`)),
                ...[1, 2, 3, 4, 8].map(n => option(n * HOUR, `${n} ${n === 1 ? 'hour' : 'hours'}`)),
                option(DAY, "I don't care about lateness"),
            ],
        };
    },
    methods: {
        ...base.methods,
        isWeekly() { return this.schedule.period === WEEK; },
        periodChanged() {
            if (this.isWeekly()) {
                const length = this.schedule.slots.length;
                for (let i = 0; i < length; i++) {
                    this.schedule.slots[i].time %= DAY;
                    for (let j = 1; j < 7; j++) {
                        const slot = clone(this.schedule.slots[i]);
                        slot.time += j * DAY;
                        this.schedule.slots.push(slot);
                    }
                }
            } else {
                const seen = new Set();
                this.schedule.slots = this.schedule.slots.filter(slot => {
                    const time = slot.time % DAY;
                    if (seen.has(time)) return false;
                    seen.add(time);
                    slot.time = time;
                    return true;
                });
            }
            this.refreshSlots();
        },
        editTime(index) {
            const slot = this.schedule.slots[index];
            const show = this.showOptions.find(o => o.id == slot.showId);
            this.editedTime = { time: slot.time, index, isWeekly: this.isWeekly(), title: show ? show.description : 'Uknown' };
        },
        addSlot() { this.addedTime = { time: 0, index: -1, isWeekly: this.isWeekly(), title: 'New time slot' }; },
        finishedTimeEdit(slot) {
            this.schedule.slots[slot.index].time = slot.time;
            this.editedTime = null;
            this.refreshSlots();
        },
        finishedAddingTime(slot) {
            this.schedule.slots.push({ time: slot.time, showId: 'flex.', order: 'next' });
            this.addedTime = null;
            this.refreshSlots();
        },
        displayTime(t) {
            const d = new Date(this.isWeekly() ? t % DAY : t);
            d.setMilliseconds(0);
            return (this.isWeekly() ? days[Math.floor(t / DAY)].substring(0, 3) + ' ' : '') +
                d.toLocaleTimeString([], { timeZone: 'UTC' });
        },
        refreshSlots() {
            const slots = this.schedule.slots;
            for (let i = 0; i < slots.length; i++) {
                for (let j = i + 1; j < slots.length; j++) {
                    if (slots[j].time < slots[i].time) [slots[i], slots[j]] = [slots[j], slots[i]];
                }
                if (slots[i].showId === 'movie.') slots[i].order = 'shuffle';
            }
            this.badTimes = false;
            slots.forEach((slot, i) => {
                if ((i > 0 && slot.time == slots[i - 1].time) ||
                    (i + 1 < slots.length && slot.time == slots[i + 1].time)) {
                    this.badTimes = true;
                    slot.timeError = 'Please select a unique time.';
                } else delete slot.timeError;
            });
        },
    },
    template: require('./time-template'),
};
