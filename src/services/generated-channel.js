const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Transform, pipeline } = require('node:stream');
const ART_SIZE = 384;
const DEFAULT_ART = Buffer.concat([Buffer.from(`P6\n${ART_SIZE} ${ART_SIZE}\n255\n`),
    Buffer.alloc(ART_SIZE * ART_SIZE * 3, 35)]);

const text = (value, limit) => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, limit);
const stamp = date => Number.isFinite(date) ? new Date(date).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'Unavailable';

async function configureGenerated(value, music) {
    if (value === null) return null;
    if (!value || !['guide', 'weather', 'music'].includes(value.type)) throw new RangeError('Choose a supported generated channel type.');
    const sound = value.music ? { music: await music.bind(value.music.id, value.music.playlist) } : {};
    if (value.type === 'music') {
        if (!sound.music || !['artwork', 'waveform', 'black'].includes(value.visual)) throw new RangeError('Select a playlist and music display.');
        return { type: 'music', visual: value.visual, ...sound };
    }
    if (value.type === 'guide') return { type: 'guide', ...sound };
    if (!Array.isArray(value.locations) || !value.locations.length || value.locations.length > 8) {
        throw new RangeError('Add between one and eight US forecast locations.');
    }
    return { type: 'weather', ...sound, locations: value.locations.map(location => {
        const name = text(location?.name, 64), { latitude, longitude } = location || {};
        if (!name || !Number.isFinite(latitude) || !Number.isFinite(longitude) ||
            Math.abs(latitude) > 90 || Math.abs(longitude) > 180) throw new RangeError('Enter a location name and valid coordinates.');
        return { name, latitude, longitude };
    }) };
}

function guideBoard(snapshot, name, now) {
    const current = Object.entries(snapshot?.channels || {}).slice(0, 40);
    const stale = snapshot?.updatedAt && now - snapshot.updatedAt > 30 * 60000;
    const rows = current.map(([number, entry]) =>
        `${text(number, 8).padStart(4)}  ${text(entry.now?.title || 'Off air', 38).padEnd(38)}  ${text(entry.next?.title || '-', 38)}`);
    return { title: name, footer: `${stale ? 'Stale guide' : 'Guide updated'}: ${stamp(snapshot?.updatedAt)}`,
        body: rows.length ? ['  CH  ON NOW                                  UP NEXT', ...rows].join('\n') : 'No guide listings available' };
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
    constructor({ binary, font, guide, forecast, music, now = Date.now, launch = spawn }) {
        Object.assign(this, { binary, font, guide, forecast, music, now, launch });
        this.active = new Map();
        this.closed = false;
    }

    async serve(channel, res) {
        let job = this.active.get(channel.number);
        const definition = channel._generatedChannel;
        if (job && job.revision !== channel._revision) {
            this.stop(job);
            return res.status(503).send('Channel settings changed. Tune in again.');
        }
        if (this.closed || (!job && this.active.size >= 2)) return res.status(503).send('Generated channel capacity reached.');
        if (!job) {
            job = { number: channel.number, revision: channel._revision, definition, name: channel.name,
                viewers: new Set(), abort: new AbortController() };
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
        const now = this.now();
        const board = job.definition.type === 'guide' ? guideBoard(this.guide(now), job.name, now) :
            job.definition.type === 'weather' ? await weatherBoard(this.forecast, job.definition.locations, now) :
                { title: job.name, body: '', footer: job.track ? `${job.track.title}  ${job.track.artist}` : 'Plex music unavailable' };
        if (job.stopped) return;
        for (const [file, value] of Object.entries(board)) {
            await fs.writeFile(path.join(job.dir, `${file}.tmp`), value);
            await fs.rename(path.join(job.dir, `${file}.tmp`), path.join(job.dir, `${file}.txt`));
        }
    }

    async audio(job) {
        const bound = job.definition.music;
        while (!job.stopped) {
            let tracks;
            try { tracks = await this.music.tracks(bound, job.abort.signal); } catch { tracks = []; }
            if (!tracks.length) {
                job.track = null;
                await this.decode(job);
                continue;
            }
            for (const track of tracks) {
                if (job.stopped) return;
                job.track = track;
                if (!await this.decode(job, track) && !job.stopped) {
                    job.track = null;
                    await this.decode(job);
                    break;
                }
            }
        }
    }

    async decode(job, track) {
        if (job.stopped) return false;
        const signal = AbortSignal.any([job.abort.signal, AbortSignal.timeout((track?.duration ?? 3000) + 20000)]);
        let input;
        try {
            if (track) input = await this.music.open(job.definition.music, track, signal);
        } catch { return false; }
        if (signal.aborted || job.stopped) { input?.destroy(); return false; }
        const decoder = this.launch(this.binary(), ['-hide_banner', '-loglevel', 'error', '-nostdin', '-re',
            ...(input ? ['-protocol_whitelist', 'pipe', '-i', 'pipe:0', '-t', String((track.duration + 1000) / 1000)] :
                ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '3']),
            '-vn', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', '-f', 's16le', 'pipe:1'],
        { windowsHide: true, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'ignore'] });
        const cancel = () => {
            input?.destroy();
            decoder.stdout.unpipe(job.encoder.stdin);
            decoder.stdout.destroy();
            decoder.kill();
        };
        signal.addEventListener('abort', cancel, { once: true });
        const check = input ? setInterval(() => {
            try { this.music.check(job.definition.music); } catch { cancel(); }
        }, 2000) : null;
        if (input) {
            let bytes = 0;
            pipeline(input, new Transform({
                transform(chunk, _encoding, done) {
                    bytes += chunk.length;
                    done(bytes > Math.min(track.bytes + 65536, 64 * 1024 * 1024) ? new Error('Audio exceeds its size limit') : null, chunk);
                },
            }), decoder.stdin, error => { if (error) decoder.kill(); });
        }
        decoder.stdout.pipe(job.encoder.stdin, { end: false });
        try {
            return await new Promise(resolve => {
                decoder.once('error', () => resolve(false));
                decoder.once('close', code => resolve(code === 0));
            });
        } finally {
            decoder.stdout.unpipe(job.encoder.stdin);
            input?.destroy();
            signal.removeEventListener('abort', cancel);
            clearInterval(check);
        }
    }

    async updateArt(job) {
        const track = job.track;
        if (job.artFor === track || job.stopped) return;
        const signal = AbortSignal.any([job.abort.signal, AbortSignal.timeout(6000)]);
        let art;
        try {
            const input = track && await this.music.artwork(job.definition.music, track, signal);
            if (input?.byteLength) {
                art = await new Promise(resolve => {
                    const proc = this.launch(this.binary(), ['-hide_banner', '-loglevel', 'error', '-nostdin',
                        '-protocol_whitelist', 'pipe', '-max_pixels', '16000000', '-i', 'pipe:0', '-vf',
                        `scale=${ART_SIZE}:${ART_SIZE}:force_original_aspect_ratio=decrease,pad=${ART_SIZE}:${ART_SIZE}:(ow-iw)/2:(oh-ih)/2`,
                        '-filter_threads', '1', '-frames:v', '1', '-c:v', 'ppm', '-f', 'image2pipe', 'pipe:1'],
                    { windowsHide: true, signal, stdio: ['pipe', 'pipe', 'ignore'] });
                    const chunks = [];
                    let size = 0;
                    proc.stdin.on('error', () => {});
                    proc.stdout.on('data', chunk => {
                        size += chunk.length;
                        if (size > DEFAULT_ART.length + 256) proc.kill();
                        else chunks.push(chunk);
                    });
                    proc.once('error', () => resolve(null));
                    proc.once('close', code => resolve(code === 0 && size ? Buffer.concat(chunks) : null));
                    proc.stdin.end(Buffer.from(input));
                });
            }
        } catch { /* Missing or revoked artwork uses a neutral image. */ }
        if (job.stopped) return;
        await fs.writeFile(path.join(job.dir, 'album.tmp'), art || DEFAULT_ART);
        await fs.rename(path.join(job.dir, 'album.tmp'), path.join(job.dir, 'album.ppm'));
        job.artFor = track;
    }

    async run(job) {
        job.dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-board-'));
        if (job.stopped) return;
        await fs.copyFile(this.font, path.join(job.dir, 'font.ttf'));
        await this.updateBoard(job);
        if (job.stopped) return;
        const scrolling = job.definition.type === 'guide';
        const music = job.definition.music;
        const visualizer = job.definition.type === 'music' && job.definition.visual === 'waveform';
        const black = job.definition.type === 'music' && job.definition.visual === 'black';
        const artwork = job.definition.type === 'music' && job.definition.visual === 'artwork';
        if (artwork) await fs.writeFile(path.join(job.dir, 'album.ppm'), DEFAULT_ART);
        if (job.stopped) return;
        const base = 'fontfile=font.ttf:reload=30:expansion=none:fontcolor=white';
        const filters = [
            `drawtext=${base}:textfile=body.txt:fontsize=23:line_spacing=15:x=48:y=${scrolling ? '650-mod(t*26\\,text_h+580)' : '145'}`,
            'drawbox=x=0:y=0:w=iw:h=108:color=0x172b3b:t=fill',
            'drawbox=x=0:y=648:w=iw:h=72:color=0x172b3b:t=fill',
            `drawtext=${base}:textfile=title.txt:fontsize=44:x=48:y=30`,
            `drawtext=${base}:textfile=footer.txt:fontsize=22:x=48:y=671`,
        ];
        const encoder = job.encoder = this.launch(this.binary(), [
            '-hide_banner', '-loglevel', 'error', '-nostdin', '-re', '-f', 'lavfi', '-i', `color=${black ? 'black' : '0x101c27'}:s=1280x720:r=30`,
            ...(music ? ['-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0'] :
                ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo']),
            ...(artwork ? ['-f', 'image2', '-pattern_type', 'none', '-loop', '1', '-framerate', '1', '-i', 'album.ppm'] : []),
            ...(visualizer ? ['-filter_complex',
                `[1:a]asplit[listen][wave];[wave]showwaves=s=1184x380:r=30:mode=line:colors=0x7ed7de[scope];[0:v][scope]overlay=48:170,${filters.join(',')}[picture]`,
                '-map', '[picture]', '-map', '[listen]'] : artwork ? ['-filter_complex',
                `[0:v][2:v]overlay=(W-w)/2:168,${filters.join(',')}[picture]`, '-map', '[picture]', '-map', '1:a'] : ['-map', '0:v', '-map', '1:a',
                ...(black ? [] : ['-vf', filters.join(',')]), ...(music && !black ? ['-af', 'volume=0.35'] : [])]),
            '-filter_threads', '1', '-filter_complex_threads', '1', '-threads', '2', '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency',
            '-pix_fmt', 'yuv420p', '-g', '60', '-c:a', 'aac', '-b:a', '128k',
            '-mpegts_flags', '+resend_headers', '-muxdelay', '0', '-f', 'mpegts', 'pipe:1',
        ], { cwd: job.dir, windowsHide: true, stdio: [music ? 'pipe' : 'ignore', 'pipe', 'ignore'] });
        encoder.stdin?.on('error', () => this.stop(job));
        const audio = music ? this.audio(job).catch(() => this.stop(job)) : null;
        let timer;
        const refresh = async () => {
            try {
                await this.updateBoard(job);
                if (artwork) await this.updateArt(job);
            } catch { /* Keep the last complete screen on a transient refresh failure. */ }
            if (!job.stopped) timer = setTimeout(refresh, job.definition.type === 'music' ? 1000 : 15000);
        };
        timer = setTimeout(refresh, job.definition.type === 'music' ? 1000 : 15000);
        encoder.stdout.on('data', chunk => {
            for (const viewer of job.viewers) {
                if (viewer.writableLength + chunk.length > 512 * 1024) viewer.destroy();
                else viewer.write(chunk);
            }
        });
        try {
            await new Promise(resolve => {
                encoder.once('error', resolve);
                encoder.once('close', resolve);
            });
        } finally {
            this.stop(job);
            clearTimeout(timer);
            await audio;
        }
    }

    stop(job) {
        if (job.stopped) return;
        job.stopped = true;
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

module.exports = { GeneratedChannels, configureGenerated, guideBoard, weatherBoard };
