// Captured from the legacy editors; the 2 Days cooldown reflects the Vue fix.
const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const option = (id, description) => ({ id, description });
const flexOptions = [option('distribute', 'Between videos'), option('end', 'End of the slot')];
const orderOptions = [option('next', 'Play Next'), option('shuffle', 'Shuffle')];
const timePadOptions = [
    option(1, 'Do not pad'), option(5 * MINUTE, '0:00, 0:05, 0:10, ..., 0:55'),
    option(10 * MINUTE, '0:00, 0:10, 0:20, ..., 0:50'),
    option(15 * MINUTE, '0:00, 0:15, 0:30, ..., 0:45'),
    option(30 * MINUTE, '0:00, 0:30'), option(HOUR, '0:00'),
];
const durationOptions = [
    option(5 * MINUTE, '5 Minutes'), option(10 * MINUTE, '10 Minutes'),
    option(15 * MINUTE, '15 Minutes'), option(20 * MINUTE, '20 Minutes'),
    option(25 * MINUTE, '25 Minutes'), option(30 * MINUTE, '30 Minutes'),
    option(45 * MINUTE, '45 Minutes'), option(HOUR, '1 Hour'),
    option(90 * MINUTE, '90 Minutes'), option(100 * MINUTE, '100 Minutes'),
    option(2 * HOUR, '2 Hours'), option(3 * HOUR, '3 Hours'),
    option(4 * HOUR, '4 Hours'), option(5 * HOUR, '5 Hours'),
    option(6 * HOUR, '6 Hours'), option(8 * HOUR, '8 Hours'),
    option(10 * HOUR, '10 Hours'), option(12 * HOUR, '12 Hours'), option(DAY, '1 Day'),
];
const timeSchedule = {
    period: DAY, lateness: 0, maxDays: 365, flexPreference: 'distribute',
    slots: [], pad: 1, fake: { time: -1 },
};

module.exports = {
    timeOptions: {
        periodOptions: [option(DAY, 'Daily'), option(7 * DAY, 'Weekly')],
        latenessOptions: [
            option(0, 'Do not allow'), option(5 * MINUTE, '5 minutes'),
            option(10 * MINUTE, '10 minutes'), option(15 * MINUTE, '15 minutes'),
            option(HOUR, '1 hour'), option(2 * HOUR, '2 hours'),
            option(3 * HOUR, '3 hours'), option(4 * HOUR, '4 hours'),
            option(8 * HOUR, '8 hours'), option(DAY, "I don't care about lateness"),
        ],
        padOptions: timePadOptions, flexOptions, orderOptions,
    },
    timeSchedule,
    weeklySchedule: {
        ...timeSchedule, period: 7 * DAY,
        slots: Array.from({ length: 7 }, (_, day) => ({ time: day * DAY + MINUTE, showId: 'flex.', order: 'next' })),
    },
    dailySchedule: {
        ...timeSchedule, slots: [{ time: MINUTE, showId: 'flex.', order: 'next' }],
    },
    randomOptions: {
        durationOptions,
        padOptions: [timePadOptions[0], option(MINUTE, '0:00, 0:01, 0:02, ..., 0:59'), ...timePadOptions.slice(1)],
        padStyleOptions: [option('episode', 'Pad Episodes'), option('slot', 'Pad Slots')],
        distributionOptions: [option('uniform', 'Uniform'), option('weighted', 'Weighted')],
        flexOptions, orderOptions,
        cooldownOptions: [
            option(0, 'No cooldown'), option(MINUTE, '1 Minute'), ...durationOptions,
            option(2 * DAY, '2 Days'), option(3.5 * DAY, '3.5 Days'), option(7 * DAY, '1 Week'),
        ],
    },
    weightedSchedule: {
        maxDays: 365, flexPreference: 'distribute', padStyle: 'slot', randomDistribution: 'weighted',
        slots: [{ duration: 30 * MINUTE, showId: 'flex.', order: 'next', cooldown: 0, weight: 300, weightPercentage: '100.00%' }],
        pad: 1,
    },
};
