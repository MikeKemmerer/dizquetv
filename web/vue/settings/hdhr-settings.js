const setNumberInput = require('./number-input');
const template = `
<section>
  <div class="page-heading"><h5>HDHR Settings</h5><div class="action-group">
    <button class="btn btn-sm btn-warning" @click="resetSettings(settings)">Reset Options</button>
    <button class="btn btn-sm btn-success" @click="updateSettings(settings)">Update</button>
  </div></div>
  <div v-if="settings" class="row"><div class="col-sm-6"><h6>Auto-Discovery</h6>
    <div class="form-check"><input id="ad" type="checkbox" class="form-check-input" v-model="settings.autoDiscovery"><label for="ad">Enable SSDP server</label></div>
    <p class="text-center text-info">* Restart required</p></div>
    <div class="col-sm-6"><h6>Tuner Count <span class="pull-right text-danger">{{ error && error.tunerCount }}</span></h6>
    <input type="number" class="form-control form-control-sm" :value="settings.tunerCount" @input="setNumberInput(settings, 'tunerCount', $event)"></div>
  </div>
</section>`;

module.exports = {
    name: 'HdhrSettings',
    props: { dizquetv: { type: Object, required: true } },
    template,
    data() { return { settings: null, error: null, errorTimeout: null }; },
    async mounted() { this.settings = await this.dizquetv.getHdhrSettings(); },
    beforeUnmount() { if (this.errorTimeout) clearTimeout(this.errorTimeout); },
    methods: {
        setNumberInput,
        async updateSettings(settings) {
            if (settings.tunerCount === '') settings.tunerCount = null;
            if (settings.tunerCount == null) this.error = { tunerCount: 'Please enter a valid number of tuners.' };
            else if (settings.tunerCount <= 0) this.error = { tunerCount: 'Tuner count must be greater than 0.' };
            else this.error = null;
            if (this.errorTimeout) clearTimeout(this.errorTimeout);
            if (this.error) this.errorTimeout = setTimeout(() => { this.error = null; }, 3500);
            // The Angular UI displayed validation feedback but still sent the update.
            this.settings = await this.dizquetv.updateHdhrSettings(settings);
        },
        async resetSettings(settings) { this.settings = await this.dizquetv.resetHdhrSettings(settings); }
    }
};
