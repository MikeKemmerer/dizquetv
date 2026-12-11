const MIME = 'video/mp4; codecs="avc1.42C01F, mp4a.40.2"';
const defaults = { next: 'PageDown', previous: 'PageUp', quieter: 'ArrowDown', louder: 'ArrowUp',
    guide: 'g', settings: 's', fullscreen: 'f' };
const controls = { next: 'Next channel', previous: 'Previous channel', quieter: 'Quieter', louder: 'Louder',
    guide: 'Guide', settings: 'Settings', fullscreen: 'Fullscreen' };

function keysFromStorage() {
    try {
        const keys = JSON.parse(localStorage.getItem('dizquetv-browser-tv-keys'));
        const values = Object.keys(defaults).map(key => keys?.[key]);
        if (values.every(validKey) && new Set(values).size === values.length) return keys;
    } catch { /* Local preferences are optional. */ }
    return { ...defaults };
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
        lowerThird: false, keys: keysFromStorage(), keyError: '', muted: false, isFullscreen: false, fullscreenNotice: '' }),
    computed: {
        supported() { return typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(MIME); },
        current() { return this.channels.find(item => String(item.id) === String(this.channel)); },
        options() { return Object.entries(controls); },
        stations() { return this.channels.filter(item => item.id !== undefined); },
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
            this.loadGuide();
            try {
                await streamInto(player, media, number, signalController.signal);
            } catch (error) {
                if (!signalController.signal.aborted) { this.error = error.message; this.stop(); }
            }
        },
        startFullscreen() {
            if (!this.isFullscreen) this.fullscreen();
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
            if (this.dedicated) this.$nextTick(() => this.$refs.fullscreenButton?.focus());
        },
        async loadGuide() {
            try { this.guide = (await this.dizquetv.getNowNext()).channels || {}; }
            catch { this.guide = {}; }
        },
        onPlaying() {
            if (this.channel === null || !this.status) return;
            this.status = '';
            this.lowerThird = true;
            this.lowerTimer = setTimeout(() => { this.lowerThird = false; }, 5000);
        },
        stop() {
            this.connection?.abort();
            this.connection = null;
            clearTimeout(this.lowerTimer);
            this.lowerThird = false;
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
                event.target.closest(this.dedicated ? 'input, textarea, select, [contenteditable]' :
                    'input, textarea, select, [contenteditable], button, a')) return;
            const action = Object.keys(this.keys).find(name => this.keys[name] === event.key);
            if (!action) return;
            event.preventDefault();
            if (action === 'next' || action === 'previous') this.change(action === 'next' ? 1 : -1);
            else if (action === 'quieter' || action === 'louder') {
                const player = this.$refs.video;
                player.volume = Math.min(1, Math.max(0, player.volume + (action === 'louder' ? .05 : -.05)));
            } else if (action === 'fullscreen') this.fullscreen();
            else this.togglePanel(action);
        },
    },
    template: `
<section class="browser-tv" :class="{ 'browser-tv-dedicated': dedicated }" aria-labelledby="browser-tv-heading" @keydown="dedicated && keydown($event)">
  <header v-if="dedicated" class="browser-tv-header">
    <h1 id="browser-tv-heading">Browser TV</h1>
    <slot name="tuner"></slot>
    <button v-if="supported && channel === null" ref="fullscreenButton" type="button" class="btn btn-primary" :disabled="selected === undefined"
      @click="startFullscreen">{{ isFullscreen ? 'Watch selected channel' : 'Watch fullscreen' }}</button>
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
      <p v-if="dedicated && channel === null" class="browser-tv-idle">Choose a channel and select Watch fullscreen.</p>
      <div v-if="lowerThird && current" class="browser-tv-lower">
        <strong>{{ current.description }}</strong>
        <span>{{ guide[channel]?.now?.title || 'Guide information unavailable' }}</span>
      </div>
    </div>
    <p v-if="status" role="status">{{ status }}</p>
    <p v-if="dedicated && current" class="browser-tv-station">{{ current.description }}</p>
    <div v-if="channel !== null" class="filler-inline">
      <button type="button" class="btn btn-secondary" @click="change(-1)">Previous channel</button>
      <button type="button" class="btn btn-secondary" @click="change(1)">Next channel</button>
      <button v-if="!dedicated" type="button" class="btn btn-secondary" @click="fullscreen">{{ isFullscreen ? 'Exit fullscreen' : 'Fullscreen' }}</button>
      <button v-if="dedicated" type="button" class="btn btn-secondary" :aria-pressed="muted" @click="$refs.video.muted = !muted">Mute</button>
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
