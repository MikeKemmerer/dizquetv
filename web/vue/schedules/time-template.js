const { select, commonSettings, footer, order, program } = require('./template-parts');

module.exports = `
<div v-if="visible">
  <div class="modal" role="dialog" style="display:block;background-color:rgba(0,0,0,.5)">
    <div class="modal-dialog modal-dialog-scrollable modal-xl" role="document"><div class="modal-content">
      <div class="modal-header"><h5 class="modal-title">Time Slots</h5></div>
      <div class="modal-body" v-if="loading"><p><span class="loader"></span> Generating lineup, please wait...</p></div>
      <div class="modal-body" v-else>
        <div class="form-row" v-for="(slot, i) in schedule.slots" :key="i">
          <div class="form-group" :class="isWeekly() ? 'col-md-3' : 'col-md-2'">
            <label>Time <button type="button" class="btn btn-outline-secondary form-control" @click="editTime(i)">{{ displayTime(slot.time) }}</button></label>
            <small class="form-text text-danger">{{ slot.timeError }}</small>
          </div>
          <div class="form-group" :class="isWeekly() ? 'col-md-6' : 'col-md-7'">${program}</div>
          ${order}
          <div class="form-group col-md-1"><button type="button" class="btn btn-link form-control" @click="deleteSlot(i)" aria-label="Delete slot"><i class="text-danger fa fa-trash-alt"></i></button></div>
        </div>
        <button type="button" class="btn btn-outline-secondary" @click="addSlot">Add Slot</button><hr>
        <div class="form-group"><label>Period <select class="custom-select form-control" v-model="schedule.period" @change="periodChanged">
          <option v-for="o in periodOptions" :key="o.id" :value="o.id">{{ o.description }}</option>
        </select></label><small class="form-text text-muted">Daily slots are repeated seven times when switching to weekly. Switching to daily deletes duplicate times.</small></div>
        ${select('schedule.lateness', 'latenessOptions', 'Maximum lateness')}
        <small class="form-text text-muted">Programs may play late; if too late, Flex is scheduled instead.</small>
        ${select('schedule.pad', 'padOptions', 'Pad times')}
        <small class="form-text text-muted">Adds Flex to give programs a nice-looking start time.</small>
        ${commonSettings}
      </div>
      ${footer}
    </div></div>
  </div>
  <TimeEditor :slot="editedTime" @done="finishedTimeEdit" @cancel="editedTime = null" />
  <TimeEditor :slot="addedTime" @done="finishedAddingTime" @cancel="addedTime = null" />
</div>`;
