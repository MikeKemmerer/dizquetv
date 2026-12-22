const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { PassThrough, Transform, pipeline } = require('node:stream');
const { finished } = require('node:stream/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { Random } = require('random-js');
const { GUIDE_REFRESH, guideDisplay, guideWindow, guideBoard, renderGuide } = require('./generated-guide');
const { ART_SIZE, BACKGROUND, FONTS, PLATE_WIDTH, artworkPlateFilters, musicFields, musicFilters } =
    require('./generated-music-display');
const random = new Random();
const DEFAULT_ART = Buffer.concat([Buffer.from(`P6\n${PLATE_WIDTH} ${ART_SIZE}\n255\n`),
    Buffer.alloc(PLATE_WIDTH * ART_SIZE * 3, Buffer.from(BACKGROUND.slice(2), 'hex'))]);
const PCM_BYTES_PER_MS = 48000 * 2 * 2 / 1000;

const text = (value, limit) => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, limit);
const stamp = date => Number.isFinite(date) ? new Date(date).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'Unavailable';

function weatherstarSource(number, zip, env = process.env) {
    if (!/^[1-9]\d{0,8}$/.test(String(number))) return null;
    if (typeof zip !== 'string' || !/^\d{5}$/.test(zip)) return null;
    const origin = env[`DIZQUETV_WS4KP_ORIGIN_${number}`] ?? env.DIZQUETV_WS4KP_ORIGIN;
    if (!origin) return null;
    try {
        const url = new URL(origin);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
            url.search || url.hash || url.pathname !== '/') return null;
        return new URL(`/zip/${zip}/stream/stream.m3u8`, url).href;
    } catch { return null; }
}

async function configureGenerated(value, music, weatherstarAvailable = () => false) {
    if (value === null) return null;
    if (!value || !['guide', 'weather', 'weatherstar', 'music'].includes(value.type)) throw new RangeError('Choose a supported generated channel type.');
    const playbackOrder = value.playbackOrder === undefined ? 'linear' : value.playbackOrder;
    if (!['linear', 'shuffle'].includes(playbackOrder)) throw new RangeError('Choose playlist order or shuffle.');
    const backgroundOrder = value.music && playbackOrder === 'shuffle' ? { playbackOrder } : {};
    if (value.type === 'weatherstar') {
        if (typeof value.zip !== 'string' || !/^\d{5}$/.test(value.zip)) throw new RangeError('Enter a five-digit US ZIP code.');
        if (!weatherstarAvailable(value.zip)) throw new RangeError('Set a WeatherStar capture origin on the dizqueTV server before saving.');
        const sound = value.music ? { music: await music.bind(value.music.id, value.music.playlist, value.music.profile) } : {};
        return { type: 'weatherstar', zip: value.zip, ...sound, ...backgroundOrder };
    }
    const sound = value.music ? { music: await music.bind(value.music.id, value.music.playlist, value.music.profile) } : {};
    if (value.type === 'music') {
        if (!sound.music || !['artwork', 'waveform', 'black'].includes(value.visual)) throw new RangeError('Select a playlist and music display.');
        return { type: 'music', visual: value.visual, playbackOrder, ...sound };
    }
    if (value.type === 'guide') return { type: 'guide', ...sound, ...backgroundOrder };
    if (!Array.isArray(value.locations) || !value.locations.length || value.locations.length > 8) {
        throw new RangeError('Add between one and eight US forecast locations.');
    }
    return { type: 'weather', ...sound, ...backgroundOrder, locations: value.locations.map(location => {
        const name = text(location?.name, 64), { latitude, longitude } = location || {};
        if (!name || !Number.isFinite(latitude) || !Number.isFinite(longitude) ||
            Math.abs(latitude) > 90 || Math.abs(longitude) > 180) throw new RangeError('Enter a location name and valid coordinates.');
        return { name, latitude, longitude };
    }) };
}

async function weatherBoard(forecast, locations, now) {
    const location = locations[Math.floor(now / 15000) % locations.length];
    const forecastData = await forecast(location.latitude, location.longitude);
    return { title: location.name, footer: `${forecastData.state === 'stale' ? 'Stale forecast' : 'Weather.gov'}: ${stamp(forecastData.updatedAt)}`,
        body: forecastData.periods.map(period =>
            `${text(period.name, 28).padEnd(28)}  ${period.temperature}${period.unit}  ${text(period.summary, 56)}`).join('\n') ||
            'Forecast unavailable for this location' };
}

class GeneratedChannels {
    constructor({ binary, font, guide, forecast, music, now = Date.now, launch = spawn, weatherstar = weatherstarSource,
        guideTimeZone = process.env.DIZQUETV_GUIDE_TIME_ZONE || undefined, shuffle = tracks => random.shuffle(tracks) }) {
        Object.assign(this, { binary, font, guide, forecast, music, now, launch, weatherstar, shuffle });
        this.guideDisplay = guideDisplay(guideTimeZone);
        this.active = new Map();
        this.closed = false;
    }

    async serve(channel, res, settings = {}) {
        let job = this.active.get(channel.number);
        const definition = channel._generatedChannel;
        if (job && job.revision !== channel._revision) {
            this.stop(job);
            return res.status(503).send('Channel settings changed. Tune in again.');
        }
        const relay = definition.type === 'weatherstar';
        const active = [...this.active.values()].filter(item => Boolean(item.bridge) === relay).length;
        if (this.closed || (!job && active >= 2)) return res.status(503).send('Generated channel capacity reached.');
        if (!job) {
            const bridge = definition.type === 'weatherstar' ? this.weatherstar(channel.number, definition.zip) : null;
            if (definition.type === 'weatherstar' && !bridge) return res.status(503).send('WeatherStar bridge is not configured.');
            // Plex DVR may fail to detect the sample rate of ADTS AAC when copying an MPEG-TS stream.
            const ac3 = settings.normalizeAudioCodec === true && ['ac3', 'ac3_fixed'].includes(settings.audioEncoder);
            const audioArgs = ac3 ? ['-c:a', settings.audioEncoder, '-ar', '48000', '-ac', '2', '-b:a', '192k'] :
                ['-c:a', 'aac', '-b:a', '128k'];
            job = { number: channel.number, revision: channel._revision, definition, name: channel.name, audioArgs, ac3,
                viewers: new Set(), abort: new AbortController(), bridge };
            this.active.set(job.number, job);
            job.done = this.run(job).catch(() => this.stop(job)).finally(async () => {
                if (job.dir) await fs.rm(job.dir, { recursive: true, force: true });
                if (this.active.get(job.number) === job) this.active.delete(job.number);
            }).catch(() => {});
        }
        if (job.stopped || job.viewers.size >= 12) return res.status(503).send('Generated channel is busy.');
        res.setHeader('Content-Type', 'video/mp2t');
        res.setHeader('Cache-Control', 'no-store');
        job.viewers.add(res);
        res.once('close', () => {
            job.viewers.delete(res);
            if (!job.viewers.size) this.stop(job);
        });
    }

    async updateBoard(job) {
        if (job.definition.type === 'music') {
            if (job.definition.visual === 'black' || job.stopped) return;
            const artwork = job.definition.visual === 'artwork';
            const fields = musicFields(job.track, (job.playedBytes || 0) / PCM_BYTES_PER_MS, artwork);
            job.musicFields ??= {};
            for (const [file, value] of Object.entries(fields)) {
                if (artwork && file !== 'time') continue;
                if (job.musicFields[file] === value) continue;
                await fs.writeFile(path.join(job.dir, `${file}.tmp`), value);
                await fs.rename(path.join(job.dir, `${file}.tmp`), path.join(job.dir, `${file}.txt`));
                job.musicFields[file] = value;
            }
            return;
        }
        const now = this.now();
        if (job.definition.type === 'guide') {
            const window = guideWindow(now, job.guideStep ?? 0, this.guideDisplay);
            const board = guideBoard(this.guide(window), job.name, now, window, this.guideDisplay);
            await renderGuide(job, board, this.binary(), this.launch);
            job.guideStep = window.step + 1;
            return;
        }
        const board = await weatherBoard(this.forecast, job.definition.locations, now);
        if (job.stopped) return;
        for (const [file, value] of Object.entries(board)) {
            await fs.writeFile(path.join(job.dir, `${file}.tmp`), value);
            await fs.rename(path.join(job.dir, `${file}.tmp`), path.join(job.dir, `${file}.txt`));
        }
    }

    async audio(job) {
        const bound = job.definition.music;
        const artwork = job.definition.type === 'music' && job.definition.visual === 'artwork';
        const readCycle = async () => {
            let tracks;
            try { tracks = await this.music.tracks(bound, job.abort.signal); } catch { tracks = []; }
            return job.definition.playbackOrder === 'shuffle' ? this.shuffle(tracks.slice()) : tracks;
        };
        let nextCycle = readCycle(), upcoming, warming = false;
        while (!job.stopped) {
            const cycle = await nextCycle;
            let played = false;
            for (const [index, track] of cycle.entries()) {
                if (job.stopped) return;
                job.track = track;
                job.playedBytes = 0;
                const preparedArt = upcoming?.track === track ? upcoming.art : null;
                const next = index + 1 < cycle.length ? Promise.resolve(cycle[index + 1]) :
                    (nextCycle = readCycle()).then(tracks => tracks[0]);
                const download = new AbortController();
                const signal = AbortSignal.any([job.abort.signal, download.signal]);
                const art = artwork && this.updateArt(job, track, preparedArt, signal).catch(() => {});
                const prepared = {};
                upcoming = prepared;
                next.then(async nextTrack => {
                    if (!nextTrack || job.stopped || signal.aborted) return;
                    prepared.track = nextTrack;
                    if (artwork) void this.prepareArtwork(job, nextTrack, signal).then(buffer => {
                        if (!signal.aborted) prepared.art = buffer;
                    });
                    const sameTrack = track.path && track.path === nextTrack.path &&
                        track.bytes === nextTrack.bytes && track.updatedAt === nextTrack.updatedAt &&
                        track.duration === nextTrack.duration;
                    if (warming || sameTrack) return;
                    warming = true;
                    try {
                        await this.music.prefetch?.(bound, nextTrack, signal);
                    } finally {
                        warming = false;
                    }
                }).catch(() => {});
                try {
                    if (await this.decode(job, track, art)) played = true;
                } finally {
                    if (art) await art;
                    // A canceled speculative lookup must not hold up the next decoder.
                    download.abort();
                }
            }
            if (!played && !job.stopped) {
                job.track = null;
                if (artwork) await this.updateArt(job, null, null, job.abort.signal).catch(() => {});
                await this.decode(job);
            }
            if (!cycle.length && !job.stopped) nextCycle = readCycle();
        }
    }

    startAudio(job) {
        const sink = job.encoder.stdin;
        const silence = Buffer.alloc(3840); // 20 ms of 48 kHz stereo s16le.
        let next = performance.now();
        const pump = () => {
            if (job.stopped || sink.destroyed) return;
            if (!sink.writableNeedDrain) {
                const pcm = job.pcm?.read(silence.length);
                if (!pcm) sink.write(silence);
                else {
                    if (job.definition.type === 'music' && job.definition.visual !== 'black') job.playedBytes += pcm.length;
                    if (pcm.length === silence.length) sink.write(pcm);
                    else {
                        const frame = Buffer.alloc(silence.length);
                        pcm.copy(frame);
                        sink.write(frame);
                    }
                }
            }
            const now = performance.now();
            next = Math.max(next + 20, now - 40);
            job.audioTimer = setTimeout(pump, Math.max(1, next - now));
        };
        pump();
        return this.audio(job);
    }

    async decode(job, track, pictureReady) {
        if (job.stopped) return false;
        if (!track) {
            await delay(3000, undefined, { signal: job.abort.signal }).catch(() => {});
            return false;
        }
        const signal = AbortSignal.any([job.abort.signal, AbortSignal.timeout(track.duration + 20000)]);
        let input;
        try {
            if (track) input = await this.music.open(job.definition.music, track, signal);
        } catch { return false; }
        if (input && pictureReady) {
            const ignoreError = () => {};
            input.on('error', ignoreError);
            await pictureReady;
            input.off('error', ignoreError);
        }
        if (!input || input.destroyed || input.errored || signal.aborted || job.stopped) { input?.destroy(); return false; }
        const decoder = this.launch(this.binary(), ['-hide_banner', '-loglevel', 'error', '-nostdin',
            '-protocol_whitelist', 'pipe', '-i', 'pipe:0', '-t', String((track.duration + 1000) / 1000),
            '-vn', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', '-f', 's16le', 'pipe:1'],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
        const pcm = new PassThrough();
        const drained = finished(pcm, { cleanup: true }).then(() => true, () => false);
        const cancel = () => {
            input.destroy();
            pcm.destroy();
            decoder.stdout.destroy();
            decoder.kill('SIGKILL');
        };
        signal.addEventListener('abort', cancel, { once: true });
        let checking = false;
        const check = setInterval(async () => {
            if (checking) return;
            checking = true;
            try { await this.music.check(job.definition.music); } catch { cancel(); }
            finally { checking = false; }
        }, 2000);
        let bytes = 0;
        pipeline(input, new Transform({
            transform(chunk, _encoding, done) {
                bytes += chunk.length;
                done(bytes > Math.min(track.bytes + 65536, 64 * 1024 * 1024) ? new Error('Audio exceeds its size limit') : null, chunk);
            },
        }), decoder.stdin, error => { if (error) cancel(); });
        decoder.stdout.on('error', cancel);
        decoder.stdout.pipe(pcm);
        job.pcm = pcm;
        try {
            const success = await new Promise(resolve => {
                decoder.once('error', () => resolve(false));
                decoder.once('close', code => resolve(code === 0));
            });
            return success && await drained;
        } finally {
            if (job.pcm === pcm) job.pcm = null;
            pcm.destroy();
            input.destroy();
            signal.removeEventListener('abort', cancel);
            clearInterval(check);
        }
    }

    async renderArtwork(job, track, input, signal) {
        signal.throwIfAborted();
        const work = await fs.mkdtemp(path.join(job.dir, 'plate-'));
        try {
            const { song, artist, album } = musicFields(track, 0, true);
            await Promise.all(Object.entries({ song, artist, album }).map(([field, value]) =>
                fs.writeFile(path.join(work, `${field}.txt`), value)));
            signal.throwIfAborted();
            return await new Promise(resolve => {
                const proc = this.launch(this.binary(), ['-hide_banner', '-loglevel', 'error', '-nostdin',
                    ...(input ? ['-protocol_whitelist', 'pipe', '-max_pixels', '16000000', '-i', 'pipe:0'] :
                        ['-f', 'lavfi', '-i', `color=${BACKGROUND}:s=${ART_SIZE}x${ART_SIZE}`]),
                    '-vf', artworkPlateFilters(Boolean(input)), '-filter_threads', '1', '-frames:v', '1',
                    '-c:v', 'ppm', '-f', 'image2pipe', 'pipe:1'],
                { cwd: work, windowsHide: true, signal, stdio: ['pipe', 'pipe', 'ignore'] });
                const chunks = [];
                let size = 0;
                proc.stdin.on('error', () => {});
                proc.stdout.on('data', chunk => {
                    size += chunk.length;
                    if (size > DEFAULT_ART.length + 256) proc.kill();
                    else chunks.push(chunk);
                });
                proc.once('error', () => {});
                proc.once('close', code => resolve(code === 0 && size && !signal.aborted ? Buffer.concat(chunks) : null));
                proc.stdin.end(input ? Buffer.from(input) : undefined);
            });
        } finally {
            await fs.rm(work, { recursive: true, force: true });
        }
    }

    prepareArtwork(job, track, owner) {
        const signal = AbortSignal.any([owner, AbortSignal.timeout(6000)]);
        const pending = job.artworkPending ??= new Set();
        const task = (async () => {
            if (signal.aborted) return null;
            let cancel;
            const aborted = new Promise(resolve => {
                cancel = () => resolve(null);
                signal.addEventListener('abort', cancel, { once: true });
            });
            let input;
            try {
                input = await Promise.race([this.music.artwork(job.definition.music, track, signal), aborted]);
            } finally { signal.removeEventListener('abort', cancel); }
            return input?.byteLength ? await this.renderArtwork(job, track, input, signal) : null;
        })().catch(() => null).finally(() => pending.delete(task));
        pending.add(task);
        return task;
    }

    async updateArt(job, track, prepared, signal) {
        const publish = art => {
            job.artWrite = (job.artWrite || Promise.resolve()).catch(() => {}).then(async () => {
                if (signal.aborted || job.stopped || job.track !== track || job.visibleArt === art) return;
                const temporary = path.join(job.dir, 'album.tmp');
                await fs.writeFile(temporary, art);
                if (signal.aborted || job.stopped || job.track !== track) return;
                await fs.rename(temporary, path.join(job.dir, 'album.ppm'));
                job.visibleArt = art;
            });
            return job.artWrite;
        };
        if (prepared) {
            try {
                const verified = await Promise.race([
                    Promise.resolve(this.music.check(job.definition.music)).then(() => true),
                    delay(250, false, { signal }),
                ]);
                if (verified) return publish(prepared);
            } catch { /* Never display a prepared cover if the grant is no longer valid. */ }
        }
        const art = track && !prepared && this.prepareArtwork(job, track, signal);
        let cover;
        if (art) void art.then(plate => { cover = plate; });
        const placeholder = await this.renderArtwork(job, track, null,
            AbortSignal.any([signal, AbortSignal.timeout(1500)])).catch(() => null);
        const readyCover = cover;
        await publish(readyCover || placeholder || DEFAULT_ART);
        if (art && !readyCover) void art.then(plate => plate && publish(plate)).catch(() => {});
    }

    async run(job) {
        if (job.bridge) return this.runWeatherstar(job);
        job.dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-board-'));
        if (job.stopped) return;
        const guide = job.definition.type === 'guide';
        const music = job.definition.music;
        const visualizer = job.definition.type === 'music' && job.definition.visual === 'waveform';
        const black = job.definition.type === 'music' && job.definition.visual === 'black';
        const artwork = job.definition.type === 'music' && job.definition.visual === 'artwork';
        if (visualizer || artwork) {
            await Promise.all(FONTS.map(font => fs.copyFile(path.join(path.dirname(this.font), font), path.join(job.dir, font))));
        } else if (!black) await fs.copyFile(this.font, path.join(job.dir, 'font.ttf'));
        await this.updateBoard(job);
        if (artwork) {
            await fs.writeFile(path.join(job.dir, 'album.ppm'), DEFAULT_ART);
            job.visibleArt = DEFAULT_ART;
        }
        if (job.stopped) return;
        const base = 'fontfile=font.ttf:reload=30:expansion=none:fontcolor=white';
        const filters = [
            `drawtext=${base}:textfile=body.txt:fontsize=23:line_spacing=15:x=48:y=145`,
            'drawbox=x=0:y=0:w=iw:h=108:color=0x172b3b:t=fill',
            'drawbox=x=0:y=648:w=iw:h=72:color=0x172b3b:t=fill',
            `drawtext=${base}:textfile=title.txt:fontsize=44:x=48:y=30`,
            `drawtext=${base}:textfile=footer.txt:fontsize=22:x=48:y=671`,
        ];
        const encoder = job.encoder = this.launch(this.binary(), [
            '-hide_banner', '-loglevel', 'error', '-nostdin', '-re',
            ...(guide ? ['-probesize', '32', '-analyzeduration', '1', '-f', 'image2', '-pattern_type', 'none', '-loop', '1', '-framerate', '2', '-i', 'guide.png'] :
                ['-f', 'lavfi', '-i', `color=${black ? 'black' : visualizer || artwork ? BACKGROUND : '0x101c27'}:s=1280x720:r=30`]),
            ...(music ? ['-probesize', '32', '-analyzeduration', '1',
                '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0'] :
                ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo']),
            // Read the mutable plate close to its presentation time, rather than filling an input queue.
            ...(artwork ? ['-thread_queue_size', '1', '-re', '-probesize', '32', '-analyzeduration', '1',
                '-f', 'image2', '-pattern_type', 'none', '-loop', '1', '-framerate', '12', '-i', 'album.ppm'] : []),
            ...(artwork || visualizer ? ['-filter_complex', musicFilters(artwork), '-map', '[picture]',
                '-map', artwork ? '1:a' : '[listen]'] : ['-map', '0:v', '-map', '1:a',
                ...(black ? [] : ['-vf', guide ? 'fps=30' : filters.join(',')]), ...(music && !black ? ['-af', 'volume=0.35'] : [])]),
            '-filter_threads', '1', '-filter_complex_threads', '1', '-threads', '2', '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency',
            '-pix_fmt', 'yuv420p', '-g', '60', ...job.audioArgs,
            '-mpegts_flags', '+resend_headers', '-muxdelay', '0', '-f', 'mpegts', 'pipe:1',
        ], { cwd: job.dir, windowsHide: true, stdio: [music ? 'pipe' : 'ignore', 'pipe', 'ignore'] });
        encoder.stdin?.on('error', () => this.stop(job));
        const audio = music ? this.startAudio(job).catch(() => this.stop(job)) : null;
        const interval = guide ? GUIDE_REFRESH : visualizer || artwork ? 250 : 15000;
        let timer, pendingRefresh;
        const schedule = () => { timer = setTimeout(() => { pendingRefresh = refresh(); }, interval); };
        const refresh = async () => {
            try {
                await this.updateBoard(job);
            } catch { /* Keep the last complete screen on a transient refresh failure. */ }
            if (!job.stopped) schedule();
        };
        if (!black) schedule();
        encoder.stdout.on('data', chunk => this.broadcast(job, chunk));
        try {
            await new Promise(resolve => {
                encoder.once('error', resolve);
                encoder.once('close', resolve);
            });
        } finally {
            this.stop(job);
            clearTimeout(timer);
            await pendingRefresh;
            await audio;
            await job.artWrite?.catch(() => {});
            await Promise.allSettled(job.artworkPending || []);
        }
    }

    async runWeatherstar(job) {
        const music = job.definition.music;
        const encoder = job.encoder = this.launch(this.binary(), [
            '-hide_banner', '-loglevel', 'error', '-nostdin', '-re',
            '-protocol_whitelist', 'http,https,tcp,tls', '-rw_timeout', '60000000',
            '-analyzeduration', '1000000', '-probesize', '1000000',
            '-f', 'hls', '-i', job.bridge,
            ...(music ? ['-probesize', '32', '-analyzeduration', '1', '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0'] : []),
            '-map', '0:v:0', '-map', music ? '1:a:0' : '0:a:0', '-c:v', 'copy',
            ...(music || job.ac3 ? job.audioArgs : ['-c:a', 'copy']),
            ...(music ? ['-af', 'volume=0.35'] : []),
            '-mpegts_flags', '+resend_headers', '-muxdelay', '0', '-f', 'mpegts', 'pipe:1',
        ], { windowsHide: true, stdio: [music ? 'pipe' : 'ignore', 'pipe', 'ignore'] });
        const fail = () => {
            if (job.stopped) return;
            for (const viewer of job.viewers) {
                if (!viewer.headersSent && !viewer.destroyed) {
                    job.viewers.delete(viewer);
                    viewer.status(502).type('text').send('The WeatherStar bridge is not streaming.');
                }
            }
            this.stop(job);
        };
        encoder.stdin?.on('error', fail);
        const audio = music ? this.startAudio(job).catch(fail) : null;
        let deadline = setTimeout(fail, 65000);
        let started = false;
        encoder.stdout.on('data', chunk => {
            if (!job.stopped) {
                if (!started) {
                    clearTimeout(deadline);
                    deadline = setTimeout(fail, 20000);
                    started = true;
                } else deadline.refresh();
                this.broadcast(job, chunk);
            }
        });
        try {
            await new Promise(resolve => {
                encoder.on('error', () => {});
                encoder.once('close', resolve);
            });
        } finally {
            clearTimeout(deadline);
            if (!job.stopped) fail();
            await audio;
        }
    }

    broadcast(job, chunk) {
        for (const viewer of job.viewers) {
            if (viewer.writableLength + chunk.length > 512 * 1024) viewer.destroy();
            else viewer.write(chunk);
        }
    }

    stop(job) {
        if (job.stopped) return;
        job.stopped = true;
        clearTimeout(job.audioTimer);
        job.abort.abort();
        job.encoder?.stdin?.destroy();
        job.encoder?.kill();
        for (const viewer of job.viewers) viewer.end();
        job.viewers.clear();
    }

    async shutdown() {
        this.closed = true;
        const jobs = [...this.active.values()];
        for (const job of jobs) this.stop(job);
        await Promise.all(jobs.map(job => job.done));
    }
}

module.exports = { GeneratedChannels, configureGenerated, weatherBoard, weatherstarSource };
