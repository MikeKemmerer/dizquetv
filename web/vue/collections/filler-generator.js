const { WIDTH, HEIGHT, SIDE, LINE_HEIGHT, layoutFillerText } = require('../../../src/services/filler-text');
const base = '/api/filler-generator';
const textTooTall = 'Use fewer lines or split the message into two text cues.';
const inputUrl = id => `${base}/inputs/${encodeURIComponent(id)}`;
const audioSizeMiB = 64;
const seconds = ms => (ms / 1000).toFixed(2);
const milliseconds = value => String(value).trim() === '' ? NaN : Math.round(Number(value) * 1000);
const validTrim = track => {
    const start = milliseconds(track.start), end = milliseconds(track.end);
    return Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
        start >= 0 && end <= track.duration && end - start >= 250;
};
const errors = {
    FILLER_CHOOSE_SHORTFALL: 'Add another track, loop the soundtrack, or leave the tail silent.',
    FILLER_INPUT_LIMIT: 'The input library is full. Remove an unused input and try again.',
    FILLER_INPUT_TOO_LARGE: `Choose audio up to ${audioSizeMiB} MiB or a background up to 8 MiB.`,
    FILLER_INPUT_UNAVAILABLE: 'An input has expired. Add it again.',
    FILLER_INVALID_MEDIA: 'This file could not be decoded. Try a supported audio or image format.',
    FILLER_INVALID_AUDIO_DURATION: 'Choose audio between 0.25 seconds and 15 minutes long.',
    FILLER_INVALID_RECIPE: 'Check the clip duration, text, and soundtrack settings.',
    FILLER_INVALID_TEXT: 'Enter 1 to 80 characters for the name and each text cue.',
    FILLER_TEXT_TOO_TALL: textTooTall,
    FILLER_INVALID_TRIM: 'Each selection must be at least 0.25 seconds and within the track.',
    FILLER_INTERRUPTED: 'Rendering was interrupted by a restart. Add the inputs again and queue a new render.',
    FILLER_PLEX_CONNECTION: 'The selected Plex connection is no longer available.',
    FILLER_PLEX_NO_MUSIC_LIBRARY: 'This Plex connection has no accessible music library. Choose another connection or check its Plex sharing settings.',
    FILLER_PLEX_TRACK_UNSUPPORTED: 'Plex did not return a playable single-file version of this track. Try another track or upload the audio file.',
    FILLER_PLEX_UNAVAILABLE: 'Plex did not return this music. Check the selected connection and try again.',
    FILLER_QUEUE_BUSY: 'The render queue is full. Try again after a job finishes.',
    FILLER_LIBRARY_FULL: 'The generated clips library has reached its storage limit.',
    FILLER_ENCODER_UNAVAILABLE: 'The configured FFmpeg could not be started.',
    FILLER_ENCODING_FAILED: 'FFmpeg could not render or decode the clip. Check encoder support.',
    FILLER_LIST_NOT_FOUND: 'That filler list is no longer available.',
    FILLER_USAGE_CHANGED: 'Clip usage changed. Choose Delete clip again to review the current assignments.',
    FILLER_STORAGE_UNAVAILABLE: 'The server could not finish that change. Review the current state and try again.',
};
const message = code => errors[code] || 'The filler generator could not complete this action. Try again.';

async function request(path, { method = 'GET', json, upload, signal, headers } = {}) {
    const options = { method, signal, headers };
    if (upload) {
        options.headers = { 'Content-Type': upload.type || 'application/octet-stream',
            'X-Filler-Name': encodeURIComponent(upload.name.slice(0, 100)) };
        options.body = upload;
    } else if (json !== undefined) {
        options.headers = { 'Content-Type': 'application/json' };
        options.body = JSON.stringify(json);
    }
    const response = await fetch(base + path, options);
    if (!response.ok) {
        let body;
        try { body = await response.json(); } catch { /* No JSON error. */ }
        throw new Error(message(body?.error));
    }
    return response;
}

function jobId() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

module.exports = {
    name: 'FillerGenerator',
    props: { lists: { type: Array, required: true } },
    emits: ['attached'],
    data: () => ({
        title: '', duration: 8, look: 'gradient', position: 'center', motion: 'fade', texts: [''],
        tracks: [], image: null, imageUrl: '', policy: '', previewTime: 0,
        connections: [], connection: '', plexTitle: '', plexTracks: [], plexOpen: false, searched: false,
        jobs: [], playing: '', playingClip: null, deleteReview: null, listsForClip: {}, queueKey: null, queueSnapshot: '',
        error: '', notice: '', announcement: '', busy: '', drag: null, moveId: null, moveTo: 0,
    }),
    computed: {
        coverage() {
            let total = 0, prior = 0;
            for (const track of this.tracks) {
                if (!validTrim(track)) return null;
                const length = milliseconds(track.end) - milliseconds(track.start);
                total += length - Math.min(250, Math.floor(prior / 2), Math.floor(length / 2));
                prior = length;
            }
            return total;
        },
        short() {
            return this.tracks.length && this.coverage !== null && this.coverage < this.duration * 1000;
        },
        frameText() {
            const cue = Math.floor(this.previewTime * this.texts.length / Math.max(1, this.duration * 1000));
            return this.texts[Math.min(this.texts.length - 1, cue)];
        },
        frameLayout() {
            return layoutFillerText(this.frameText || 'Clip preview', this.position);
        },
        frameLayoutError() {
            return textTooTall;
        },
        frameTextStyle() {
            if (!this.frameLayout) return null;
            return {
                '--filler-font': this.frameLayout.size / WIDTH * 100,
                '--filler-inset': `${SIDE / WIDTH * 100}%`,
                insetBlockStart: `${this.frameLayout.top / HEIGHT * 100}%`,
                lineHeight: LINE_HEIGHT,
            };
        },
    },
    mounted() {
        this.refreshJobs();
    },
    beforeUnmount() {
        this.closed = true;
        clearTimeout(this.pollTimer);
        clearTimeout(this.moveAnnouncement);
        this.stopAudio();
        this.context?.close().catch(() => {});
        if (this.imageUrl) URL.revokeObjectURL(this.imageUrl);
    },
    methods: {
        seconds, validTrim, message,
        async refreshJobs() {
            clearTimeout(this.pollTimer);
            try {
                this.jobs = await (await request('/jobs')).json();
                if (!this.closed && this.jobs.some(job => ['queued', 'rendering'].includes(job.state))) {
                    this.pollTimer = setTimeout(() => this.refreshJobs(), 1500);
                }
            } catch (error) {
                this.error = error.message;
                if (!this.closed && this.jobs.some(job => ['queued', 'rendering'].includes(job.state))) {
                    this.pollTimer = setTimeout(() => this.refreshJobs(), 5000);
                }
            }
        },
        async action(key, run) {
            if (this.busy) return;
            this.busy = key;
            this.error = this.notice = '';
            try { await run(); } catch (error) { this.error = error.message; }
            finally { this.busy = ''; }
        },
        discard(id) {
            request(`/inputs/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
        },
        async upload(event, kind) {
            const file = event.target.files[0];
            event.target.value = '';
            if (!file) return;
            await this.action('upload', async () => {
                if (kind === 'audio' && this.tracks.length >= 8) return;
                const maxMiB = kind === 'audio' ? audioSizeMiB : 8;
                if (file.size > maxMiB * 1024 * 1024) throw new Error(`Choose a file up to ${maxMiB} MiB.`);
                const input = await (await request(`/inputs/${kind}`, { method: 'POST', upload: file })).json();
                if (this.closed) return this.discard(input.id);
                if (kind === 'audio') this.addTrack(input);
                else {
                    if (this.image) this.discard(this.image.id);
                    if (this.imageUrl) URL.revokeObjectURL(this.imageUrl);
                    this.imageUrl = URL.createObjectURL(file);
                    this.image = input;
                    this.look = 'image';
                }
            });
        },
        async togglePlex() {
            this.plexOpen = !this.plexOpen;
            if (this.plexOpen && !this.connections.length) {
                await this.action('plex', async () => {
                    this.connections = await (await request('/plex')).json();
                    if (this.connections.length === 1) this.connection = this.connections[0].id;
                });
            }
        },
        async searchPlex() {
            await this.action('plex', async () => {
                const connection = this.connection;
                this.plexTracks = [];
                const matches = await (await request(`/plex/${encodeURIComponent(connection)}/search?` +
                    new URLSearchParams({ title: this.plexTitle.trim() }))).json();
                if (this.connection === connection) {
                    this.plexTracks = matches;
                    this.searched = true;
                }
            });
        },
        async addPlex(track) {
            if (this.tracks.length >= 8) return;
            await this.action('plex', async () => {
                const input = await (await request(`/plex/${encodeURIComponent(this.connection)}/${encodeURIComponent(track.id)}`,
                    { method: 'POST' })).json();
                if (this.closed) return this.discard(input.id);
                this.addTrack(input);
            });
        },
        addTrack(input) {
            this.stopAudio();
            this.tracks.push({ ...input, start: '0.00', end: (input.duration / 1000).toFixed(3), expanded: true });
        },
        async removeTrack(track) {
            this.stopAudio();
            const pos = this.tracks.findIndex(item => item.id === track.id);
            this.tracks.splice(pos, 1);
            this.discard(track.id);
            await this.$nextTick();
            (this.$el.querySelectorAll('.filler-grip')[Math.min(pos, this.tracks.length - 1)] || this.$refs.upload)?.focus();
        },
        setRange(track, edge, event) {
            const value = Number(event.target.value);
            track[edge] = (value / 1000).toFixed(3);
            this.stopAudio();
        },
        rangeValue(track, edge) {
            const time = milliseconds(track[edge]);
            return Number.isFinite(time) ? Math.min(track.duration, Math.max(0, time)) : edge === 'start' ? 0 : track.duration;
        },
        marker(track) {
            return { left: `${this.rangeValue(track, 'start') * 100 / track.duration}%`,
                width: `${Math.max(0, this.rangeValue(track, 'end') - this.rangeValue(track, 'start')) * 100 / track.duration}%` };
        },
        pointerDown(event, track, index) {
            if (!event.isPrimary || event.button !== 0 || this.tracks.length < 2) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            this.drag = { pointer: event.pointerId, id: track.id, from: index, target: index, start: event.clientY, moved: false };
        },
        pointerMove(event) {
            if (event.pointerId !== this.drag?.pointer) return;
            if (!this.drag.moved && Math.abs(event.clientY - this.drag.start) < 6) return;
            this.drag.moved = true;
            const rows = [...this.$el.querySelectorAll('.filler-track')].filter(row => row.dataset.track !== this.drag.id);
            this.drag.target = rows.filter(row => {
                const rect = row.getBoundingClientRect();
                return event.clientY >= rect.top + rect.height / 2;
            }).length;
            if (event.clientY < 48) window.scrollBy(0, -16);
            if (event.clientY > window.innerHeight - 48) window.scrollBy(0, 16);
        },
        pointerEnd(event) {
            const drag = this.drag;
            if (!drag || (event.pointerId !== undefined && event.pointerId !== drag.pointer)) return;
            this.drag = null;
            if (drag.moved) this.ignoreClick = Date.now() + 300;
            if (event.type === 'pointerup' && drag.moved) this.reorder(drag.id, drag.target);
            else if (drag.moved) this.announcement = 'Track move canceled.';
        },
        chooseMove(track, index) {
            if (this.ignoreClick > Date.now()) return;
            if (this.moveId === track.id) this.moveId = null;
            else { this.moveId = track.id; this.moveTo = index; this.$nextTick(() => this.$el.querySelector('.filler-position select')?.focus()); }
        },
        async reorder(id, position) {
            const index = this.tracks.findIndex(track => track.id === id);
            if (index < 0 || position < 0 || position >= this.tracks.length) return;
            this.moveId = null;
            if (index !== position) {
                this.stopAudio();
                const [track] = this.tracks.splice(index, 1);
                this.tracks.splice(position, 0, track);
                this.announcement = '';
                clearTimeout(this.moveAnnouncement);
                this.moveAnnouncement = setTimeout(() => {
                    this.announcement = `${track.name} moved to track ${position + 1} of ${this.tracks.length}.`;
                }, 500);
            }
            await this.$nextTick();
            this.$el.querySelectorAll('.filler-grip')[position]?.focus();
        },
        makeRecipe(audition = false) {
            if (this.coverage === null) throw new Error(message('FILLER_INVALID_TRIM'));
            if (this.short && !this.policy) throw new Error(message('FILLER_CHOOSE_SHORTFALL'));
            return {
                name: audition ? 'Soundtrack preview' : this.title, duration: this.duration * 1000,
                texts: audition ? ['Soundtrack preview'] : [...this.texts], look: audition ? 'solid' : this.look,
                imageId: this.image?.id, position: this.position, motion: this.motion, policy: this.short ? this.policy : null,
                tracks: this.tracks.map(item => ({ id: item.id, start: milliseconds(item.start), end: milliseconds(item.end) })),
            };
        },
        stopAudio() {
            this.audioRequest?.abort();
            this.audioRequest = null;
            if (this.trackAudio) {
                const audio = this.trackAudio;
                this.trackAudio = null;
                audio.pause();
                audio.removeAttribute('src');
                audio.load();
            }
            if (this.source) { this.source.onended = null; this.source.stop(); this.source = null; }
            this.playing = '';
        },
        async listen(track) {
            const id = track?.id || 'mix';
            const wasPlaying = this.playing === id;
            this.stopAudio();
            if (wasPlaying) return;
            this.error = '';
            if (track) {
                if (!validTrim(track)) { this.error = message('FILLER_INVALID_TRIM'); return; }
                const start = milliseconds(track.start) / 1000, end = milliseconds(track.end) / 1000;
                const audio = new Audio(`${inputUrl(id)}#t=${start},${end}`);
                this.trackAudio = audio;
                this.playing = id;
                const finish = () => { if (this.trackAudio === audio) this.stopAudio(); };
                const fail = () => {
                    if (this.trackAudio !== audio) return;
                    finish();
                    this.error = 'Could not play this selection. If the track has expired, add it again.';
                };
                audio.onpause = audio.onended = finish;
                audio.onerror = fail;
                await audio.play().catch(fail);
                return;
            }
            const ctrl = new AbortController();
            this.audioRequest = ctrl;
            this.playing = id;
            try {
                const Context = window.AudioContext || window.webkitAudioContext;
                if (!Context) throw new Error('This browser does not support soundtrack previews.');
                this.context ||= new Context();
                await this.context.resume();
                const response = await request('/preview', { method: 'POST', json: this.makeRecipe(true), signal: ctrl.signal });
                const buffer = await this.context.decodeAudioData(await response.arrayBuffer());
                if (ctrl.signal.aborted) return;
                const source = this.context.createBufferSource();
                this.source = source;
                source.buffer = buffer;
                source.connect(this.context.destination);
                source.onended = () => {
                    if (this.source === source) { this.source = null; this.playing = ''; }
                };
                source.start();
            } catch (error) {
                if (!ctrl.signal.aborted) { this.playing = ''; this.source = null; this.error = error.message; }
            }
        },
        async queue() {
            await this.action('queue', async () => {
                const recipe = this.makeRecipe();
                if (recipe.texts.some(text => !layoutFillerText(text, recipe.position))) {
                    throw new Error(textTooTall);
                }
                const snapshot = JSON.stringify(recipe);
                if (snapshot !== this.queueSnapshot || !this.queueKey) this.queueKey = jobId();
                this.queueSnapshot = snapshot;
                await request(`/jobs/${this.queueKey}`, { method: 'POST', json: recipe });
                this.queueKey = null;
                this.notice = 'Render queued. You can keep editing.';
                await this.refreshJobs();
            });
        },
        async cancel(job) {
            await this.action('cancel', async () => {
                await request(`/jobs/${job.id}`, { method: 'DELETE' });
                await this.refreshJobs();
            });
        },
        async attach(job) {
            await this.action('attach', async () => {
                await request(`/clips/${job.id}/lists/${encodeURIComponent(this.listsForClip[job.id])}`, { method: 'PUT' });
                this.notice = 'Clip added to the filler list.';
                this.$emit('attached');
            });
        },
        async reviewDelete(job) {
            await this.action('review-delete', async () => {
                const usage = await (await request(`/clips/${job.id}/usage`)).json();
                if (this.closed) return;
                this.deleteReview = { job, usage };
                await this.$nextTick();
                this.$refs.deleteDialog?.showModal();
            });
        },
        async finishDelete(event) {
            const dialog = event.target;
            const confirmed = dialog.returnValue === 'delete';
            dialog.returnValue = '';
            const review = this.deleteReview;
            this.deleteReview = null;
            if (!confirmed || !review) return;
            await this.action('delete', async () => {
                const { job, usage } = review;
                await request(`/clips/${job.id}`, {
                    method: 'DELETE', headers: { 'X-Filler-Usage-Revision': usage.revision },
                });
                this.$refs.fillerJobsHeading?.focus();
                this.jobs = this.jobs.filter(item => item.id !== job.id);
                delete this.listsForClip[job.id];
                this.notice = 'Generated clip deleted.';
                this.$emit('attached');
                await this.refreshJobs();
            });
        },
        clipUrl(id) { return `${base}/clips/${id}`; },
        watchClip(job) {
            this.stopAudio();
            this.playingClip = job;
            this.$nextTick(() => {
                if (this.$refs.videoDialog && !this.$refs.videoDialog.open) this.$refs.videoDialog.showModal();
            });
        },
        closeVideo() {
            this.$refs.videoDialog.close();
        },
    },
    template: `
<section class="filler-generator" @keydown.esc="drag && pointerEnd($event)" aria-labelledby="generated-clips-heading">
  <h5 id="generated-clips-heading">Generated clips</h5>
  <p v-if="error" class="text-danger" role="alert">{{ error }}</p>
  <p v-if="notice" role="status">{{ notice }}</p>
  <span class="sr-only" aria-live="polite">{{ announcement }}</span>
  <form @submit.prevent="queue">
    <div class="filler-composer">
      <div class="filler-frame-column">
        <div class="filler-frame" :data-look="look" :data-position="position">
          <img v-if="look === 'image' && imageUrl" :src="imageUrl" alt="">
          <div v-if="frameLayout" class="filler-frame-text" :style="frameTextStyle">
            <div v-for="(line, index) in frameLayout.lines" :key="index">{{ line || '\\u00a0' }}</div>
          </div>
          <span v-else>{{ frameLayoutError }}</span>
        </div>
        <label for="filler-frame-time">Preview time: {{ seconds(previewTime) }} s</label>
        <input id="filler-frame-time" type="range" min="0" :max="duration * 1000" step="50"
          :value="previewTime" @input="previewTime = Number($event.target.value)">
      </div>
      <div class="filler-fields">
        <label>Clip name <input class="form-control" v-model.trim="title" maxlength="80" required></label>
        <div class="filler-inline">
          <label>Duration (s) <input class="form-control filler-time" type="number" v-model.number="duration"
            min="2" max="30" step="1" required @change="previewTime = Math.min(previewTime, duration * 1000); stopAudio()"></label>
          <label>Background <select class="form-control" v-model="look">
            <option value="gradient">Gradient</option><option value="solid">Solid</option><option value="pattern">Pattern</option>
            <option v-if="image" value="image">Uploaded image</option>
          </select></label>
          <label>Upload background <input type="file" accept="image/png,image/jpeg,image/webp" :disabled="!!busy" @change="upload($event, 'image')"></label>
        </div>
        <div class="filler-inline">
          <label>Placement <select class="form-control" v-model="position"><option value="center">Center (center aligned)</option><option value="lower">Lower (left aligned)</option></select></label>
          <label>Text transition <select class="form-control" v-model="motion"><option value="fade">Dissolve</option><option value="cut">Cut</option></select></label>
        </div>
        <div class="filler-cue" v-for="(_, index) in texts" :key="index">
          <label>Text {{ index + 1 }} <textarea class="form-control" v-model.trim="texts[index]" rows="1" maxlength="80" required></textarea></label>
          <button v-if="texts.length > 1" type="button" class="btn btn-link filler-icon" :aria-label="'Remove text ' + (index + 1)" @click="texts.splice(index, 1)"><i class="fas fa-trash-alt" aria-hidden="true"></i></button>
        </div>
        <button type="button" class="btn btn-sm btn-secondary" :disabled="texts.length >= 6" @click="texts.push('')">Add text</button>
        <small>Text cues divide the clip evenly.</small>
      </div>
    </div>
    <div class="filler-inline filler-soundtrack">
      <h6>Soundtrack</h6>
      <label>Upload audio <input ref="upload" type="file" accept="audio/*,.wav,.mp3,.flac,.ogg,.m4a,.webm" aria-describedby="filler-audio-limits" :disabled="!!busy || tracks.length >= 8" @change="upload($event, 'audio')"></label>
      <button type="button" class="btn btn-sm btn-secondary" :aria-expanded="plexOpen" :disabled="!!busy || tracks.length >= 8" @click="togglePlex">Choose from Plex</button>
      <button v-if="tracks.length" type="button" class="btn btn-sm btn-secondary" @click="listen()">{{ playing === 'mix' ? 'Stop soundtrack' : 'Listen to soundtrack' }}</button>
    </div>
    <small id="filler-audio-limits">Source tracks: up to 15 minutes and 64 MiB each, before trimming.</small>
    <div v-if="plexOpen" class="filler-fields">
      <p v-if="!connections.length && !busy">No saved Plex connections.</p>
      <div v-else class="filler-inline">
        <label>Plex connection <select v-model="connection" class="form-control" @change="plexTracks = []; searched = false">
          <option value="">Select connection</option><option v-for="server in connections" :key="server.id" :value="server.id">{{ server.name }}</option>
        </select></label>
        <label>Track title <input v-model="plexTitle" type="search" class="form-control" maxlength="100" @keydown.enter.prevent="connection && plexTitle.trim() && searchPlex()"></label>
        <button type="button" class="btn btn-sm btn-secondary" :disabled="!!busy || !connection || !plexTitle.trim()" @click="searchPlex">Search music</button>
      </div>
      <p v-if="searched && !plexTracks.length">No matching tracks in this connection's music libraries.</p>
      <ul v-if="plexTracks.length" class="filler-results">
        <li v-for="track in plexTracks" :key="track.id">
          <button type="button" class="btn btn-link" :disabled="!!busy || tracks.length >= 8" @click="addPlex(track)">{{ track.title }}<template v-if="track.artist"> — {{ track.artist }}</template></button>
        </li>
      </ul>
    </div>
    <ol class="filler-tracks">
      <li v-for="(track, index) in tracks" :key="track.id" class="filler-track" :data-track="track.id"
        :class="{'filler-drop-before': drag?.moved && index === drag.target && drag.target < drag.from,
          'filler-drop-after': drag?.moved && index === drag.target && drag.target > drag.from}">
        <header class="filler-track-header">
          <button type="button" class="btn btn-link filler-icon filler-grip" title="Drag or choose position" :aria-label="'Reorder ' + track.name"
            :aria-expanded="moveId === track.id" :disabled="tracks.length < 2" @click="chooseMove(track, index)"
            @pointerdown="pointerDown($event, track, index)" @pointermove="pointerMove" @pointerup="pointerEnd"
            @pointercancel="pointerEnd" @lostpointercapture="pointerEnd"><i class="fas fa-grip-vertical" aria-hidden="true"></i></button>
          <button type="button" class="btn btn-link filler-track-label" :aria-expanded="track.expanded" @click="track.expanded = !track.expanded">
            <i class="fas" :class="track.expanded ? 'fa-chevron-down' : 'fa-chevron-right'" aria-hidden="true"></i> {{ track.name }}
          </button>
          <button type="button" class="btn btn-link filler-icon text-danger" :aria-label="'Remove ' + track.name" @click="removeTrack(track)"><i class="fas fa-trash-alt" aria-hidden="true"></i></button>
        </header>
        <div v-if="moveId === track.id" class="filler-inline filler-position">
          <label>Move to position <select class="form-control" v-model.number="moveTo">
            <option v-for="(_, position) in tracks" :key="position" :value="position">{{ position + 1 }}</option>
          </select></label>
          <button type="button" class="btn btn-sm btn-secondary" @click="reorder(track.id, moveTo)">Move</button>
        </div>
        <div v-show="track.expanded">
          <div class="filler-wave" aria-hidden="true">
            <span class="filler-highlight" :style="marker(track)"></span>
            <i v-for="(peak, bin) in track.peaks" :key="bin" :style="{height: Math.max(4, peak) + '%'}"></i>
          </div>
          <div class="filler-ranges">
            <label :for="'filler-slider-start-' + track.id">Selection start</label>
            <input :id="'filler-slider-start-' + track.id" type="range" min="0" :max="track.duration" step="1"
              :value="rangeValue(track, 'start')" :aria-valuetext="seconds(rangeValue(track, 'start')) + ' seconds'"
              @input="setRange(track, 'start', $event)">
            <label :for="'filler-slider-end-' + track.id">Selection end</label>
            <input :id="'filler-slider-end-' + track.id" type="range" min="0" :max="track.duration" step="1"
              :value="rangeValue(track, 'end')" :aria-valuetext="seconds(rangeValue(track, 'end')) + ' seconds'"
              @input="setRange(track, 'end', $event)">
          </div>
          <div class="filler-inline">
            <label>Start (s) <input class="form-control filler-time" type="number" min="0" :max="track.duration / 1000"
              v-model="track.start" step="0.001" required :aria-invalid="!validTrim(track)" :aria-describedby="!validTrim(track) ? 'filler-trim-error-' + track.id : undefined" @input="stopAudio"></label>
            <label>End (s) <input class="form-control filler-time" type="number" min="0" :max="track.duration / 1000"
              v-model="track.end" step="0.001" required :aria-invalid="!validTrim(track)" :aria-describedby="!validTrim(track) ? 'filler-trim-error-' + track.id : undefined" @input="stopAudio"></label>
            <button type="button" class="btn btn-link filler-icon" :aria-label="(playing === track.id ? 'Stop ' : 'Play selection from ') + track.name" @click="listen(track)">
              <i class="fas" :class="playing === track.id ? 'fa-stop' : 'fa-play'" aria-hidden="true"></i>
            </button>
          </div>
          <small v-if="!validTrim(track)" class="text-danger" :id="'filler-trim-error-' + track.id">Select at least 0.25 seconds within the track.</small>
        </div>
      </li>
    </ol>
    <p v-if="!tracks.length">Audio is optional. Add a track or render a silent clip.</p>
    <p v-else-if="coverage !== null">Selected soundtrack: {{ seconds(coverage) }} s after crossfades.</p>
    <label v-if="short">When the audio runs out
      <select class="form-control" v-model="policy" required @change="stopAudio">
        <option value="">Add another track or choose</option><option value="loop">Loop the selected tracks</option><option value="silence">Leave the rest silent</option>
      </select>
    </label>
    <button class="btn btn-primary" type="submit" :disabled="!!busy">{{ busy === 'queue' ? 'Queuing…' : 'Queue render' }}</button>
  </form>

  <section class="filler-job-list" aria-labelledby="filler-job-heading">
    <h6 id="filler-job-heading" ref="fillerJobsHeading" tabindex="-1">Render queue and library</h6>
    <p v-if="!jobs.length">Completed renders appear here. Add clips to a filler list when you are ready.</p>
    <ul class="filler-results">
      <li v-for="job in jobs" :key="job.id" class="filler-job">
        <div><strong>{{ job.name }}</strong> · {{ seconds(job.duration) }} s · {{ job.state }}</div>
        <small class="text-danger" v-if="job.error && job.state === 'failed'">{{ message(job.error) }}</small>
        <div class="filler-inline" v-if="job.state === 'ready'">
          <button class="btn btn-sm btn-secondary" type="button" @click="watchClip(job)">Watch clip</button>
          <label>Filler list <select class="form-control" v-model="listsForClip[job.id]">
            <option value="">Select list</option><option v-for="list in lists.filter(item => !item.pending)" :key="list.id" :value="list.id">{{ list.name }}</option>
          </select></label>
          <button type="button" class="btn btn-sm btn-secondary" :disabled="!!busy || !listsForClip[job.id]" @click="attach(job)">Add to list</button>
        </div>
        <button v-else-if="job.state === 'queued' || job.state === 'rendering'" class="btn btn-sm btn-secondary"
          type="button" :disabled="!!busy" @click="cancel(job)">Cancel render</button>
        <button v-if="job.state === 'ready' || job.state === 'deleting'" class="btn btn-sm btn-outline-danger filler-delete-action"
          type="button" :aria-disabled="!!busy" @click="reviewDelete(job)">Delete clip</button>
      </li>
    </ul>
  </section>
  <dialog ref="deleteDialog" class="filler-delete-dialog" aria-labelledby="filler-delete-title"
    aria-describedby="filler-delete-description" @close="finishDelete">
    <form v-if="deleteReview" method="dialog">
      <h1 class="h5" id="filler-delete-title">Delete generated clip?</h1>
      <p id="filler-delete-description"><bdi>{{ deleteReview.job.name }}</bdi> will be permanently deleted.</p>
      <template v-if="deleteReview.usage.lists.length || deleteReview.usage.channels.length">
        <p>This clip will be removed from the filler lists and channel assignments shown below.</p>
        <ul v-if="deleteReview.usage.lists.length" aria-label="Affected filler lists">
          <li v-for="list in deleteReview.usage.lists" :key="list.id"><bdi>{{ list.name }}</bdi></li>
        </ul>
        <ul v-if="deleteReview.usage.channels.length" aria-label="Affected channels">
          <li v-for="channel in deleteReview.usage.channels" :key="channel.number">
            {{ channel.number }} &middot; <bdi>{{ channel.name }}</bdi>
            <span v-if="channel.fallback"> &middot; Fallback clip removed</span>
            <span v-if="channel.programming"> &middot; Scheduled slots become Flex</span>
          </li>
        </ul>
        <p v-if="deleteReview.usage.channels.length">Affected channels will use remaining eligible filler or their fallback screen.</p>
      </template>
      <div class="filler-delete-buttons">
        <button class="btn btn-secondary" value="cancel" autofocus>Cancel</button>
        <button class="btn btn-danger" value="delete">Delete clip</button>
      </div>
    </form>
  </dialog>
  <dialog ref="videoDialog" class="filler-video-dialog" aria-labelledby="filler-video-title" @close="playingClip = null">
    <div v-if="playingClip" class="filler-fields">
      <div class="filler-inline"><h6 id="filler-video-title">{{ playingClip.name }}</h6>
        <button class="btn btn-sm btn-secondary" type="button" @click="closeVideo">Close</button></div>
      <video controls playsinline preload="metadata" :src="clipUrl(playingClip.id)"></video>
    </div>
  </dialog>
</section>`,
};
