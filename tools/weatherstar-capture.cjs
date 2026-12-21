#!/usr/bin/env node
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { setTimeout: sleep } = require('node:timers/promises');

if (path.basename(__filename) === 'ffmpeg-silent.cjs') {
    const args = process.argv.slice(2);
    const input = args.findIndex((value, i) => args[i - 1] === '-i' && value === path.join(__dirname, 'audio_list.txt'));
    if (input >= 0) {
        // The bridge's concat input can run out of packets even while its video continues.
        const options = ['-f', 'concat', '-safe', '0', '-stream_loop', '-1', '-vcodec', 'png', '-i'];
        const start = input - options.length;
        if (start < 0 || !options.every((value, i) => args[start + i] === value)) {
            throw new Error('Unsupported ws4channels audio input');
        }
        args.splice(start, options.length + 1, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
        // Chromium supplies RGB PNGs; libx264 otherwise picks High 4:4:4, which many phones cannot decode.
        const codec = args.findIndex((value, i) => value === 'libx264' && args[i - 1] === '-c:v');
        if (codec < 0) throw new Error('Unsupported ws4channels video encoder');
        args.splice(codec + 1, 0, '-pix_fmt', 'yuv420p', '-profile:v', 'baseline');
    }
    const encoder = spawn('ffmpeg', args, { stdio: 'inherit' });
    encoder.on('error', () => { process.exitCode = 1; });
    encoder.on('exit', code => { process.exitCode = code ?? 1; });
    for (const name of ['SIGINT', 'SIGTERM']) process.on(name, () => encoder.kill(name));
    return;
}

const slots = [19801, 19802];
const workers = new Map();
const root = process.env.WS4CHANNELS_ROOT || '/app';
const idleMs = 90000;
const startupMs = 55000;
let closing = false;

function signal(worker, name) {
    if (!worker.child?.pid) return;
    try { process.kill(-worker.child.pid, name); } catch (error) {
        if (error.code !== 'ESRCH') throw error;
    }
}

async function prepare(worker) {
    worker.dir = await fs.mkdtemp(path.join(os.tmpdir(), 'weatherstar-zip-'));
    await fs.copyFile(path.join(root, 'index.js'), path.join(worker.dir, 'index.js'));
    await fs.symlink(path.join(root, 'node_modules'), path.join(worker.dir, 'node_modules'), 'dir');
    await fs.mkdir(path.join(worker.dir, 'music'));
    await fs.copyFile(silence, path.join(worker.dir, 'music', 'silence.mp3'));
    const encoder = path.join(worker.dir, 'ffmpeg-silent.cjs');
    await fs.writeFile(encoder, (await fs.readFile(__filename, 'utf8')).replace(/\r\n/g, '\n'), { mode: 0o700 });
    if (closing || worker.stopping) return;
    const env = { ...process.env, ZIP_CODE: worker.zip, STREAM_PORT: String(worker.port),
        VIEW_MODE: 'wide', FFMPEG_PATH: encoder };
    delete env.PERMALINK_URL;
    worker.child = spawn(process.execPath, ['index.js'], {
        cwd: worker.dir, env, detached: true,
        stdio: process.env.WEATHERSTAR_CAPTURE_DEBUG === '1' ? 'inherit' : 'ignore',
    });
    worker.child.on('error', () => {});
    await new Promise(resolve => worker.child.once('close', resolve));
}

function stop(worker) {
    if (!worker.stopping) {
        worker.stopping = true;
        signal(worker, 'SIGTERM');
        worker.killTimer = setTimeout(() => signal(worker, 'SIGKILL'), 3000);
    }
    return worker.done;
}

function workerFor(zip) {
    if (closing) return null;
    const existing = workers.get(zip);
    if (existing) return existing.stopping ? null : existing;
    const port = slots.find(value => ![...workers.values()].some(worker => worker.port === value));
    if (!port) return null;
    const worker = { zip, port, created: Date.now(), touched: Date.now(), requests: 0 };
    workers.set(zip, worker);
    worker.done = prepare(worker).catch(() => {}).finally(async () => {
        clearTimeout(worker.killTimer);
        signal(worker, 'SIGKILL');
        try {
            if (worker.dir) await fs.rm(worker.dir, { recursive: true, force: true });
        } finally { workers.delete(zip); }
    }).catch(() => {});
    return worker;
}

const silenceDir = require('node:fs').mkdtempSync(path.join(os.tmpdir(), 'weatherstar-audio-'));
const silence = path.join(silenceDir, 'silence.mp3');
execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'anullsrc=r=48000:cl=stereo', '-t', '3', silence], { timeout: 10000 });

const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'GET' && req.url === '/health') return res.end('WeatherStar capture service');
    const match = req.method === 'GET' && /^\/zip\/(\d{5})\/stream\/(stream\.m3u8|stream\d+\.ts)$/.exec(req.url);
    if (!match) { res.statusCode = 404; return res.end(); }
    const [, zip, file] = match;
    const playlist = file === 'stream.m3u8';
    const worker = playlist ? workerFor(zip) : workers.get(zip);
    if (!worker || worker.stopping || worker.requests >= 8) { res.statusCode = 503; return res.end(); }
    worker.requests++;
    worker.touched = Date.now();
    const cancel = new AbortController();
    res.on('close', () => cancel.abort());
    try {
        do {
            const upstream = await fetch(`http://127.0.0.1:${worker.port}/stream/${file}`, {
                redirect: 'error', signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(3000)]),
            }).catch(() => null);
            if (upstream?.ok && upstream.body) {
                res.setHeader('Content-Type', playlist ? 'application/vnd.apple.mpegurl' : 'video/mp2t');
                await pipeline(upstream.body, res);
                return;
            }
            await upstream?.body?.cancel();
            if (!playlist || workers.get(zip) !== worker || worker.stopping ||
                Date.now() >= worker.created + startupMs || cancel.signal.aborted) break;
            await sleep(500);
        } while (!cancel.signal.aborted);
        res.statusCode = playlist ? 503 : 404;
        res.end();
    } catch { res.destroy(); }
    finally {
        worker.requests--;
        worker.touched = Date.now();
    }
});
server.listen(9798, '0.0.0.0');
const reap = setInterval(() => {
    for (const worker of workers.values()) {
        if (!worker.requests && Date.now() - worker.touched > idleMs) void stop(worker);
    }
}, 10000);

async function shutdown() {
    if (closing) return;
    closing = true;
    clearInterval(reap);
    server.close();
    server.closeAllConnections();
    await Promise.all([...workers.values()].map(stop));
    await fs.rm(silenceDir, { recursive: true, force: true });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
