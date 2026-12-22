const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { router } = require('../src/video');
const { browserTv } = require('../src/services/browser-tv');
const { musicFields } = require('../src/services/generated-music-display');
const { GeneratedChannels, configureGenerated, weatherBoard, weatherstarSource } = require('../src/services/generated-channel');
const { generatedMusic } = require('../src/services/generated-music');
const { plexMusic } = require('../src/services/filler-generator-api');
const { generatedMusicCache } = require('../src/services/generated-music-cache');
const { guideCells, guideBoard, guideDisplay, guideWindow } = require('../src/services/generated-guide');
const TVGuideService = require('../src/services/tv-guide-service');

async function run() {
    assert.deepEqual(musicFields({ title: "L'été: 100%", artist: 'The Quartet', album: 'Night Sessions',
        year: 1985, duration: 183000 }, 65001, true),
    { song: "L'été: 100%", artist: 'The Quartet', album: 'Night Sessions \u00b7 1985', time: '1:05 / 3:03' });
    assert.equal(musicFields({ title: 'W'.repeat(100), duration: 2000 }, 2500, true).time, '0:02 / 0:02');
    assert.match(musicFields({ title: 'W'.repeat(100) }, 0, true).song, /^[W]+\n[W]+\u2026$/);
    assert.equal(musicFields(null, 0, true).album, '');
    await slowSoundtrackDownload();
    await soundtrackLookahead();
    const now = new Date(2026, 0, 1, 18, 15).getTime();
    const window = guideWindow(now, 0);
    const minute = 60000;
    assert.equal(window.start, now - 15 * minute);
    assert.equal(window.end, now + 75 * minute);
    const guide = new TVGuideService();
    assert.deepEqual(guide.getBroadcastGuide(window), { rows: [], updatedAt: null });
    const listings = [
        ['Expired', -45, -35], ['Moon Test', -25, 0], ['Lab Notes', 5, 35],
        ['Field Report', 35, 90], ['Outside window', 90, 120],
    ].map(([title, start, stop]) => ({
        title, start: new Date(now + start * minute).toISOString(), stop: new Date(now + stop * minute).toISOString(),
    }));
    guide.cached = Object.fromEntries(Array.from({ length: 42 }, (_, i) => [
        i + 1, { channel: { name: i === 0 ? 'Lunar' : 'Studio' }, programs: listings },
    ]));
    guide.lastUpdate = now - minute;
    const snapshot = guide.getBroadcastGuide(window);
    assert.deepEqual(snapshot.rows.map(row => row.number), ['1', '2', '3', '4', '5', '6', '7', '8']);
    assert.deepEqual(guide.getBroadcastGuide({ ...window, step: 40 }).rows.map(row => row.number),
        ['41', '42', '1', '2', '3', '4', '5', '6']);
    assert.deepEqual(guideCells(snapshot.rows[0].programs, window.start, window.end).map(cell =>
        [cell.title, (cell.to - cell.from) / minute, !!cell.earlier, !!cell.later]), [
        ['Moon Test', 15, true, false], ['No listing', 5, false, false],
        ['Lab Notes', 30, false, false], ['Field Report', 40, false, true],
    ]);
    const boardGrid = guideBoard(snapshot, 'Guide', now - minute, window);
    assert.match(boardGrid.filters.join(','), /drawbox=x=224:y=144:w=166:h=62:color=0x31557e/);
    assert(boardGrid.labels.some(({ contents }) => contents === 'Lab Notes'));
    assert(guideBoard({}, 'Guide', now, window).labels.some(({ contents }) => contents === 'No guide listings available'));
    assert(guideBoard({ ...snapshot, updatedAt: now - 31 * minute }, 'Guide', now, window)
        .labels.some(({ contents }) => contents.startsWith('Stale guide:')));
    const pacific = guideDisplay('America/Los_Angeles');
    const utc = guideDisplay('UTC');
    const midnight = Date.parse('2026-01-02T07:45:00Z');
    const pacificWindow = guideWindow(midnight, 0, pacific);
    assert.deepEqual(pacificWindow, guideWindow(midnight, 0, utc));
    const midnightSnapshot = { updatedAt: midnight - minute, rows: [{
        number: '1', name: 'Lunar', programs: [{ title: 'Midnight Film',
            start: midnight, stop: midnight + 30 * minute }],
    }] };
    const pacificMidnight = guideBoard(midnightSnapshot, 'Guide', midnight, pacificWindow, pacific);
    assert.deepEqual(pacificMidnight.filters, guideBoard(midnightSnapshot, 'Guide', midnight, pacificWindow, utc).filters);
    assert.deepEqual(pacificMidnight.labels.slice(1, 6).map(label => label.contents),
        ['Thu, Jan 1', '11:45 PM', '11:30 PM PST', '12:00 AM PST', '12:30 AM PST']);
    assert.equal(pacificMidnight.labels.at(-1).contents, 'Guide updated: Thu, Jan 1, 11:44 PM PST');
    for (const [instant, ticks] of [
        ['2026-03-08T09:45:00Z', ['1:30 AM PST', '3:00 AM PDT', '3:30 AM PDT']],
        ['2026-11-01T08:45:00Z', ['1:30 AM PDT', '1:00 AM PST', '1:30 AM PST']],
    ]) {
        const ts = Date.parse(instant);
        assert.deepEqual(guideBoard({}, 'Guide', ts, guideWindow(ts, 0, pacific), pacific)
            .labels.slice(3, 6).map(label => label.contents), ticks);
    }
    const nepal = guideDisplay('Asia/Kathmandu');
    assert.equal(guideWindow(midnight + 5 * minute, 0, nepal).start, midnight);
    const locations = [{ name: 'North', latitude: 40, longitude: -75 }, { name: 'South', latitude: 35, longitude: -80 }];
    const forecast = async latitude => ({ state: 'stale', updatedAt: now,
        periods: [{ name: 'Tonight', temperature: latitude, unit: 'F', summary: 'Cloudy' }] });
    const board = await weatherBoard(forecast, locations, now + 15000);
    assert.deepEqual([board.title, board.footer.includes('Stale forecast'), board.body.includes('35F')], ['South', true, true]);
    await assert.rejects(configureGenerated({ type: 'sports' }), /supported generated channel/);
    await assert.rejects(configureGenerated({ type: 'weather', locations: [{ ...locations[0], latitude: '40' }] }),
        /valid coordinates/);
    assert.deepEqual(await configureGenerated({ type: 'weather', locations }), { type: 'weather', locations });
    const env = { DIZQUETV_WS4KP_ORIGIN: 'http://bridge:9798', DIZQUETV_WS4KP_ORIGIN_5: 'https://other.example' };
    assert.equal(weatherstarSource(5, '02108', env), 'https://other.example/zip/02108/stream/stream.m3u8');
    assert.equal(weatherstarSource(6, '63101', env), 'http://bridge:9798/zip/63101/stream/stream.m3u8');
    for (const origin of ['file:///tmp/', 'http://user:pass@bridge', 'http://bridge/other', 'http://bridge?private=yes']) {
        assert.equal(weatherstarSource(5, '02108', { ...env, DIZQUETV_WS4KP_ORIGIN_5: origin }), null);
    }
    for (const zip of [2108, '02108/abc', '']) {
        assert.equal(weatherstarSource(5, zip, env), null);
        await assert.rejects(configureGenerated({ type: 'weatherstar', zip }, null, () => true), /five-digit/);
    }
    await assert.rejects(configureGenerated({ type: 'weatherstar', zip: '02108', url: env.DIZQUETV_WS4KP_ORIGIN }),
        /capture origin/);
    const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-music-cache-test-'));
    try {
        await homePlaylists(path.join(cacheRoot, 'plex'));
        await cachePlayback(path.join(cacheRoot, 'tracks'));
    } finally { await fs.rm(cacheRoot, { recursive: true, force: true }); }

    const music = { id: 'shared', playlist: '7' };
    const definition = { type: 'music', visual: 'black', music };
    const provider = { bind: async (id, playlist) => {
        assert.deepEqual({ id, playlist }, music);
        return { ...music, access: 'synthetic-grant' };
    } };
    await assert.rejects(configureGenerated({ ...definition, playbackOrder: 'invalid' }), /playlist order or shuffle/);
    for (const playbackOrder of [undefined, 'linear', 'shuffle']) {
        assert.deepEqual(await configureGenerated({ ...definition, playbackOrder }, provider), {
            ...definition, playbackOrder: playbackOrder || 'linear', music: { ...music, access: 'synthetic-grant' },
        });
    }

    for (const settings of [{ type: 'guide' }, { type: 'weather', locations }, { type: 'weatherstar', zip: '02108' }]) {
        const configure = options => configureGenerated({ ...settings, ...options }, provider, () => true);
        assert.deepEqual(await configure({ music }), { ...settings, music: { ...music, access: 'synthetic-grant' } });
        assert.deepEqual(await configure({ music, playbackOrder: 'shuffle' }),
            { ...settings, music: { ...music, access: 'synthetic-grant' }, playbackOrder: 'shuffle' });
        assert.deepEqual(await configure({ playbackOrder: 'shuffle' }), settings);
        await assert.rejects(configure({ music, playbackOrder: 'invalid' }), /playlist order or shuffle/);
    }

    const playlist = Object.freeze(['A', 'B', 'C']);
    for (const [type, playbackOrder, expected] of [
        ['music', undefined, 'ABCABC'], ['music', 'linear', 'ABCABC'],
        ['music', 'shuffle', 'BCACAB'], ['guide', undefined, 'ABCABC'], ['guide', 'shuffle', 'BCACAB'],
        ['weather', 'shuffle', 'BCACAB'], ['weatherstar', 'shuffle', 'BCACAB'],
    ]) {
        let cycles = 0;
        const job = { definition: { type, playbackOrder, music }, abort: new AbortController() };
        const playback = new GeneratedChannels({
            music: { tracks: async bound => {
                assert.equal(bound, music);
                cycles++;
                return playlist;
            } },
            shuffle: tracks => {
                tracks.push(...tracks.splice(0, cycles));
                return tracks;
            },
        });
        const played = [];
        playback.decode = async (_job, track) => {
            played.push(track);
            if (played.length === 6) job.stopped = true;
            return true;
        };
        await playback.audio(job);
        assert.equal(played.join(''), expected);
    }

    for (const [type, playable, expected] of [
        ['guide', ['A', 'C'], ['A', 'B', 'C', 'A', 'B', 'C']],
        ['weather', ['B', 'C'], ['A', 'B', 'C', 'A', 'B', 'C']],
        ['weather', [], ['A', 'B', 'C', undefined, 'A', 'B', 'C', undefined]],
    ]) {
        const job = { definition: { type, music }, abort: new AbortController() };
        const playback = new GeneratedChannels({ music: { tracks: async () => playlist } });
        const played = [];
        playback.decode = async (_job, track) => {
            played.push(track);
            if (played.length === expected.length) job.stopped = true;
            return playable.includes(track);
        };
        await playback.audio(job);
        assert.deepEqual(played, expected, 'A failed track must not send the soundtrack back to track one');
    }

    if (process.env.GENERATED_CHANNEL_INTEGRATION !== '1') {
        console.log('Generated channel validation, guide content and weather rotation checks passed.');
        return;
    }
    const binary = process.env.FFMPEG_PATH || 'ffmpeg';
    const audio = tone();
    const laterAudio = tone(750);
    const bridgeFiles = await createBridgeFiles(binary);
    const streamCacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-stream-cache-test-'));
    const streamCache = generatedMusicCache(streamCacheDir);
    let releaseSlowTrack;
    const slowTrack = new Promise(resolve => { releaseSlowTrack = resolve; });
    let soundtrackDownloads = 0;
    let encoders = 0, tracks = 0, remuxes = 0;
    const generated = new GeneratedChannels({
        binary: () => binary, font: path.join(__dirname, '../resources/font.ttf'), now: () => now,
        guideTimeZone: 'America/Los_Angeles',
        guide: request => guide.getBroadcastGuide(request),
        weatherstar: (number, zip) => [5, 7, 8, 9].includes(Number(number)) ?
            `http://127.0.0.1:${server.address().port}/zip/${zip}/${Number(number) === 7 ? 'offline' : 'stream'}/stream.m3u8` : null,
        forecast, music: {
            tracks: async bound => {
                if (bound.unavailable) throw new Error('Synthetic grant unavailable');
                const playable = { bytes: audio.length, duration: 2000, title: 'Synthetic tone', artist: 'Fixture' };
                if (bound.covers) return [
                    { ...playable, title: 'I', album: 'Night Sessions', year: 1985 },
                    { ...playable, title: 'Westbound at Midnight', album: 'After Hours', year: 1987, later: true },
                ];
                return bound.skipBroken ? [playable, { ...playable, broken: true }, { ...playable, later: true }] : [playable];
            },
            open: async (bound, track, signal) => {
                if (bound.delayed) await slowTrack;
                tracks++;
                return streamCache.open([Boolean(bound.skipBroken), Boolean(track.broken), Boolean(track.later)], track.bytes, async () => {
                    if (bound.skipBroken && !track.broken) soundtrackDownloads++;
                    return Readable.from([track.broken ? Buffer.from('not audio') : track.later ? laterAudio : audio]);
                }, signal);
            },
            check() {},
            artwork: async (_bound, track) => Buffer.concat([Buffer.from('P6\n8 8\n255\n'),
                Buffer.alloc(8 * 8 * 3, Buffer.from(track.later ? [20, 200, 30] : [220, 30, 20]))]),
        },
        launch(command, args, options) {
            if (args.includes('libx264')) encoders++;
            if (args.includes('hls')) remuxes++;
            return spawn(command, args, options);
        },
    });
    const configs = [null, { type: 'guide', music: { skipBroken: true } }, { type: 'weather', locations, music: { skipBroken: true } },
        { type: 'music', visual: 'waveform', music: {} }, { type: 'music', visual: 'artwork', music: { covers: true } },
        ...Array.from({ length: 3 }, () => ({ type: 'weatherstar', zip: '02108' })),
        { type: 'weatherstar', zip: '02108', music: {} }, { type: 'weatherstar', zip: '63101', music: { unavailable: true } },
        { type: 'music', visual: 'black', music: { delayed: true } }];
    const app = express();
    app.get('/zip/:zip/stream/:file', (req, res) => {
        if (!['02108', '63101'].includes(req.params.zip)) return res.sendStatus(404);
        const file = bridgeFiles.get(req.params.file);
        if (!file) return res.sendStatus(404);
        if (req.params.file.endsWith('.m3u8')) res.type('application/vnd.apple.mpegurl');
        return res.send(file);
    });
    const channels = { getChannel: async number => Number(number) === 11 ? { number, name: 'Ordinary channel' } : configs[number] ?
        { number, _revision: 'fixture', name: `Channel ${number}`, _generatedChannel: configs[number] } : null };
    const settings = { enableFFMPEGTranscoding: true, normalizeAudioCodec: true, audioEncoder: 'ac3' };
    app.use(router(channels, {}, { 'ffmpeg-settings': { find: () => [settings] } },
        {}, {}, {}, null, generated));
    const server = http.createServer(app);
    const browser = browserTv({ getChannel: channels.getChannel, binary: () => binary, port: () => server.address().port });
    app.use('/api/browser-tv', browser.router);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    const checkAudio = async (number, codec) => {
        const response = await fetch(`${url}/video?channel=${number}?transcode=internet540`, { signal: AbortSignal.timeout(15000) });
        assert.equal(response.status, 200);
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
            chunks.push(chunk);
            size += chunk.length;
            if (size >= 96000) break;
        }
        const decoded = spawnSync(binary, ['-hide_banner', '-f', 'mpegts', '-i', 'pipe:0', '-map', '0:a:0',
            '-frames:a', '1', '-f', 'null', '-'], { input: Buffer.concat(chunks), encoding: 'utf8', timeout: 10000 });
        assert.equal(decoded.status, 0, decoded.stderr);
        assert.match(decoded.stderr, new RegExp(`Audio: ${codec}[^\\n]*48000 Hz, stereo`));
        for (let i = 0; generated.active.size && i < 50; i++) await new Promise(resolve => setTimeout(resolve, 20));
    };
    const watch = (number, route = '/video', frameFilter) => new Promise((resolve, reject) => {
        const input = route === '/api/browser-tv' ? `${url}${route}/${number}` : `${url}${route}?channel=${number}`;
        const decoder = spawn(binary, ['-hide_banner', '-loglevel', 'error', '-i', input,
            '-map', '0:v', '-map', '0:a', '-t', frameFilter ? '10' : '3',
            ...(frameFilter ? ['-vf', frameFilter, '-threads:v', '1', '-f', 'framemd5'] : ['-f', 'null']), '-'],
        { stdio: ['ignore', frameFilter ? 'pipe' : 'ignore', 'pipe'], signal: AbortSignal.timeout(25000) });
        let error = '';
        let output = '';
        decoder.stdout?.on('data', chunk => { output += chunk; });
        decoder.stderr.on('data', chunk => { error = (error + chunk).slice(-2000); });
        decoder.once('error', reject);
        decoder.once('close', code => code === 0 ? resolve(output) : reject(new Error(`Decoder exited ${code}: ${error}`)));
    });
    const listen = (number, route, duration = '3') => new Promise((resolve, reject) => {
        const input = route === '/api/browser-tv' ? `${url}${route}/${number}` : `${url}${route}?channel=${number}`;
        const decoder = spawn(binary, ['-hide_banner', '-loglevel', 'error', '-i', input,
            '-map', '0:a', '-t', duration, '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '1',
            '-f', 's16le', 'pipe:1'], { signal: AbortSignal.timeout(25000) });
        const chunks = [];
        let error = '';
        decoder.stdout.on('data', chunk => chunks.push(chunk));
        decoder.stderr.on('data', chunk => { error = (error + chunk).slice(-2000); });
        decoder.once('error', reject);
        decoder.once('close', code => code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(error)));
    });
    try {
        assert.equal((await fetch(`${url}/radio?channel=1`)).status, 503);
        assert.equal((await fetch(`${url}/m3u8?channel=1`)).status, 409);
        for (const playlist of ['/media-player/5.m3u', '/media-player/5.m3u?fast=1', '/media-player/fast/5.m3u']) {
            const response = await fetch(url + playlist);
            assert.equal(response.status, 200);
            assert.equal((await response.text()).trim(), `#EXTM3U\n${url}/video?channel=5`);
        }
        const fastPlaylist = await fetch(`${url}/media-player/fast/11.m3u`);
        assert.equal((await fastPlaylist.text()).trim(), `#EXTM3U\n${url}/m3u8?channel=11`);
        const [frames, guideAudio, weatherAudio] = await Promise.all([
            watch(1, '/video', 'crop=128:42:56:152,fps=2'), listen(1, '/stream', '6'), listen(2, '/video', '6'),
                watch(8), watch(9),
        ]);
            assert.equal(remuxes, 2, 'Two WeatherStar channels must be available alongside both local generated encoders');
        for (const pcm of [guideAudio, weatherAudio]) {
            assert(toneLevel(pcm) > 40, 'The first soundtrack track failed to play');
            assert(toneLevel(pcm.subarray(2.5 * 96000), 750) > 40, 'The soundtrack did not advance past the corrupt track');
        }
        const hashes = frames.split('\n').filter(line => /^0,/.test(line)).map(line => line.split(',').at(-1).trim());
        assert(hashes.length >= 18, 'The rotated guide did not decode through the refresh');
        assert.notEqual(hashes[0], hashes.at(-1), 'The top station did not change on the ongoing stream');
        assert.equal(encoders, 2, 'The same channel launched an encoder for each client');
        for (let i = 0; generated.active.size && i < 50; i++) await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(generated.active.size, 0, 'Encoders were left running after their last client disconnected');
        const decoded = tracks;
        await Promise.all([watch(3, '/api/browser-tv'), watchMusicArtwork(binary, `${url}/video?channel=4`)]);
        assert(tracks >= decoded + 4, 'Playback never continued into the next audio track');
        for (let i = 0; generated.active.size && i < 50; i++) await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(generated.active.size, 0);
        const downloaded = soundtrackDownloads;
        const browserSoundtracks = await Promise.all([listen(1, '/api/browser-tv', '6'), listen(2, '/api/browser-tv', '6')]);
        for (const pcm of browserSoundtracks) {
            assert(Array.from({ length: Math.floor(pcm.length / 96000) }, (_, index) =>
                toneLevel(pcm.subarray(index * 96000), 750)).some(level => level > 40),
            'Browser TV did not play the track after the corrupt one');
        }
        assert.equal(soundtrackDownloads, downloaded, 'Retuning downloaded already-cached soundtrack audio');
        for (let i = 0; generated.active.size && i < 50; i++) await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal((await fetch(`${url}/video?channel=6`)).status, 503);
        assert.equal((await fetch(`${url}/video?channel=7`)).status, 502);
        const before = remuxes;
        const [weatherFrames] = await Promise.all([watch(5, '/video', 'fps=2'), watch(5, '/api/browser-tv')]);
        const weatherHashes = weatherFrames.split('\n').filter(line => /^0,/.test(line)).map(line => line.split(',').at(-1).trim());
        assert(weatherHashes.length >= 18 && new Set(weatherHashes).size > 1, 'External WeatherStar video did not keep moving');
        assert.equal(remuxes - before, 1, 'External and Browser TV viewers did not share the WeatherStar bridge');
        for (let i = 0; generated.active.size && i < 50; i++) await new Promise(resolve => setTimeout(resolve, 20));
        const soundtrackBefore = remuxes;
        const streams = await Promise.all([listen(8, '/video'), listen(8, '/api/browser-tv')]);
        assert.equal(remuxes - soundtrackBefore, 1, 'WeatherStar soundtrack launched per viewer');
        for (const pcm of streams) {
            assert(pcm.length >= 2 * 48000 * 2, 'The soundtrack did not sustain playback');
            assert(toneLevel(pcm, 400) > 40, 'Plex tone was not audible');
            assert(toneLevel(pcm, 440) < 15, 'The upstream capture audio leaked into the soundtrack');
        }
        const silence = await listen(9, '/video');
        assert(silence.length >= 2 * 48000 * 2 && silence.every(byte => byte === 0),
            'Unavailable Plex music did not fall back to decodable silence');
        const probe = new AbortController();
        try {
            const response = await fetch(`${url}/video?channel=10`, {
                signal: AbortSignal.any([probe.signal, AbortSignal.timeout(6000)]),
            });
            assert.equal(response.status, 200, 'A pending Plex track must not stall video startup');
            releaseSlowTrack();
            const pcm = await listen(10, '/api/browser-tv', '6');
            assert(Array.from({ length: Math.floor(pcm.length / 96000) }, (_, index) =>
                toneLevel(pcm.subarray(index * 96000))).some(level => level > 40),
            'Music must become audible after the pending track opens');
        } finally {
            releaseSlowTrack();
            probe.abort();
        }
        for (const number of [1, 4, 5, 8]) await checkAudio(number, 'ac3');
        settings.normalizeAudioCodec = false;
        await checkAudio(1, 'aac');
    } finally {
        const deadline = setTimeout(() => {
            console.error('Generated channel shutdown did not drain');
            process.exit(1);
        }, 5000);
        try {
            browser.stop();
            await generated.shutdown();
            await new Promise(resolve => {
                server.close(resolve);
                server.closeAllConnections();
            });
            await fs.rm(streamCacheDir, { recursive: true, force: true });
        } finally { clearTimeout(deadline); }
    }
    console.log('Generated music, guide, weather and WeatherStar decoded; shared playback drained.');
}

async function watchMusicArtwork(binary, url) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-display-test-'));
    try {
        await new Promise((resolve, reject) => {
            const decoder = spawn(binary, ['-hide_banner', '-loglevel', 'error', '-i', url,
                '-map', '0:v', '-t', '5', '-vf', 'fps=10,scale=256:144', '-pix_fmt', 'rgb24',
                '-threads:v', '1', '-f', 'rawvideo', 'frames.rgb',
                '-map', '0:a', '-t', '5', '-ar', '48000', '-ac', '1', '-f', 's16le', 'samples.pcm'],
            { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'], signal: AbortSignal.timeout(25000) });
            let error = '';
            decoder.stderr.on('data', chunk => { error = (error + chunk).slice(-2000); });
            decoder.once('error', reject);
            decoder.once('close', code => code === 0 ? resolve() : reject(new Error(error)));
        });
        const [frames, pcm] = await Promise.all(['frames.rgb', 'samples.pcm'].map(file => fs.readFile(path.join(dir, file))));
        assert(frames.length >= 50 * 256 * 144 * 3 && pcm.length >= 5 * 96000, 'Capture ended before the complete sample');
        const samples = [];
        for (let frame = 0; frame < 50; frame++) {
            const pixel = (x, y) => frames.subarray((frame * 256 * 144 + y * 256 + x) * 3).subarray(0, 3);
            const [red, green] = pixel(60, 75);
            const cover = red - green > 100 ? 400 : green - red > 100 ? 750 : 0;
            let titleInk = 0, titleLeft = 256;
            for (let y = 41; y < 64; y++) {
                for (let x = 106; x < 230; x++) {
                    if (pixel(x, y).every(value => value > 150)) {
                        titleInk++;
                        titleLeft = Math.min(titleLeft, x);
                    }
                }
            }
            const left = Array.from({ length: 60 }, (_, x) => x).find(x => {
                const [r, g] = pixel(x, 75);
                return cover === 400 && r - g > 100;
            });
            const tone = [400, 750].find(hz => toneLevel(pcm.subarray(frame * 9600, (frame + 1) * 9600), hz, 4800) > 100);
            samples.push({ cover, tone, titleInk, titleLeft, left });
        }
        const first = samples.findIndex(sample => sample.tone === 400);
        const second = samples.findIndex(sample => sample.tone === 750);
        const red = samples.findIndex(sample => sample.cover === 400);
        const green = samples.findIndex(sample => sample.cover === 750);
        assert(first >= 0 && second > first && red >= 0 && green > red,
            `Both covers and both songs must decode: ${red}/${first}, ${green}/${second}`);
        assert(red <= first + 3 && Math.abs(green - second) <= 4,
            `Art and audio drifted at a track boundary: ${red}/${first}, ${green}/${second}; ` +
            samples.map(s => s.cover === 400 ? 'R' : s.cover === 750 ? 'G' : '.').join(''));
        assert(samples.filter(s => s.cover === 400).every(s => s.titleInk < 30) &&
            samples.filter(s => s.cover === 750).every(s => s.titleInk > 80),
        'Encoded frames must never pair one song title with another song cover');
        assert(new Set(samples.filter(s => s.cover === 400).map(s => s.left)).size > 1,
            'The cover must move while the same song plays');
        assert(new Set(samples.filter(s => s.cover === 400 && s.titleInk).map(s => s.titleLeft)).size > 1,
            'The track text must move along with the cover');
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

async function readAudio(input) {
    const chunks = [];
    for await (const chunk of await input) chunks.push(chunk);
    return Buffer.concat(chunks).toString();
}

async function slowSoundtrackDownload() {
    const start = 'a'.repeat(1024 * 1024);
    const finish = 'b'.repeat(32768);
    const app = http.createServer((req, res) => {
        assert.equal(req.headers['x-plex-token'], 'synthetic-token');
        res.write(start);
        const timer = setTimeout(() => res.end(req.url.endsWith('/oversized') ? finish.repeat(4) : finish), 200);
        res.once('close', () => clearTimeout(timer));
    });
    await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
    try {
        const grant = { accessToken: 'synthetic-token', _sourceAccessId: 'grant',
            uri: `http://127.0.0.1:${app.address().port}` };
        const db = { getSourceConnection: () => grant };
        const deadlines = [];
        const music = generatedMusic(db, { serverClient(id, token, deadline) {
            deadlines.push(deadline);
            return plexMusic(db, id, deadline === undefined ? 80 : 2000, token);
        } });
        const bound = { id: 'synthetic', access: 'grant' };
        const track = { path: '/library/parts/7/file', bytes: start.length + finish.length, duration: 180000 };
        assert.ok(await readAudio(music.open(bound, track, AbortSignal.timeout(2000))) === start + finish,
            'The full soundtrack must arrive past the metadata client size limit');
        assert.deepEqual(deadlines, [200000], 'The download must have a bounded deadline based on the track length');

        await assert.rejects(readAudio(music.open(bound, { ...track, path: '/library/parts/7/oversized' })),
            { code: 'ERR_BAD_RESPONSE' });
        const cancel = new AbortController();
        const stream = await music.open(bound, track, cancel.signal);
        const body = readAudio(stream);
        cancel.abort();
        await assert.rejects(body);
    } finally {
        app.closeAllConnections();
        await new Promise(resolve => app.close(resolve));
    }
}

async function soundtrackLookahead() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-art-lookahead-'));
    const tracks = ['one', 'two', 'three'].map(path => ({ path }));
    const requested = [], artRequests = [];
    let fetched, albums, release, deadline, cancelled = false, renderedLateCover = false;
    const ready = new Promise(resolve => { fetched = resolve; });
    const artReady = new Promise(resolve => { albums = resolve; });
    const stalled = new Promise(resolve => { release = resolve; });
    const artwork = track => Buffer.from(`synthetic art: ${track.path}`);
    const plate = (track, input) => Buffer.from(`${track.path} / ${input ? artwork(track) : 'no cover'}`);
    const generated = new GeneratedChannels({ music: {
        tracks: async () => tracks,
        check() {},
        async artwork(_bound, track) {
            artRequests.push(track.path);
            if (track === tracks[2]) await stalled;
            return artwork(track);
        },
        async prefetch(_bound, track, signal) {
            requested.push(track.path);
            if (track === tracks[1]) fetched();
            else {
                signal.addEventListener('abort', () => { cancelled = true; }, { once: true });
                await stalled;
            }
        },
    } });
    const job = { dir, abort: new AbortController(), definition: { type: 'music', visual: 'artwork', music: {} } };
    generated.renderArtwork = async (_job, track, input) => {
        if (track === tracks[1] && input) albums();
        if (track === tracks[2] && input) renderedLateCover = true;
        return plate(track, input);
    };
    generated.decode = async (_job, track, pictureReady) => {
        assert(artRequests.includes(track.path), 'Cover retrieval must begin by audio open');
        await pictureReady;
        assert.equal(job.playedBytes, 0, 'Elapsed time must reset when the song changes');
        job.playedBytes = 192000;
        if (track === tracks[0]) {
            await Promise.all([ready, artReady]);
            assert.deepEqual(requested, ['two'], 'Only the next song should be fetched while the current one plays');
            await new Promise(resolve => setImmediate(resolve));
            await job.artWrite;
            assert.deepEqual(await fs.readFile(path.join(dir, 'album.ppm')), plate(track, true));
        } else if (track === tracks[1]) {
            assert.deepEqual(await fs.readFile(path.join(dir, 'album.ppm')), plate(track, true),
                'The prepared cover and track details must already be published when decoding starts');
            assert.equal(artRequests.filter(path => path === 'two').length, 1, 'The same cover was fetched again at the handoff');
        } else {
            assert.equal(track, tracks[2]);
            assert.equal(cancelled, true, 'An unfinished lookahead must be canceled at the song boundary');
            assert.deepEqual(await fs.readFile(path.join(dir, 'album.ppm')), plate(track, false),
                'Late artwork must not leave the previous cover beside the new track');
            job.stopped = true;
        }
        return true;
    };
    try {
        await Promise.race([generated.audio(job), new Promise((_, reject) => {
            deadline = setTimeout(() => reject(new Error('Playback waited for speculative cleanup')), 2000);
        })]);
    } finally {
        clearTimeout(deadline);
        job.stopped = true;
        job.abort.abort();
        release();
        await Promise.allSettled(job.artworkPending || []);
        await job.artWrite;
        await new Promise(resolve => setImmediate(resolve));
        await fs.rm(dir, { recursive: true, force: true });
    }
    assert.deepEqual(requested, ['two', 'three']);
    assert.equal(renderedLateCover, false, 'A canceled lookup must not render a late cover');
}

async function cachePlayback(dir) {
    let now = Date.now(), downloads = 0;
    const newCache = () => generatedMusicCache(dir, { maxBytes: 8, maxAge: 10000, now: () => now });
    const load = data => async () => { downloads++; return Readable.from([Buffer.from(data)]); };
    const play = (cache, name, data, size = 4) => readAudio(cache.open([name], size, load(data)));
    let cache = newCache();
    assert.equal(await play(cache, 'one', '1111'), '1111');
    cache = newCache();
    assert.equal(await play(cache, 'one', 'xxxx'), '1111', 'A completed download must survive a restart');
    assert.equal(downloads, 1);
    const cancel = new AbortController();
    const input = await cache.open(['cancelled'], 4, async () => Readable.from((async function* () {
        yield Buffer.from('12');
        cancel.abort();
        yield Buffer.from('34');
    })()), cancel.signal);
    await assert.rejects(readAudio(input), { name: 'AbortError' });
    assert.equal(await play(cache, 'cancelled', '1234'), '1234');
    assert.equal(await play(cache, 'short', 'ab'), 'ab');
    assert.equal(await play(cache, 'short', 'abcd'), 'abcd', 'A short transfer must not be cached');
    assert.equal(await play(cache, 'one', '2222'), '2222', 'The oldest item must have been evicted');
    now += 11000;
    assert.equal(await play(cache, 'one', '3333'), '3333');
    assert.equal(await play(cache, 'one', 'xxxx'), '3333', 'An expired track must be replaced');
    const files = await fs.readdir(dir);
    assert(files.every(name => /^[a-f0-9]{64}\.audio$/.test(name)));
    assert(files.length <= 2);
}

async function homePlaylists(cacheDir) {
    let now = 0, allow = false, removed = false;
    const calls = [];
    const server = { name: 'Home', uri: 'https://plex.example', _sourceAccessId: 'grant-1', accessToken: 'owner-token' };
    const db = { getMusicConnections: () => [{ id: 'home', ...server }], getSourceConnection: id => id === 'home' ? server : null };
    const makeMusic = () => generatedMusic(db, { now: () => now, enabled: () => allow, cacheDir,
        cloud: async (route, token) => {
            assert.equal(token, server.accessToken);
            if (route === '/api/v2/user') return '<user id="1" homeAdmin="true" title="Owner"/>';
            if (route === '/api/users/') return `<MediaContainer>
                <User id="2" home="1" protected="0" title="Rock &amp; Roll"/>
                <User id="3" home="true" title="Jazz"/>
                <User id="4" home="1" protected="1" title="PIN user"/>
                <User id="5" home="1" title="No share"/>
                <User id="6" home="0" title="Outside Home"/>
            </MediaContainer>`;
            assert.equal(route, '/api/servers/machine-id/shared_servers');
            return `<MediaContainer><SharedServer userID="2" accessToken="second-token"/>
                <SharedServer userID="3" accessToken="third-token"/>
                ${removed ? '' : '<SharedServer userID="4" accessToken="profile-four-token"/>'}
                <SharedServer userID="6" accessToken="non-home-token"/>
            </MediaContainer>`;
        },
        serverClient: (_id, token) => ({ get: async route => {
            calls.push([route, token]);
            if (route === '/') return { MediaContainer: { machineIdentifier: 'machine-id' } };
            if (route === '/library/parts/7/file') return Readable.from([Buffer.alloc(100, token === 'second-token' ? 65 : 66)]);
            const Metadata = route.startsWith('/playlists?') ? [{ ratingKey: 7, playlistType: 'audio', title: token || 'owner' }] :
                [{ type: 'track', duration: 2000, Media: [{ Part: [{ key: '/library/parts/7/file', size: 100 }] }] }];
            return { MediaContainer: { Metadata } };
        } }),
    });
    const music = makeMusic();
    assert.deepEqual(music.connections(), [{ id: 'home', name: 'Home' }]);
    await assert.rejects(music.profiles('home'), /not authorized/);
    assert.deepEqual(calls, []);
    allow = true;
    assert.deepEqual(music.connections(), [{ id: 'home', name: 'Home', homeProfiles: true }]);
    const profiles = await music.profiles('home');
    assert.deepEqual(profiles, [
        { id: 'connected', name: 'Owner', unavailable: false },
        { id: '2', name: 'Rock & Roll', unavailable: false },
        { id: '3', name: 'Jazz', unavailable: false },
        { id: '4', name: 'PIN user', unavailable: false },
        { id: '5', name: 'No share', unavailable: true },
    ]);
    await Promise.all(['5', '6'].map(profile => assert.rejects(music.playlists('home', profile), /not authorized/)));
    assert.equal(calls.length, 1, 'Unauthorized profiles reached Plex Media Server');
    await music.playlists('home', 'connected');
    await music.playlists('home', '3');
    const definition = await configureGenerated({ type: 'guide', music: { id: 'home', profile: '2', playlist: '7' } }, music);
    const bound = definition.music;
    assert.deepEqual(bound, { id: 'home', access: 'grant-1', playlist: '7', profile: '2', machine: 'machine-id' });
    assert.deepEqual(calls.slice(1).map(([, token]) => token), [undefined, 'third-token', 'second-token']);
    const [track] = await music.tracks(bound);
    await music.prefetch(bound, track, AbortSignal.timeout(2000));
    const prefetched = calls.length;
    assert.equal(await readAudio(music.open(bound, track)), 'A'.repeat(100));
    assert.equal(calls.length, prefetched, 'Lookahead must populate the playback cache before the song opens');
    assert.deepEqual(calls.at(-1), ['/library/parts/7/file', 'second-token']);
    const beforeHit = calls.length;
    assert.equal(await readAudio(music.open(bound, track)), 'A'.repeat(100));
    assert.equal(calls.length, beforeHit);
    assert.deepEqual(await music.playlists('home', '4'), [{ id: '7', name: 'profile-four-token' }]);
    const saved = JSON.parse(JSON.stringify(await music.bind('home', '7', '4')));
    assert.deepEqual(saved, { id: 'home', access: 'grant-1', playlist: '7', profile: '4', machine: 'machine-id' });
    const restarted = makeMusic();
    const [restartedTrack] = await restarted.tracks(saved);
    assert.equal(await readAudio(restarted.open(saved, restartedTrack)), 'B'.repeat(100),
        'The same part ID must not reuse audio fetched with a different profile');
    assert.deepEqual(calls.at(-1), ['/library/parts/7/file', 'profile-four-token']);
    removed = true;
    now += 31000;
    await assert.rejects(restarted.check(saved), /not authorized/);
    await assert.rejects(restarted.open(saved, restartedTrack), /not authorized/);
    assert.equal(calls.at(-1)[0], '/');
    server._sourceAccessId = 'different-grant';
    await assert.rejects(music.tracks(bound), /no longer authorized/);
    await assert.rejects(music.open(bound, track), /no longer authorized/);
}

function toneLevel(pcm, frequency = 400, samples = 48000) {
    let sine = 0, cosine = 0;
    for (let i = 0; i < Math.min(samples, pcm.length / 2); i++) {
        const value = pcm.readInt16LE(i * 2), angle = i * 2 * Math.PI * frequency / 48000;
        sine += value * Math.sin(angle);
        cosine += value * Math.cos(angle);
    }
    return Math.hypot(sine, cosine) * 2 / samples;
}

async function createBridgeFiles(binary) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-weatherstar-test-'));
    try {
        const wrapper = path.join(dir, 'ffmpeg-silent.cjs');
        await fs.copyFile(path.join(__dirname, '../tools/weatherstar-capture.cjs'), wrapper);
        const args = ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
            'testsrc=s=320x180:r=10', '-f', 'concat', '-safe', '0', '-stream_loop', '-1',
            '-vcodec', 'png', '-i', path.join(dir, 'audio_list.txt'), '-t', '12',
            '-c:v', 'libx264', '-threads', '1', '-g', '20', '-c:a', 'aac', 'capture.ts'];
        const env = { ...process.env };
        if (path.isAbsolute(binary)) {
            const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH') || 'PATH';
            env[key] = `${path.dirname(binary)}${path.delimiter}${env[key] || ''}`;
        }
        execFileSync(process.execPath, [wrapper, ...args], { cwd: dir, env, timeout: 10000 });
        const probe = spawnSync(binary, ['-hide_banner', '-i', 'capture.ts', '-map', '0:v:0',
            '-frames:v', '1', '-f', 'null', '-'], { cwd: dir, timeout: 10000, encoding: 'utf8' });
        assert.equal(probe.status, 0, probe.stderr);
        assert.match(probe.stderr, /Video: h264 \((?:Constrained )?Baseline\).*yuv420p/);
        // Keep a distinct upstream tone so the soundtrack test detects accidental audio passthrough.
        execFileSync(binary, ['-hide_banner', '-loglevel', 'error', '-i', 'capture.ts',
            '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-map', '0:v:0', '-map', '1:a:0',
            '-c:v', 'copy', '-c:a', 'aac', '-t', '12', '-f', 'hls', '-hls_time', '2',
            '-hls_list_size', '0', 'stream.m3u8'], { cwd: dir, timeout: 10000 });
        const files = (await fs.readdir(dir)).filter(name => /^stream(?:\d+\.ts|\.m3u8)$/.test(name));
        return new Map(await Promise.all(files.map(async name => [name, await fs.readFile(path.join(dir, name))])));
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

function tone(frequency = 400) {
    const wave = Buffer.alloc(44 + 48000 * 2 * 2);
    wave.write('RIFF', 0); wave.writeUInt32LE(wave.length - 8, 4);
    wave.write('WAVEfmt ', 8); wave.writeUInt32LE(16, 16);
    wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22); wave.writeUInt32LE(48000, 24);
    wave.writeUInt32LE(96000, 28); wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
    wave.write('data', 36); wave.writeUInt32LE(wave.length - 44, 40);
    for (let i = 0; i < 96000; i++) wave.writeInt16LE(Math.round(1000 * Math.sin(i * 2 * Math.PI * frequency / 48000)), 44 + i * 2);
    return wave;
}

run().catch(error => { console.error(error); process.exitCode = 1; });
