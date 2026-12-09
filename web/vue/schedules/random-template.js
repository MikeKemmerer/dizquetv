const { select, commonSettings, footer, order, program } = require('./template-parts');

module.exports = `
<div v-if="visible">
  <div class="modal" role="dialog" style="display:block;background-color:rgba(0,0,0,.5)">
    <div class="modal-dialog modal-dialog-scrollable modal-xl" role="document"><div class="modal-content">
      <div class="modal-header"><h5 class="modal-title">Random Slots</h5></div>
      <div class="modal-body" v-if="loading"><p><span class="loader"></span> Generating lineup, please wait...</p></div>
      <div class="modal-body" v-else>
        <div class="form-row" v-for="(slot, i) in schedule.slots" :key="i">
          <div class="form-group col-md-2"><label>Duration <select class="custom-select form-control" v-model="slot.duration" @change="refreshSlots">
            <option v-for="o in durationOptions" :key="o.id" :value="o.id">{{ o.description }}</option>
          </select></label><small class="form-text text-danger">{{ slot.timeError }}</small></div>
          <div class="form-group col-md-5">${program}</div>
          <div class="form-group col-md-2"><label>Cooldown <select class="custom-select form-control" v-model="slot.cooldown" @change="refreshSlots">
            <option v-for="(o, j) in cooldownOptions" :key="j" :value="o.id">{{ o.description }}</option>
          </select></label></div>
          ${order}
          <div class="form-group col-md-1"><button type="button" class="btn btn-link form-control" @click="deleteSlot(i)" aria-label="Delete slot"><i class="text-danger fa fa-trash-alt"></i></button></div>
          <div class="form-group col-md-2"></div>
          <div class="form-group col-md-7" v-if="schedule.randomDistribution === 'weighted'">
            <label>Weight <input class="form-control-range custom-range" type="range" min="1" max="60000" v-model.number="slot.weight" @input="refreshSlots"></label>
          </div>
          <div class="form-group col-md-2" v-if="schedule.randomDistribution === 'weighted'">
            <label>% <input class="form-control flex-filler-percent" type="text" :value="slot.weightPercentage" readonly></label>
          </div>
        </div>
        <button type="button" class="btn btn-outline-secondary" @click="addSlot">Add Slot</button><hr>
        ${select('schedule.pad', 'padOptions', 'Pad times')}
        <small class="form-text text-muted">Adds Flex to give programs a nice-looking start time.</small>
        ${select('schedule.padStyle', 'padStyleOptions', 'What to pad?', 'v-show="schedule.pad !== 1"')}
        <small v-show="schedule.pad !== 1" class="form-text text-muted">Pad the start of slots or individual episodes.</small>
        ${select('schedule.flexPreference', 'flexOptions', 'What to do with flex?')}
        <small class="form-text text-muted">Distribute flex between videos or place it at the end of the slot.</small>
        <div class="form-group"><label>Random Distribution <select class="custom-select form-control" v-model="schedule.randomDistribution" @change="randomDistributionChanged">
          <option v-for="o in distributionOptions" :key="o.id" :value="o.id">{{ o.description }}</option>
        </select></label><small class="form-text text-muted">Uniform picks slots equally; weighted allows changing their relative likelihood.</small></div>
        <div class="form-group"><label>Maximum days to precalculate <input class="form-control" type="number" v-model.number="schedule.maxDays" min="1" max="3652" required></label>
          <small class="form-text text-muted">The schedule is also bounded by the maximum number of programs allowed in a channel.</small>
        </div>
      </div>
      ${footer}
    </div></div>
  </div>
</div>`;
