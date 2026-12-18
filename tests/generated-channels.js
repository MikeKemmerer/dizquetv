const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { router } = require('../src/video');
const { browserTv } = require('../src/services/browser-tv');
const { GeneratedChannels, configureGenerated, weatherBoard, weatherstarSource } = require('../src/services/generated-channel');
const { generatedMusic } = require('../src/services/generated-music');
const { plexMusic } = require('../src/services/filler-generator-api');
const { generatedMusicCache } = require('../src/services/generated-music-cache');
const { guideCells, guideBoard, guideDisplay, guideWindow } = require('../src/services/generated-guide');
const TVGuideService = require('../src/services/tv-guide-service');

async function run() {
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
            artwork: async () => Buffer.concat([Buffer.from('P6\n8 8\n255\n'), Buffer.alloc(8 * 8 * 3, 150)]),
        },
        launch(command, args, options) {
            if (args.includes('libx264')) encoders++;
            if (args.includes('hls')) remuxes++;
            return spawn(command, args, options);
        },
    });
    const configs = [null, { type: 'guide', music: { skipBroken: true } }, { type: 'weather', locations, music: { skipBroken: true } },
        { type: 'music', visual: 'waveform', music: {} }, { type: 'music', visual: 'artwork', music: {} },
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
    const channels = { getChannel: async number => configs[number] ?
        { number, _revision: 'fixture', name: `Channel ${number}`, _generatedChannel: configs[number] } : null };
    app.use(router(channels, {}, { 'ffmpeg-settings': { find: () => [{ enableFFMPEGTranscoding: true }] } },
        {}, {}, {}, null, generated));
    const server = http.createServer(app);
    const browser = browserTv({ getChannel: channels.getChannel, binary: () => binary, port: () => server.address().port });
    app.use('/api/browser-tv', browser.router);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    const watch = (number, route = '/video', rotation = false) => new Promise((resolve, reject) => {
        const input = route === '/api/browser-tv' ? `${url}${route}/${number}` : `${url}${route}?channel=${number}`;
        const decoder = spawn(binary, ['-hide_banner', '-loglevel', 'error', '-i', input,
            '-map', '0:v', '-map', '0:a', '-t', rotation ? '10' : '3',
            ...(rotation ? ['-vf', 'crop=128:42:56:152,fps=2', '-threads:v', '1', '-f', 'framemd5'] : ['-f', 'null']), '-'],
        { stdio: ['ignore', rotation ? 'pipe' : 'ignore', 'pipe'], signal: AbortSignal.timeout(25000) });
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
        const [frames, guideAudio, weatherAudio] = await Promise.all([
            watch(1, '/video', true), listen(1, '/stream', '6'), listen(2, '/video', '6'),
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
        await Promise.all([watch(3), watch(4)]);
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
        await Promise.all([watch(5), watch(5, '/api/browser-tv')]);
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
    console.log('Generated guide, weather and WeatherStar decoded through external and Browser TV routes; shared playback drained.');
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
    let fetched, albums, release, deadline, cancelled = false;
    const ready = new Promise(resolve => { fetched = resolve; });
    const artReady = new Promise(resolve => { albums = resolve; });
    const stalled = new Promise(resolve => { release = resolve; });
    const artwork = track => Buffer.from(`synthetic art: ${track.path}`);
    const generated = new GeneratedChannels({ music: {
        tracks: async () => tracks,
        check() {},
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
    generated.loadArt = async (_job, track) => {
        artRequests.push(track.path);
        if (track === tracks[1]) albums();
        return artwork(track);
    };
    generated.decode = async (_job, track) => {
        if (track === tracks[0]) {
            await Promise.all([ready, artReady]);
            assert.deepEqual(requested, ['two'], 'Only the next song should be fetched while the current one plays');
            await generated.updateArt(job);
            assert.deepEqual(await fs.readFile(path.join(dir, 'album.ppm')), artwork(track));
        } else if (track === tracks[1]) {
            await generated.updateArt(job);
            assert.deepEqual(await fs.readFile(path.join(dir, 'album.ppm')), artwork(track));
            assert.equal(artRequests.filter(path => path === 'two').length, 1, 'The same cover was fetched again at the handoff');
        } else {
            assert.equal(track, tracks[2]);
            assert.equal(cancelled, true, 'An unfinished lookahead must be canceled at the song boundary');
            await generated.updateArt(job);
            assert.deepEqual(await fs.readFile(path.join(dir, 'album.ppm')), artwork(track));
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
        release();
        await fs.rm(dir, { recursive: true, force: true });
    }
    assert.deepEqual(requested, ['two', 'three']);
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

function toneLevel(pcm, frequency = 400) {
    let sine = 0, cosine = 0;
    for (let i = 0; i < 48000; i++) {
        const value = pcm.readInt16LE(i * 2), angle = i * 2 * Math.PI * frequency / 48000;
        sine += value * Math.sin(angle);
        cosine += value * Math.cos(angle);
    }
    return Math.hypot(sine, cosine) / 24000;
}

async function createBridgeFiles(binary) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-weatherstar-test-'));
    try {
        execFileSync(binary, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=blue:s=320x180:r=10',
            '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '12',
            '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-g', '20', '-c:a', 'aac',
            '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0', 'stream.m3u8'], { cwd: dir, timeout: 10000 });
        return new Map(await Promise.all((await fs.readdir(dir)).map(async name => [name, await fs.readFile(path.join(dir, name))])));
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
