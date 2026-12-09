const select = (model, options, label, extra = '') => `
<div class="form-group" ${extra}>
  <label>${label}<select class="custom-select form-control" v-model="${model}">
    <option v-for="(o, i) in ${options}" :key="i" :value="o.id">{{ o.description }}</option>
  </select></label>
</div>`;

const commonSettings = `
${select('schedule.flexPreference', 'flexOptions', 'What to do with flex?')}
<small class="form-text text-muted">Distribute flex between videos or place it at the end of the slot.</small>
<div class="form-group">
  <label>Maximum days to precalculate
    <input class="form-control" type="number" v-model.number="schedule.maxDays" min="1" max="3652" required>
  </label>
  <small class="form-text text-muted">The schedule is also bounded by the maximum number of programs allowed in a channel.</small>
</div>`;

const footer = `
<div class="modal-footer" v-if="!loading">
  <div class="text-danger small">{{ error }}</div>
  <button type="button" class="btn btn-sm btn-link" @click="finished(true)">Cancel</button>
  <button v-if="!hideCreateLineup()" :disabled="disableCreateLineup()" type="button" class="btn btn-sm btn-primary" @click="finished(false)">Create Lineup</button>
  <button v-if="showResetSlots()" type="button" class="btn btn-sm btn-danger" @click="finished(false)">Reset Slots</button>
</div>`;

const order = `
<div class="form-group col-md-2" v-show="canShowSlot(slot)">
  <label>Order <select class="custom-select form-control" v-model="slot.order" @change="refreshSlots" :disabled="slot.showId === 'movie.'">
    <option v-for="o in orderOptions" :key="o.id" :value="o.id">{{ o.description }}</option>
  </select></label>
</div>`;

const program = `
<label>Program <select class="custom-select form-control" v-model="slot.showId" @change="refreshSlots">
  <option v-for="o in showOptions" :key="o.id" :value="o.id">{{ o.description }}</option>
</select></label>`;

module.exports = { select, commonSettings, footer, order, program };
