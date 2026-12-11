const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { Readable } = require('node:stream');
const path = require('node:path');
const express = require('express');
const { router } = require('../src/video');
const { browserTv } = require('../src/services/browser-tv');
const { GeneratedChannels, configureGenerated, guideBoard, weatherBoard } = require('../src/services/generated-channel');

async function run() {
    const now = Date.parse('2026-01-01T00:00:00Z');
    const fixture = { updatedAt: now, channels: { 5: { now: { title: 'Moon Test' }, next: { title: 'Lab Notes' } } } };
    assert.match(guideBoard(fixture, 'Guide', now).body, /Moon Test.*Lab Notes/);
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
        binary: () => binary, font: path.join(__dirname, '../resources/font.ttf'), guide: () => fixture,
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
    const configs = [null, { type: 'guide' }, { type: 'weather', locations, music: {} },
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
    const watch = (number, route = '/video') => new Promise((resolve, reject) => {
        const input = route === '/api/browser-tv' ? `${url}${route}/${number}` : `${url}${route}?channel=${number}`;
        const decoder = spawn(binary, ['-hide_banner', '-loglevel', 'error', '-i', input,
            '-map', '0:v', '-map', '0:a', '-t', '3', '-f', 'null', '-'],
        { stdio: ['ignore', 'ignore', 'pipe'], signal: AbortSignal.timeout(25000) });
        let error = '';
        decoder.stderr.on('data', chunk => { error = (error + chunk).slice(-2000); });
        decoder.once('error', reject);
        decoder.once('close', code => code === 0 ? resolve() : reject(new Error(`Decoder exited ${code}: ${error}`)));
    });
    try {
        assert.equal((await fetch(`${url}/radio?channel=1`)).status, 503);
        assert.equal((await fetch(`${url}/m3u8?channel=1`)).status, 409);
        await Promise.all([watch(1), watch(1, '/stream'), watch(2)]);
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
