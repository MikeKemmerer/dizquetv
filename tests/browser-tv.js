const assert = require('node:assert/strict');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs/promises');
const express = require('express');
const { browserTv, FORMAT } = require('../src/services/browser-tv');

async function main() {
    const actual = process.env.BROWSER_TV_INTEGRATION === '1';
    const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
    let media;
    if (actual) {
        const fixture = spawnSync(ffmpeg, ['-v', 'error',
            '-f', 'lavfi', '-i', 'color=blue:s=320x240:r=30:d=1.5', '-f', 'lavfi', '-i', 'sine=frequency=550:d=1.5',
            '-f', 'lavfi', '-i', 'color=red:s=320x240:r=30:d=1.5', '-f', 'lavfi', '-i', 'sine=frequency=660:d=1.5',
            '-filter_complex', '[0:v][1:a][2:v][3:a]concat=n=2:v=1:a=1[v][a]', '-map', '[v]', '-map', '[a]',
            '-c:v', 'mpeg2video', '-c:a', 'ac3', '-f', 'mpegts', '-']);
        assert.equal(fixture.status, 0, fixture.stderr.toString());
        media = fixture.stdout;
    }
    let origin, closed = 0, stopped = 0;
    const player = browserTv({
        maxViewers: 1, getChannel: async number => number === 7 ? { number } : null,
        binary: () => ffmpeg, port: () => origin.address().port,
        ...(actual ? {} : { launch: () => {
            const child = new EventEmitter();
            child.stdin = new PassThrough();
            child.stdout = new PassThrough();
            child.stdin.pipe(child.stdout, { end: false });
            child.kill = () => {
                stopped++;
                child.stdin.destroy();
                child.stdout.destroy();
                process.nextTick(() => child.emit('close'));
            };
            return child;
        } }),
    });
    const app = express();
    app.use('/api/browser-tv', player.router);
    app.get('/video', (req, res) => {
        assert.equal(req.query.channel, '7');
        res.on('close', () => closed++);
        res.type('video/mp2t');
        if (actual) return res.end(media);
        res.write('fixture');
    });
    origin = http.createServer(app).listen(0, '127.0.0.1');
    await once(origin, 'listening');
    const url = `http://127.0.0.1:${origin.address().port}/api/browser-tv/`;
    try {
        assert.equal((await fetch(url + '0')).status, 400);
        assert.equal((await fetch(url + '8')).status, 404);
        const abort = new AbortController();
        const response = await fetch(url + '7', { signal: abort.signal });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('content-type'), FORMAT);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        if (actual) {
            const bytes = Buffer.from(await response.arrayBuffer());
            assert.ok(bytes.includes(Buffer.from('moof')));
            assert.ok(bytes.includes(Buffer.from('avcC')));
            const profile = bytes.indexOf(Buffer.from('avcC'));
            assert.equal(bytes.subarray(profile + 5, profile + 8).toString('hex'), '42c01f');
            const decode = spawnSync(ffmpeg, ['-v', 'error', '-xerror', '-i', 'pipe:0', '-map', '0:v:0',
                '-map', '0:a:0', '-f', 'null', '-'], { input: bytes });
            assert.equal(decode.status, 0, decode.stderr.toString());
            const frames = spawnSync(ffmpeg, ['-v', 'error', '-i', 'pipe:0', '-map', '0:v:0', '-vf',
                'crop=2:2,format=rgb24', '-f', 'rawvideo', '-'], { input: bytes });
            assert.equal(frames.status, 0, frames.stderr.toString());
            assert(frames.stdout.length >= 85 * 12);
            assert(frames.stdout[2] > 200 && frames.stdout[0] < 30, 'First synthetic program did not decode blue');
            assert(frames.stdout.at(-12) > 200 && frames.stdout.at(-10) < 30, 'Second synthetic program did not decode red');
            if (process.env.BROWSER_TV_FIXTURE_PATH) await fs.writeFile(process.env.BROWSER_TV_FIXTURE_PATH, bytes, { flag: 'wx' });
        } else {
            const reader = response.body.getReader();
            assert.equal(Buffer.from((await reader.read()).value).toString(), 'fixture');
            assert.equal((await fetch(url + '7')).status, 503);
            abort.abort();
            for (let i = 0; i < 80 && !closed; i++) await new Promise(resolve => setTimeout(resolve, 10));
            assert.equal(stopped, 1);
            assert.equal(closed, 1);
        }
        player.stop();
        assert.equal((await fetch(url + '7')).status, 503);
        console.log('Browser TV transport checks passed.');
    } finally {
        player.stop();
        const done = once(origin, 'close');
        origin.close();
        origin.closeAllConnections();
        await done;
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
