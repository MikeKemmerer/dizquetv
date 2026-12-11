const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const express = require('express');
const { router } = require('../src/video');
const ChannelDB = require('../src/dao/channel-db');
const ChannelService = require('../src/services/channel-service');
const PlexTranscoder = require('../src/plexTranscoder');
const { HardBreakSchedule } = require('../src/services/hard-break-schedule');
const { defaultFFMPEG } = require('../src/database-migration');
const { browserTv } = require('../src/services/browser-tv');

async function main() {
    const binary = process.env.FFMPEG_PATH || (await promisify(execFile)('which', ['ffmpeg'])).stdout.trim();
    const run = (...args) => promisify(execFile)(binary, ['-nostdin', '-hide_banner', '-v', 'error', ...args],
        { timeout: 27000, killSignal: 'SIGKILL', encoding: 'buffer' }).then(result => result.stdout);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-break-playback-'));
    const original = {
        getStream: PlexTranscoder.prototype.getStream, startUpdatingPlex: PlexTranscoder.prototype.startUpdatingPlex,
        stopUpdatingPlex: PlexTranscoder.prototype.stopUpdatingPlex, port: process.env.PORT, database: process.env.DATABASE,
    };
    let server, browser;
    try {
        const generated = path.join(dir, 'generated-filler');
        const channelsDir = path.join(dir, 'channels');
        await fs.mkdir(generated);
        await fs.mkdir(channelsDir);
        process.env.DATABASE = dir;
        const media = path.join(dir, 'content.mp4');
        const capture = path.join(dir, 'tuned.ts');
        const clip = { title: 'Green station ID', duration: 1500,
            generatedClipId: '4b8ab331-16ba-4ec1-ad7c-287763035655' };
        const encode = ['-c:v', 'libx264', '-g', '240', '-pix_fmt', 'yuv420p', '-threads', '1', '-c:a', 'aac'];
        await Promise.all([
            run('-f', 'lavfi', '-i', "color=blue:s=320x180:r=30:d=12,drawbox=c=red:t=fill:enable='gte(t,3)'",
                '-f', 'lavfi', '-i', 'sine=550:d=12', ...encode, media),
            run('-f', 'lavfi', '-i', 'color=lime:s=1280x720:r=30:d=1.5',
                '-f', 'lavfi', '-i', 'sine=660:d=1.5', ...encode, path.join(generated, `${clip.generatedClipId}.mp4`)),
        ]);
        const offsets = [];
        PlexTranscoder.prototype.getStream = async function () {
            offsets.push(this.currTimeS);
            return { directPlay: true, streamUrl: media, streamStats: {
                videoWidth: 320, videoHeight: 180, videoFramerate: 30, videoCodec: 'h264', audioCodec: 'aac', audioIndex: 'a',
            } };
        };
        PlexTranscoder.prototype.startUpdatingPlex = PlexTranscoder.prototype.stopUpdatingPlex = () => {};
        const channels = new ChannelService(new ChannelDB(channelsDir));
        const lastPlayed = new Map();
        const plays = { getProgramLastPlayTime: (_, key) => lastPlayed.get(key) || 0,
            update: (_, key, at) => lastPlayed.set(key, at) };
        const breaks = new HardBreakSchedule(channels, plays);
        const settings = { ...defaultFFMPEG(), ffmpegPath: binary, threads: 1, targetResolution: '320x180',
            maxFPS: 30, videoEncoder: 'mpeg2video', audioEncoder: 'ac3', normalizeVideoCodec: true,
            normalizeAudioCodec: true, normalizeResolution: true, normalizeAudio: false };
        const collection = row => ({ find: () => [row] });
        const db = { 'ffmpeg-settings': collection(settings), 'plex-settings': collection({}),
            'client-id': collection({ clientId: 'synthetic-break' }),
            'plex-servers': collection({ name: 'Synthetic', uri: 'http://127.0.0.1' }) };
        const app = express();
        browser = browserTv({ getChannel: number => channels.getChannel(number),
            binary: () => binary, port: () => server.address().port });
        app.use('/api/browser-tv', browser.router);
        const fillers = { getFillersFromChannel: async () => [{ id: 'list', weight: 1, cooldown: 0, content: [clip] }] };
        const black = path.resolve(__dirname, '../resources/black.png');
        await channels.saveChannel(7, { number: 7, name: 'Synthetic cut and resume', startTime: new Date().toISOString(),
            programs: [{ title: 'Blue then red', duration: 12000, serverKey: 'Synthetic', key: '/library/metadata/1',
                plexFile: '/library/parts/1/file.mp4' }], offlineMode: 'pic', offlinePicture: black,
            fallback: [], fillerRepeatCooldown: 30000 });
        const configure = async () => breaks.configure(7, await channels.recovery.snapshot(7),
            { wallClock: [], elapsedContent: { interval: 3000, duration: 2200 } },
            { at: Date.now(), running: true, index: 0, offset: 0, ffmpegEnabled: true });
        await configure();
        let started = false;
        app.get('/stream', (req, res, next) => {
            if (started) return next();
            started = true;
            configure().then(() => next(), next);
        });
        app.use(router(channels, fillers, db, {}, {
            peekChannel() {}, registerChannelActive() {}, registerChannelStopped() {},
        }, plays, breaks));
        server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        process.env.PORT = String(server.address().port);
        const browserMode = process.env.BROWSER_TV_INTEGRATION === '1';
        const endpoint = browserMode ? '/api/browser-tv/7' : '/video?channel=7';
        await run('-i', `http://localhost:${process.env.PORT}${endpoint}`,
            '-t', '6.5', '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', '-f', 'mpegts', capture);
        await run('-xerror', '-i', capture, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-');
        const pixels = await run('-i', capture, '-map', '0:v:0', '-vf', 'crop=2:2,format=rgb24', '-f', 'rawvideo', '-');
        const counts = { blue: 0, green: 0, red: 0 };
        const order = [];
        for (let i = 0; i < pixels.length; i += 12) {
            const [r, g, b] = pixels.subarray(i, i + 3);
            const color = r > 200 && g < 40 && b < 40 ? 'red' : g > 200 && r < 40 && b < 40 ? 'green'
                : b > 200 && r < 40 && g < 40 ? 'blue' : null;
            if (!color) continue;
            counts[color]++;
            if (order.at(-1) !== color) order.push(color);
        }
        assert.deepEqual(order, ['blue', 'green', 'red']);
        assert(counts.blue >= 50 && counts.green >= 30 && counts.red >= 15, JSON.stringify(counts));
        const resume = offsets.find(offset => offset >= 3);
        assert(offsets[0] < 1 && resume === 3, JSON.stringify(offsets));
        for (let i = 0; i < 80 && channels.listenerCount('channel-update'); i++) {
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        assert.equal(channels.listenerCount('channel-update'), 0);
        console.log(`${endpoint} decoded the cut, generated filler, and resumed program.`);
    } finally {
        browser?.stop();
        if (server) {
            const closed = once(server, 'close');
            server.close();
            server.closeAllConnections();
            await closed;
        }
        for (const key of ['getStream', 'startUpdatingPlex', 'stopUpdatingPlex']) PlexTranscoder.prototype[key] = original[key];
        for (const [key, value] of [['PORT', original.port], ['DATABASE', original.database]]) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        await fs.rm(dir, { recursive: true, force: true });
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
