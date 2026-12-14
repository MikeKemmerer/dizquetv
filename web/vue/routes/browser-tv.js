const MIME = 'video/mp4; codecs="avc1.42C01F, mp4a.40.2"';
const defaults = { next: 'PageDown', previous: 'PageUp', quieter: 'ArrowDown', louder: 'ArrowUp',
    guide: 'g', settings: 's', fullscreen: 'f' };
const controls = { next: 'Next channel', previous: 'Previous channel', quieter: 'Quieter', louder: 'Louder',
    guide: 'Guide', settings: 'Settings', fullscreen: 'Fullscreen', info: 'Info' };

function keysFromStorage() {
    try {
        const keys = JSON.parse(localStorage.getItem('dizquetv-browser-tv-keys'));
        const values = Object.keys(defaults).map(key => keys?.[key]);
        if (values.every(validKey) && new Set(values).size === values.length) {
            const info = validKey(keys.info) && !values.includes(keys.info) ? keys.info :
                [...'iabcdefghijklmnopqrstuvwxyz'].find(key => !values.includes(key));
            return { ...Object.fromEntries(Object.keys(defaults).map(key => [key, keys[key]])), info };
        }
    } catch { /* Local preferences are optional. */ }
    return { ...defaults, info: 'i' };
}

function validKey(key) {
    return typeof key === 'string' && /^(?:[a-z0-9]|PageUp|PageDown|ArrowUp|ArrowDown|ArrowLeft|ArrowRight)$/.test(key);
}

function waitFor(target, name, signal) {
    return new Promise((resolve, reject) => {
        function settle(error) {
            target.removeEventListener(name, success);
            target.removeEventListener('error', failed);
            signal.removeEventListener('abort', canceled);
            error ? reject(error) : resolve();
        }
        const success = () => settle();
        const failed = () => settle(new Error('The browser could not decode the TV stream.'));
        const canceled = () => settle(signal.reason);
        if (signal.aborted) return canceled();
        target.addEventListener(name, success, { once: true });
        target.addEventListener('error', failed, { once: true });
        signal.addEventListener('abort', canceled, { once: true });
    });
}

async function operation(buffer, signal, run) {
    run();
    await waitFor(buffer, 'updateend', signal);
}

async function streamInto(video, media, number, signal) {
    const responsePromise = fetch(`/api/browser-tv/${number}`, { signal });
    // The response can fail before sourceopen. Observe it until it is awaited.
    responsePromise.catch(() => {});
    await waitFor(media, 'sourceopen', signal);
    const response = await responsePromise;
    if (!response.ok || !response.body) {
        throw new Error(response.status === 503 ? 'Browser TV is busy. Try again in a moment.' : 'The channel could not start browser playback.');
    }
    const buffer = media.addSourceBuffer(MIME);
    const reader = response.body.getReader();
    try {
        let started = false, pausedAt = null;
        while (!signal.aborted) {
            const end = buffer.buffered.length ? buffer.buffered.end(buffer.buffered.length - 1) : 0;
            if (started && (video.paused || end > video.currentTime + 12)) {
                if (video.paused && Date.now() - (pausedAt ??= Date.now()) >= 30000) {
                    throw new Error('Playback stopped after a long pause. Select Watch in browser to reconnect.');
                }
                await new Promise(resolve => setTimeout(resolve, 250));
                continue;
            }
            pausedAt = null;
            if (video.currentTime > 24 && buffer.buffered.length && buffer.buffered.start(0) < video.currentTime - 24) {
                await operation(buffer, signal, () => buffer.remove(0, video.currentTime - 12));
            }
            const { value, done } = await reader.read();
            if (done) break;
            await operation(buffer, signal, () => buffer.appendBuffer(value));
            if (!started && buffer.buffered.length && buffer.buffered.end(0) > buffer.buffered.start(0)) {
                started = true;
                if (buffer.buffered.start(0) > video.currentTime) video.currentTime = buffer.buffered.start(0);
                video.play().catch(() => {});
            }
        }
        if (!signal.aborted && media.readyState === 'open') media.endOfStream();
        if (!started && !signal.aborted) throw new Error('No playable video arrived from this channel.');
    } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

module.exports = {
    name: 'BrowserTv',
    props: { channels: Array, selected: [Number, String], dizquetv: Object, dedicated: Boolean },
    data: () => ({ channel: null, status: '', error: '', fit: 'contain', panel: '', guide: {},
        infoMode: '', infoSample: null, scheduleTime: null,
        keys: keysFromStorage(), keyError: '', muted: false, isFullscreen: false, fullscreenNotice: '' }),
    computed: {
        supported() { return typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(MIME); },
        current() { return this.channels.find(item => String(item.id) === String(this.channel)); },
        options() { return Object.entries(controls); },
        stations() { return this.channels.filter(item => item.id !== undefined); },
        airing() {
            const sample = this.infoSample;
            if (!sample || this.scheduleTime >= sample.freshUntil ||
                !(sample.start <= this.scheduleTime && this.scheduleTime < sample.stop)) return null;
            return sample.program;
        },
        airtime() {
            if (!this.airing) return '';
            const { start, stop, timeZone } = this.infoSample;
            const format = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit',
                ...(timeZone ? { timeZone, timeZoneName: 'short' } : {}) });
            return `${format.format(start)} – ${format.format(stop)}`;
        },
        progress() {
            if (!this.airing) return 0;
            const { start, stop } = this.infoSample;
            return Math.floor((this.scheduleTime - start) / (stop - start) * 100);
        },
    },
    mounted() { this.$el.ownerDocument?.addEventListener('fullscreenchange', this.syncFullscreen); },
    beforeUnmount() {
        this.$el.ownerDocument?.removeEventListener('fullscreenchange', this.syncFullscreen);
        this.stop();
    },
    methods: {
        async watch(number = this.selected) {
            if (number === undefined || !this.supported || String(number) === String(this.channel)) return;
            this.stop();
            this.error = '';
            this.channel = number;
            this.status = 'Tuning channel…';
            const signalController = new AbortController();
            this.connection = signalController;
            const media = new MediaSource();
            this.mediaUrl = URL.createObjectURL(media);
            const player = this.$refs.video;
            player.src = this.mediaUrl;
            player.play().catch(() => {});
            if (this.panel === 'guide') this.loadGuide();
            try {
                await streamInto(player, media, number, signalController.signal);
            } catch (error) {
                if (!signalController.signal.aborted) { this.error = error.message; this.stop(); }
            }
        },
        startWatching() {
            this.watch();
            this.$nextTick(() => this.$refs.stage?.focus());
        },
        tuneFromGuide(number) {
            this.watch(number);
            this.panel = '';
            this.$nextTick(() => this.$refs.guideButton?.focus());
        },
        stopWatching() {
            this.stop();
            if (this.dedicated) this.$nextTick(() => this.$refs.watchButton?.focus());
        },
        async loadGuide() {
            try { this.guide = (await this.dizquetv.getNowNext()).channels || {}; }
            catch { this.guide = {}; }
        },
        onPlaying() {
            if (this.channel === null || !this.status) return;
            this.status = '';
            if (this.panel || this.infoMode) return;
            this.openInfo('auto');
            this.infoDismiss = setTimeout(() => this.closeInfo(), 5000);
        },
        openInfo(mode) {
            clearTimeout(this.infoDismiss);
            this.panel = '';
            this.infoMode = mode;
            if (!this.infoClock) {
                this.refreshInfo();
                this.infoClock = setInterval(this.updateInfoClock, 1000);
            }
        },
        toggleInfo() {
            if (this.infoMode === 'pinned') return this.closeInfo();
            this.openInfo('pinned');
            this.$nextTick(() => {
                if (this.infoMode === 'pinned') this.$refs.banner?.focus({ preventScroll: true });
            });
        },
        closeInfo() {
            const banner = this.$refs.banner;
            if (banner?.ownerDocument && banner.contains(banner.ownerDocument.activeElement)) this.$refs.infoButton?.focus();
            clearTimeout(this.infoDismiss);
            clearInterval(this.infoClock);
            this.infoClock = null;
            this.infoRequest?.abort();
            this.infoRequest = null;
            this.infoRetryAt = null;
            this.infoMode = '';
            this.infoSample = null;
            this.scheduleTime = null;
        },
        async refreshInfo() {
            this.infoRequest?.abort();
            const request = new AbortController();
            this.infoRequest = request;
            const timeout = setTimeout(() => request.abort(), 4000);
            const number = this.channel;
            try {
                const data = await this.dizquetv.getNowNext(number, request.signal);
                if (request.signal.aborted || this.infoRequest !== request) return;
                const { sampledAt, updatedAt, freshUntil, timeZone } = data;
                if (!Number.isFinite(sampledAt) || !Number.isFinite(updatedAt) || updatedAt > sampledAt ||
                    !Number.isFinite(freshUntil) || freshUntil <= sampledAt) return;
                const listing = data.channels?.[number];
                const program = listing?.now;
                const start = Date.parse(program?.start);
                const stop = Date.parse(program?.stop);
                const boundary = start <= sampledAt && sampledAt < stop ? stop : Date.parse(listing?.next?.start);
                this.infoSample = { program, start, stop, timeZone, sampledAt, freshUntil,
                    receivedAt: performance.now(), refreshAt: boundary > sampledAt ? Math.min(boundary, freshUntil) : freshUntil };
                this.updateInfoClock();
            } catch { /* Channel identity remains available without the guide. */ }
            finally {
                clearTimeout(timeout);
                if (this.infoRequest === request) {
                    this.infoRequest = null;
                    this.infoRetryAt = this.infoSample ? null : performance.now() + 5000;
                }
            }
        },
        updateInfoClock() {
            const sample = this.infoSample;
            if (!sample) {
                if (this.infoMode === 'pinned' && !this.infoRequest &&
                    this.infoRetryAt != null && performance.now() >= this.infoRetryAt) this.refreshInfo();
                return;
            }
            this.scheduleTime = sample.sampledAt + performance.now() - sample.receivedAt;
            if (this.scheduleTime >= sample.refreshAt && !this.infoRequest) {
                this.infoSample = null;
                this.refreshInfo();
            }
        },
        stop() {
            this.connection?.abort();
            this.connection = null;
            this.closeInfo();
            const player = this.$refs.video;
            if (this.mediaUrl) {
                player?.removeAttribute('src');
                player?.load();
                URL.revokeObjectURL(this.mediaUrl);
                this.mediaUrl = null;
            }
            this.channel = null;
            this.status = '';
        },
        syncFullscreen() {
            this.isFullscreen = document.fullscreenElement === (this.dedicated ? this.$el : this.$refs.stage);
        },
        async fullscreen() {
            const target = this.dedicated ? this.$el : this.$refs.stage;
            this.fullscreenNotice = '';
            try {
                if (document.fullscreenElement === target) await document.exitFullscreen();
                else await target.requestFullscreen();
            } catch {
                this.fullscreenNotice = 'Fullscreen is unavailable. You can continue watching in this window.';
            }
        },
        change(step) {
            const options = this.stations;
            const index = options.findIndex(item => String(item.id) === String(this.channel));
            if (index >= 0 && options.length > 1) this.watch(options[(index + step + options.length) % options.length].id);
        },
        togglePanel(name) {
            if (this.infoMode) this.closeInfo();
            this.panel = this.panel === name ? '' : name;
            if (this.panel === 'guide') this.loadGuide();
        },
        assign(name, event) {
            const key = event.target.value.trim();
            if (!validKey(key) || Object.entries(this.keys).some(([action, value]) => action !== name && key === value)) {
                this.keyError = 'Choose a unique lowercase letter, digit, arrow key name, PageUp or PageDown.';
                event.target.value = this.keys[name];
                return;
            }
            this.keyError = '';
            this.keys[name] = key;
            try { localStorage.setItem('dizquetv-browser-tv-keys', JSON.stringify(this.keys)); }
            catch { this.keyError = 'The mapping works for this session, but local storage is unavailable.'; }
        },
        keydown(event) {
            if (this.channel === null || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
                event.target.closest('input, textarea, select, [contenteditable]') ||
                (!this.dedicated && event.key !== this.keys.info && event.target.closest('button, a'))) return;
            const action = Object.keys(this.keys).find(name => this.keys[name] === event.key);
            if (!action) return;
            event.preventDefault();
            if (action === 'next' || action === 'previous') this.change(action === 'next' ? 1 : -1);
            else if (action === 'quieter' || action === 'louder') {
                const player = this.$refs.video;
                player.volume = Math.min(1, Math.max(0, player.volume + (action === 'louder' ? .05 : -.05)));
            }             else if (action === 'fullscreen') this.fullscreen();
            else if (action === 'info') {
                if (!event.repeat) this.toggleInfo();
            }
            else this.togglePanel(action);
        },
    },
    template: `
<section class="browser-tv" :class="{ 'browser-tv-dedicated': dedicated }" aria-labelledby="browser-tv-heading" @keydown="dedicated && keydown($event)">
  <header v-if="dedicated" class="browser-tv-header">
    <h1 id="browser-tv-heading">Browser TV</h1>
    <slot name="tuner"></slot>
    <button v-if="supported && channel === null" ref="watchButton" type="button" class="btn btn-primary" :disabled="selected === undefined"
      @click="startWatching">Watch selected channel</button>
    <button v-if="supported && channel !== null && selected !== undefined && String(channel) !== String(selected)" type="button"
      class="btn btn-primary" @click="watch()">Tune selected channel</button>
    <button v-if="supported && (channel !== null || isFullscreen)" type="button" class="btn btn-secondary"
      @click="fullscreen">{{ isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen' }}</button>
  </header>
  <h6 v-else id="browser-tv-heading">Browser TV</h6>
  <p v-if="!supported">This browser does not support the TV stream format. Use the external player.</p>
  <button v-if="supported && !dedicated" type="button" class="btn btn-primary" :disabled="selected === undefined || channel !== null" @click="watch()">Watch in browser</button>
  <div ref="stage" :hidden="channel === null && !dedicated" class="browser-tv-stage" tabindex="0" role="region" aria-label="TV playback and shortcuts" @keydown="!dedicated && keydown($event)">
    <div class="browser-tv-frame">
      <video ref="video" :hidden="dedicated && channel === null" controls playsinline preload="none" :style="{ objectFit: fit }" @playing="onPlaying" @volumechange="muted = $event.target.muted"></video>
      <p v-if="dedicated && channel === null" class="browser-tv-idle">Choose a channel and select Watch selected channel.</p>
      <section v-show="infoMode" ref="banner" id="browser-tv-info" class="browser-tv-info" aria-label="Program information"
        :tabindex="infoMode === 'pinned' ? -1 : null" :class="{ 'browser-tv-info-auto': infoMode === 'auto' }">
        <strong>{{ current?.description || ('Channel ' + channel) }}</strong>
        <template v-if="airing">
          <h2>{{ airing.title }}</h2>
          <p v-if="airing.episodeTitle">{{ airing.episodeTitle }}</p>
          <div class="browser-tv-airtime">
            <span>{{ airtime }}</span>
            <label>Schedule progress <progress :value="progress" max="100"></progress></label>
          </div>
          <p v-if="airing.summary">{{ airing.summary }}</p>
        </template>
        <p v-else>Program information unavailable</p>
        <button v-if="infoMode === 'pinned'" type="button" class="btn btn-secondary" @click="closeInfo">Close info</button>
      </section>
    </div>
    <p v-if="status" role="status">{{ status }}</p>
    <p v-if="dedicated && current" class="browser-tv-station">{{ current.description }}</p>
    <div v-if="channel !== null" class="filler-inline">
      <button type="button" class="btn btn-secondary" @click="change(-1)">Previous channel</button>
      <button type="button" class="btn btn-secondary" @click="change(1)">Next channel</button>
      <button v-if="!dedicated" type="button" class="btn btn-secondary" @click="fullscreen">{{ isFullscreen ? 'Exit fullscreen' : 'Fullscreen' }}</button>
      <button v-if="dedicated" type="button" class="btn btn-secondary" :aria-pressed="muted" @click="$refs.video.muted = !muted">Mute</button>
      <button ref="infoButton" type="button" class="btn btn-secondary" :aria-expanded="!!infoMode" aria-controls="browser-tv-info"
        @click="toggleInfo">Info</button>
      <button ref="guideButton" type="button" class="btn btn-secondary" :aria-expanded="panel === 'guide'" @click="togglePanel('guide')">Guide</button>
      <button type="button" class="btn btn-secondary" :aria-expanded="panel === 'settings'" @click="togglePanel('settings')">Quick settings</button>
      <button type="button" class="btn btn-secondary" @click="stopWatching">Stop watching</button>
    </div>
    <div v-if="channel !== null && panel === 'guide'" class="browser-tv-guide" aria-label="Current channel guide">
      <p v-if="guide[channel]?.now">Now: {{ guide[channel].now.title }}<template v-if="guide[channel].now.episodeTitle"> — {{ guide[channel].now.episodeTitle }}</template></p>
      <p v-if="guide[channel]?.next">Next: {{ guide[channel].next.title }}<template v-if="guide[channel].next.episodeTitle"> — {{ guide[channel].next.episodeTitle }}</template></p>
      <p v-if="!guide[channel]?.now && !guide[channel]?.next">Guide information unavailable.</p>
      <ul v-if="dedicated" class="browser-tv-stations">
        <li v-for="station in stations" :key="station.id">
          <button type="button" class="btn btn-secondary" :aria-current="String(station.id) === String(channel) ? 'true' : null"
            @click="tuneFromGuide(station.id)">{{ station.description }}<template v-if="guide[station.id]?.now"> — {{ guide[station.id].now.title }}<template v-if="guide[station.id].now.episodeTitle"> — {{ guide[station.id].now.episodeTitle }}</template></template></button>
        </li>
      </ul>
    </div>
    <div v-else-if="channel !== null && panel === 'settings'" class="filler-fields">
      <label>Picture fit <select class="form-control" v-model="fit"><option value="contain">Fit</option><option value="cover">Fill</option></select></label>
      <p>Volume uses the video controls. Subtitles already burned into a channel cannot be switched off here.</p>
      <p>Shortcuts work when the player is focused, not while typing or using a control.</p>
      <label v-for="[action, label] in options" :key="action">{{ label }}
        <input class="form-control" :value="keys[action]" @change="assign(action, $event)">
      </label>
      <p v-if="keyError" role="alert">{{ keyError }}</p>
    </div>
    <p v-if="fullscreenNotice" role="status">{{ fullscreenNotice }}</p>
  </div>
  <p v-if="error" class="text-danger" role="alert">{{ error }}</p>
</section>`,
};
