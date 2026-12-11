const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { Readable } = require('node:stream');
const path = require('node:path');
const express = require('express');
const { router } = require('../src/video');
const { browserTv } = require('../src/services/browser-tv');
const { GeneratedChannels, configureGenerated, weatherBoard } = require('../src/services/generated-channel');
const { guideCells, guideBoard, guideWindow } = require('../src/services/generated-guide');
const TVGuideService = require('../src/services/tv-guide-service');

async function run() {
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
    const locations = [{ name: 'North', latitude: 40, longitude: -75 }, { name: 'South', latitude: 35, longitude: -80 }];
    const forecast = async latitude => ({ state: 'stale', updatedAt: now,
        periods: [{ name: 'Tonight', temperature: latitude, unit: 'F', summary: 'Cloudy' }] });
    const board = await weatherBoard(forecast, locations, now + 15000);
    assert.deepEqual([board.title, board.footer.includes('Stale forecast'), board.body.includes('35F')], ['South', true, true]);
    await assert.rejects(configureGenerated({ type: 'sports' }), /supported generated channel/);
    await assert.rejects(configureGenerated({ type: 'weather', locations: [{ ...locations[0], latitude: '40' }] }),
        /valid coordinates/);
    assert.deepEqual(await configureGenerated({ type: 'weather', locations }), { type: 'weather', locations });

    if (process.env.GENERATED_CHANNEL_INTEGRATION !== '1') {
        console.log('Generated channel validation, guide content and weather rotation checks passed.');
        return;
    }
    const binary = process.env.FFMPEG_PATH || 'ffmpeg';
    const audio = tone();
    let encoders = 0, tracks = 0;
    const generated = new GeneratedChannels({
        binary: () => binary, font: path.join(__dirname, '../resources/font.ttf'), now: () => now,
        guide: request => guide.getBroadcastGuide(request),
        forecast, music: {
            tracks: async () => [{ bytes: audio.length, duration: 2000, title: 'Synthetic tone', artist: 'Fixture' }],
            open: async () => { tracks++; return Readable.from([audio]); }, check() {},
            artwork: async () => Buffer.concat([Buffer.from('P6\n8 8\n255\n'), Buffer.alloc(8 * 8 * 3, 150)]),
        },
        launch(command, args, options) {
            if (args.includes('libx264')) encoders++;
            return spawn(command, args, options);
        },
    });
    const configs = [null, { type: 'guide', music: {} }, { type: 'weather', locations, music: {} },
        { type: 'music', visual: 'waveform', music: {} }, { type: 'music', visual: 'artwork', music: {} }];
    const app = express();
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
    try {
        assert.equal((await fetch(`${url}/radio?channel=1`)).status, 503);
        assert.equal((await fetch(`${url}/m3u8?channel=1`)).status, 409);
        const [frames] = await Promise.all([watch(1, '/video', true), watch(1, '/stream'), watch(2)]);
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
        await Promise.all([watch(1, '/api/browser-tv'), watch(2, '/api/browser-tv')]);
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
        } finally { clearTimeout(deadline); }
    }
    console.log('Generated guide and weather decoded through external and Browser TV routes; shared playback drained.');
}

function tone() {
    const wave = Buffer.alloc(44 + 48000 * 2 * 2);
    wave.write('RIFF', 0); wave.writeUInt32LE(wave.length - 8, 4);
    wave.write('WAVEfmt ', 8); wave.writeUInt32LE(16, 16);
    wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22); wave.writeUInt32LE(48000, 24);
    wave.writeUInt32LE(96000, 28); wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
    wave.write('data', 36); wave.writeUInt32LE(wave.length - 44, 40);
    for (let i = 0; i < 96000; i++) wave.writeInt16LE(Math.round(1000 * Math.sin(i * Math.PI / 60)), 44 + i * 2);
    return wave;
}

run().catch(error => { console.error(error); process.exitCode = 1; });
