const setNumberInput = require('./number-input');
const template = `
<section>
  <div class="page-heading"><h5>{{ t('settings_xmltv.title') }}</h5><div class="action-group">
    <button class="btn btn-sm btn-warning" @click="resetSettings(settings)">{{ t('settings_xmltv.reset_options') }}</button>
    <button class="btn btn-sm btn-success" @click="updateSettings(settings)">{{ t('settings_xmltv.update') }}</button>
  </div></div>
  <h6>{{ t('settings_xmltv.output_path') }}</h6>
  <input class="form-control form-control-sm" v-model="settings.file" readonly>
  <small class="form-text text-muted">{{ t('settings_xmltv.output_path_note') }}</small><br>
  <div class="row"><div class="col-sm-6"><label>{{ t('settings_xmltv.epg_hours') }}</label>
    <input type="number" class="form-control form-control-sm" :value="settings.cache" @input="setNumberInput(settings, 'cache', $event)">
    <small class="form-text text-muted">{{ t('settings_xmltv.epg_hours_note') }}</small></div>
    <div class="col-sm-6"><label>{{ t('settings_xmltv.refresh_timer') }}</label>
    <input type="number" class="form-control form-control-sm" :value="settings.refresh" @input="setNumberInput(settings, 'refresh', $event)">
    <small class="form-text text-muted">{{ t('settings_xmltv.refresh_timer_note') }}</small></div></div><br>
  <div class="form-check"><input id="imageCache" type="checkbox" class="form-check-input" v-model="settings.enableImageCache">
    <label class="form-check-label" for="imageCache">{{ t('settings_xmltv.image_cache') }}</label>
    <div class="text-muted">{{ t('settings_xmltv.image_cache_note') }}</div></div>
</section>`;

module.exports = {
    name: 'XmltvSettings',
    props: { dizquetv: { type: Object, required: true }, t: { type: Function, default: key => key } },
    template,
    data() { return { settings: {} }; },
    async mounted() { this.settings = await this.dizquetv.getXmltvSettings(); },
    methods: {
        setNumberInput,
        async updateSettings(settings) { this.settings = await this.dizquetv.updateXmltvSettings(settings); },
        async resetSettings(settings) { this.settings = await this.dizquetv.resetXmltvSettings(settings); }
    }
};
