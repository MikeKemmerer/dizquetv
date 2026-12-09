function clone(value) {
    if (value === undefined || value === null) return value
    return JSON.parse(JSON.stringify(value))
}

function showError(component, message, duration = 3500) {
    clearTimeout(component.errorTimer)
    component.error = message
    component.errorTimer = setTimeout(() => { component.error = null }, duration)
}

const programConfig = {
    name: 'ProgramConfig',
    props: {
        visible: { type: Boolean, default: false },
        program: { type: Object, default: null },
    },
    emits: ['done'],
    data() {
        return { edited: clone(this.program), error: null, errorTimer: null }
    },
    watch: {
        program(program) {
            this.edited = clone(program)
            this.error = null
        },
    },
    beforeUnmount() { clearTimeout(this.errorTimer) },
    methods: {
        cancel() {
            this.error = null
            this.$emit('done', null)
        },
        finished() {
            const prog = this.edited
            if (!prog) return
            let error = null
            if (prog.title == null || prog.title === '') error = { title: 'You must set a program title.' }
            else if (prog.type === 'episode' && (prog.showTitle == null || prog.showTitle === '')) {
                error = { showTitle: 'You must set a show title when the program type is an episode.' }
            } else if (prog.type === 'episode' && prog.season == null) {
                error = { season: 'You must set a season number when the program type is an episode.' }
            } else if (prog.type === 'episode' && prog.season <= 0) {
                error = { season: 'Season number must be greater than 0' }
            } else if (prog.type === 'episode' && prog.episode == null) {
                error = { episode: 'You must set an episode number when the program type is an episode.' }
            } else if (prog.type === 'episode' && prog.episode <= 0) {
                error = { episode: 'Episode number must be greater than 0' }
            }
            if (error) {
                showError(this, error)
                return
            }
            this.error = null
            this.$emit('done', clone(prog))
        },
    },
    template: `
<div v-if="visible && edited" class="modal" tabindex="-1" role="dialog" style="display:block;background-color:rgba(0,0,0,.5)">
  <div class="modal-dialog modal-dialog-scrollable modal-xl" role="document"><div class="modal-content">
    <div class="modal-header"><h5 class="modal-title">Program Config (EPG)</h5></div>
    <div class="modal-body container">
      <select v-model="edited.type" class="pull-right"><option>movie</option><option>episode</option><option>track</option></select>
      <template v-if="edited.type === 'episode'">
        <label>Show Title <span class="text-danger pull-right">{{ error && error.showTitle }}</span></label>
        <input class="form-control form-control-sm" v-model="edited.showTitle">
        <label>Episode Title <span class="text-danger pull-right">{{ error && error.title }}</span></label>
        <input class="form-control form-control-sm" v-model="edited.title">
        <label>Season <span class="text-danger pull-right">{{ error && error.season }}</span></label>
        <input class="form-control form-control-sm" type="number" v-model.number="edited.season">
        <label>Episode <span class="text-danger pull-right">{{ error && error.episode }}</span></label>
        <input class="form-control form-control-sm" type="number" v-model.number="edited.episode">
      </template>
      <template v-else>
        <label>{{ edited.type === 'track' ? 'Track Title' : 'Movie Title' }} <span class="text-danger pull-right">{{ error && error.title }}</span></label>
        <input class="form-control form-control-sm" v-model="edited.title">
        <label>Subtitle</label><input class="form-control form-control-sm" v-model="edited.subtitle">
      </template>
      <label>Summary</label><textarea class="form-control form-control-sm" v-model="edited.summary"></textarea>
      <label>Rating</label><input class="form-control form-control-sm" v-model="edited.rating">
      <label>Icon</label><input class="form-control form-control-sm" v-model="edited.icon">
      <h6>Icon Preview</h6><div class="text-center"><img class="img" :src="edited.icon" style="max-width:200px"></div>
      <div v-if="edited.type === 'episode' && edited.showIcon" class="row">
        <div class="col-sm-6 text-center"><label>Show</label><img class="img" :src="edited.showIcon" style="max-width:75px;cursor:pointer" @click="edited.icon = edited.showIcon"></div>
        <div class="col-sm-6 text-center"><label>Season</label><img class="img" :src="edited.seasonIcon" style="max-width:75px;cursor:pointer" @click="edited.icon = edited.seasonIcon"></div>
        <div class="col-sm-12 text-center"><label>Episode</label><img class="img" :src="edited.episodeIcon" style="max-width:150px;cursor:pointer" @click="edited.icon = edited.episodeIcon"></div>
      </div>
      <div v-if="error && error.any" class="text-danger">{{ error.any }}</div>
    </div>
    <div class="modal-footer"><button type="button" class="btn btn-sm btn-link" @click="cancel">Cancel</button><button type="button" class="btn btn-sm btn-primary" @click="finished">Done</button></div>
  </div></div>
</div>`,
}

const flexConfig = {
    name: 'FlexConfig',
    props: {
        visible: { type: Boolean, default: false },
        offlineTitle: { type: String, default: '' },
        program: { type: Object, default: null },
    },
    emits: ['done'],
    data() {
        return { edited: clone(this.program), error: null, errorTimer: null }
    },
    watch: {
        program(program) {
            this.edited = clone(program)
            this.error = null
        },
    },
    beforeUnmount() { clearTimeout(this.errorTimer) },
    methods: {
        cancel() { this.$emit('done', null) },
        finished() {
            if (!this.edited) return
            const duration = this.edited.durationSeconds
            if (duration === '' || duration == null || !Number.isInteger(Number(duration)) || Number(duration) <= 0) {
                showError(this, { duration: 'Duration must be a positive integer' }, 30000)
                return
            }
            this.error = null
            this.$emit('done', clone(this.edited))
        },
    },
    template: `
<div v-if="visible && edited" class="modal" tabindex="-1" role="dialog" style="display:block;background-color:rgba(0,0,0,.5)">
  <div class="modal-dialog modal-dialog-scrollable modal-xl" role="document"><div class="modal-content">
    <div class="modal-header"><h5 class="modal-title">{{ offlineTitle }}</h5></div>
    <div class="modal-body container"><label>Duration (Seconds): <span class="text-danger pull-right">{{ error && error.duration }}</span></label>
      <input type="number" class="form-control form-control-sm" v-model.number="edited.durationSeconds" pattern="^[1-9][0-9]*$">
    </div>
    <div class="modal-footer"><button type="button" class="btn btn-sm btn-link" @click="cancel">Cancel</button><button type="button" class="btn btn-sm btn-primary" @click="finished">Done</button></div>
  </div></div>
</div>`,
}

const channelRedirect = {
    name: 'ChannelRedirect',
    props: {
        visible: { type: Boolean, default: false },
        formTitle: { type: String, default: '' },
        program: { type: Object, default: null },
        dizquetv: { type: Object, required: true },
    },
    emits: ['done'],
    data() {
        return { edited: null, durationSeconds: null, error: '', errorTimer: null,
            options: [], loading: false, loadError: '', loadVersion: 0 }
    },
    watch: {
        program: {
            immediate: true,
            handler(program) {
                this.error = ''
                this.edited = clone(program)
                if (!this.edited) {
                    this.durationSeconds = null
                    return
                }
                if (isNaN(this.edited.duration)) this.edited.duration = 15000
                this.durationSeconds = Math.ceil(this.edited.duration / 1000)
            },
        },
        visible: {
            immediate: true,
            handler(visible) {
                if (visible) this.refreshChannels()
                else this.loadVersion++
            },
        },
    },
    beforeUnmount() { this.loadVersion++; clearTimeout(this.errorTimer) },
    methods: {
        async refreshChannels() {
            const version = ++this.loadVersion
            this.loading = true
            this.loadError = ''
            this.options = []
            try {
                const numbers = await this.dizquetv.getChannelNumbers()
                if (!Array.isArray(numbers)) throw new Error('Invalid channel list')
                const options = await Promise.all(numbers.map(async number => {
                    let description
                    try {
                        description = await this.dizquetv.getChannelDescription(number)
                    } catch (_) {
                        description = null
                    }
                    return { id: Number(number), description: description && description.name
                        ? `${number} - ${description.name}` : String(number) }
                }))
                if (version !== this.loadVersion) return
                this.options = options.filter(option => Number.isInteger(option.id) && option.id >= 0)
                    .sort((a, b) => a.id - b.id)
            } catch (_) {
                if (version !== this.loadVersion) return
                this.loadError = 'Unable to load channels. Please retry.'
            } finally {
                if (version === this.loadVersion) this.loading = false
            }
        },
        cancel() { this.error = ''; this.$emit('done', null) },
        finished() {
            if (!this.edited) return
            this.error = ''
            if (this.edited.channel == null || this.edited.channel === '' ||
                !Number.isInteger(Number(this.edited.channel)) || Number(this.edited.channel) < 0) this.error = 'Channel must be a number.'
            else if (this.loading || this.loadError) this.error = 'Load channels before saving.'
            else if (!this.options.some(option => option.id === Number(this.edited.channel))) this.error = 'Please select an existing channel.'
            if (this.durationSeconds === '' || this.durationSeconds == null ||
                !Number.isFinite(Number(this.durationSeconds)) || Number(this.durationSeconds) <= 0) this.error = 'Duration must be a number.'
            if (this.error) {
                clearTimeout(this.errorTimer)
                this.errorTimer = setTimeout(() => { this.error = '' }, 60000)
                return
            }
            this.edited.duration = this.durationSeconds * 1000
            clearTimeout(this.errorTimer)
            this.$emit('done', clone(this.edited))
        },
    },
    template: `
<div v-if="visible && edited" class="modal" tabindex="-1" role="dialog" style="display:block;background-color:rgba(0,0,0,.5)">
  <div class="modal-dialog modal-dialog-scrollable modal-xl" role="document"><div class="modal-content">
    <div class="modal-header"><h5 class="modal-title">{{ formTitle }}</h5></div>
    <div class="modal-body container">
      <div class="form-group"><label for="redirect-duration">Duration (seconds):</label><input id="redirect-duration" class="form-control" v-model="durationSeconds" type="text"></div>
      <div class="form-group"><label for="redirect-channel">Redirect to channel:</label>
        <select id="redirect-channel" class="form-control" v-model.number="edited.channel" :disabled="loading || !!loadError">
          <option :value="undefined">Select a channel</option>
          <option v-for="option in options" :key="option.id" :value="option.id">{{ option.description }}</option>
        </select>
        <span v-if="loading">Loading channels…</span>
        <span v-if="loadError" class="text-danger">{{ loadError }} <button type="button" @click="refreshChannels">Retry</button></span>
      </div>
    </div>
    <div class="modal-footer"><span class="text-danger">{{ error }}</span><button type="button" class="btn btn-sm btn-link" @click="cancel">Cancel</button><button type="button" class="btn btn-sm btn-primary" :disabled="loading || !!loadError" @click="finished">Save</button></div>
  </div></div>
</div>`,
}

const frequencyTweak = {
    name: 'FrequencyTweak',
    props: {
        visible: { type: Boolean, default: false },
        programs: { type: Array, default: () => [] },
        message: { type: String, default: '' },
        modified: { type: Boolean, default: false },
    },
    emits: ['done'],
    data() {
        return { edited: clone(this.programs) || [], dirty: this.modified, dismissed: false }
    },
    watch: {
        programs(programs) {
            this.edited = clone(programs) || []
            this.dirty = this.modified
            this.dismissed = false
        },
        visible(visible) { if (visible) this.dismissed = false },
    },
    methods: {
        setModified() { this.dirty = true },
        cancel() { this.dismissed = true; this.$emit('done', null) },
        finished() {
            this.dismissed = true
            this.$emit('done', clone(this.edited))
        },
    },
    template: `
<div v-if="visible && !dismissed" class="modal" tabindex="-1" role="dialog" style="display:block;background-color:rgba(0,0,0,.5)">
  <div class="modal-dialog modal-dialog-scrollable modal-xl" role="document"><div class="modal-content">
    <div class="modal-header"><h5 class="modal-title">Tweak TV Shows Weights</h5></div>
    <div class="modal-body container">
      <div class="row" v-for="program in edited" :key="program.name">
        <div class="col-sm-5 col-md-3"><input style="width:100%" class="custom-range" type="range" v-model.number="program.weight" min="1" max="24" @input="setModified"></div>
        <div class="col-sm-7 col-md-9"><b v-if="program.specialCategory">{{ program.displayName }}</b><span v-else>{{ program.displayName }}</span></div>
      </div>
    </div>
    <div class="modal-footer"><span v-if="!dirty" class="pull-right text-info small">{{ message }}</span>
      <button type="button" class="btn btn-sm btn-link" @click="cancel">{{ dirty ? 'Cancel' : 'Close' }}</button>
      <button v-if="dirty" type="button" class="btn btn-sm btn-primary" @click="finished">Apply</button>
    </div>
  </div></div>
</div>`,
}

const removeShows = {
    name: 'RemoveShows',
    props: {
        visible: { type: Boolean, default: false },
        programInfos: { type: Array, default: () => [] },
        deleted: { type: Array, default: () => [] },
    },
    emits: ['done'],
    data() { return { selectedDeleted: clone(this.deleted) || [] } },
    watch: {
        deleted(deleted) { this.selectedDeleted = clone(deleted) || [] },
        programInfos() { this.selectedDeleted = clone(this.deleted) || [] },
    },
    methods: {
        toggleShowDeletion(programId) {
            const index = this.selectedDeleted.indexOf(programId)
            if (index === -1) this.selectedDeleted.push(programId)
            else this.selectedDeleted.splice(index, 1)
        },
        cancel() { this.$emit('done', null) },
        finished() { this.$emit('done', clone(this.selectedDeleted)) },
    },
    template: `
<div v-if="visible && programInfos && programInfos.length > 0" class="modal" tabindex="-1" role="dialog" style="display:block;background-color:rgba(0,0,0,.5)">
  <div class="modal-dialog modal-dialog-scrollable modal-xl" role="document"><div class="modal-content">
    <div class="modal-header"><h5 class="modal-title">Remove TV Show(s)</h5></div>
    <div class="modal-body container"><div class="list-group list-group-root">
      <div v-for="program in programInfos" :key="program.id" class="list-group-item flex-container program-row" @click="toggleShowDeletion(program.id)">
        <div class="col-sm-7 col-md-9"><span v-if="selectedDeleted.indexOf(program.id) === -1">{{ program.displayName }}</span><del v-else class="text-muted">{{ program.displayName }}</del></div>
        <div class="flex-pull-right"></div><div class="col-sm-1 col-md-1"><button type="button" class="btn btn-sm btn-link"><i v-if="selectedDeleted.indexOf(program.id) === -1" class="text-danger fa fa-trash-alt"></i><i v-else class="text-success fa fa-undo"></i></button></div>
      </div>
    </div></div>
    <div class="modal-footer"><button type="button" class="btn btn-sm btn-link" @click="cancel">{{ selectedDeleted.length ? 'Cancel' : 'Close' }}</button>
      <button v-if="selectedDeleted.length" type="button" class="btn btn-sm btn-primary" @click="finished">Apply</button></div>
  </div></div>
</div>`,
}

module.exports = { programConfig, flexConfig, channelRedirect, frequencyTweak, removeShows }
