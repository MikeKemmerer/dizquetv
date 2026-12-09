const { DAY, HOUR, MINUTE, days, clone } = require('./shared');

module.exports = {
    name: 'TimeSlotsTimeEditor',
    props: { slot: { type: Object, default: null } },
    emits: ['done', 'cancel'],
    data() {
        return {
            edited: null, error: null, errorTimer: null,
            days, hours: Array.from({ length: 24 }, (_, i) => i),
            minutes: [15, 5, 1].flatMap(step => Array.from({ length: 60 / step }, (_, i) => i * step)),
        };
    },
    watch: {
        slot: {
            immediate: true,
            handler(slot) {
                this.error = null;
                if (!slot) { this.edited = null; return; }
                const t = Math.floor(slot.time % DAY / 1000);
                this.edited = { ...slot, w: Math.floor(slot.time / DAY) % 7,
                    h: Math.floor(t / 3600), m: Math.floor(t / 60) % 60, s: t % 60 };
            },
        },
    },
    beforeUnmount() { clearTimeout(this.errorTimer); },
    methods: {
        pad(n) { return String(n).padStart(2, '0'); },
        finished() {
            const slot = this.edited;
            this.error = null;
            if (isNaN(slot.h) || slot.h < 0 || slot.h > 23) this.error = 'Invalid hour of the day';
            if (isNaN(slot.m) || slot.m < 0 || slot.m > 59) this.error = 'Invalid minutes';
            if (isNaN(slot.s) || slot.s < 0 || slot.s > 59) this.error = 'Invalid seconds';
            if (isNaN(slot.w) || slot.w < 0 || slot.w > 6) this.error = 'Invalid day';
            if (this.error) {
                clearTimeout(this.errorTimer);
                this.errorTimer = setTimeout(() => { this.error = null; }, 30000);
                return;
            }
            slot.time = slot.w * DAY + slot.h * HOUR + slot.m * MINUTE + slot.s * 1000;
            this.$emit('done', clone(slot));
        },
    },
    template: `
<div v-if="edited" class="modal" role="dialog" style="display:block;background-color:rgba(0,0,0,.5)">
  <div class="modal-dialog modal-dialog-scrollable" role="document"><div class="modal-content">
    <div class="modal-header"><h5 class="modal-title">{{ edited.title }}</h5></div>
    <div class="modal-body container">
      <div class="form-row" v-if="edited.isWeekly"><div class="form-group col-sm-auto">
        <label>Day <select class="custom-select form-control" v-model="edited.w">
          <option v-for="(day, i) in days" :key="i" :value="i">{{ day }}</option>
        </select></label>
      </div></div>
      <div class="form-row">
        <div class="form-group col-sm-auto"><label>Hour <select class="custom-select form-control" v-model="edited.h">
          <option v-for="h in hours" :key="h" :value="h">{{ pad(h) }}</option>
        </select></label></div>
        <div class="form-group col-sm-auto"><label>Minutes <select class="custom-select form-control" v-model="edited.m">
          <option v-for="(m, i) in minutes" :key="i" :value="m">{{ pad(m) }}</option>
        </select></label></div>
        <div class="form-group col-sm-auto"><label>Seconds <select class="custom-select form-control" v-model="edited.s">
          <option v-for="(s, i) in minutes" :key="i" :value="s">{{ pad(s) }}</option>
        </select></label></div>
      </div>
      <div class="text-danger" v-if="error">{{ error }}</div>
    </div>
    <div class="modal-footer"><button type="button" class="btn btn-sm btn-link" @click="$emit('cancel')">Cancel</button>
      <button type="button" class="btn btn-sm btn-primary" @click="finished">Done</button></div>
  </div></div>
</div>`,
};
