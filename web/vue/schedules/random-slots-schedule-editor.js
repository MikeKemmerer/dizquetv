const { MINUTE, durationOptions, cooldownOptions, option, makeBase } = require('./shared');
const base = makeBase(true);

module.exports = {
    ...base,
    name: 'RandomSlotsScheduleEditor',
    data() {
        return {
            ...base.data.call(this), durationOptions, cooldownOptions,
            distributionOptions: [option('uniform', 'Uniform'), option('weighted', 'Weighted')],
            padStyleOptions: [option('episode', 'Pad Episodes'), option('slot', 'Pad Slots')],
        };
    },
    methods: {
        ...base.methods,
        addSlot() {
            this.schedule.slots.push({
                duration: 30 * MINUTE, showId: 'flex.', order: 'next', cooldown: 0,
                weight: this.schedule.randomDistribution === 'uniform' ? 1 : 300,
            });
            this.refreshSlots();
        },
        refreshSlots() {
            const slots = this.schedule.slots;
            let sum = 0;
            slots.forEach(slot => {
                if (!Number.isFinite(slot.weight) || slot.weight <= 0) {
                    slot.weight = this.schedule.randomDistribution === 'uniform' ? 1 : 300;
                }
                sum += slot.weight;
            });
            slots.forEach(slot => {
                if (slot.showId === 'movie.') slot.order = 'shuffle';
                if (isNaN(slot.cooldown)) slot.cooldown = 0;
                slot.weightPercentage = (100 * slot.weight / sum).toFixed(2) + '%';
            });
        },
        randomDistributionChanged() {
            this.schedule.slots.forEach(slot => { slot.weight = this.schedule.randomDistribution === 'uniform' ? 1 : 300; });
            this.refreshSlots();
        },
    },
    template: require('./random-template'),
};
