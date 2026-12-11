const express = require('express');
const http = require('node:http');
const { spawn } = require('node:child_process');

const FORMAT = 'video/mp4; codecs="avc1.42C01F, mp4a.40.2"';

function browserTv({ getChannel, binary, port, maxViewers = 2,
    open = (number, receive) => http.get({ host: '127.0.0.1', port: port(), path: `/video?channel=${number}`, agent: false }, receive),
    launch = spawn,
}) {
    const router = express.Router();
    const active = new Set();
    let closing = false;
    router.get('/:number', async (req, res) => {
        const number = Number(req.params.number);
        res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        if (!/^[1-9]\d{0,8}$/.test(req.params.number)) return res.status(400).end();
        if (closing || active.size >= maxViewers) return res.status(503).set('Retry-After', '5').end();

        let process, source, upstream, timeout, stopped = false;
        const stop = (status = 502) => {
            if (stopped) return;
            stopped = true;
            clearTimeout(timeout);
            upstream?.destroy();
            source?.destroy();
            process?.kill('SIGKILL');
            if (!process) active.delete(stop);
            if (!res.destroyed) {
                if (!res.headersSent) res.status(status);
                res.end();
            }
        };
        active.add(stop);
        res.on('close', stop);
        timeout = setTimeout(stop, 25000);
        try {
            const channel = await getChannel(number);
            if (!channel) return stop(404);
            if (stopped) return;
            if (channel._generatedChannel?.type === 'weatherstar') {
                clearTimeout(timeout);
                timeout = setTimeout(stop, 75000);
            }
            const executable = binary();
            process = launch(executable, [
                '-hide_banner', '-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'pipe',
                '-probesize', '1000000', '-analyzeduration', '2000000', '-threads', '1', '-f', 'mpegts', '-i', 'pipe:0',
                '-map', '0:v:0', '-map', '0:a:0', '-filter_threads', '1',
                '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30',
                '-c:v', 'libx264', '-profile:v', 'baseline', '-level:v', '3.1', '-pix_fmt', 'yuv420p',
                '-preset', 'ultrafast', '-tune', 'zerolatency', '-threads:v', '2',
                '-b:v', '1800k', '-maxrate', '2200k', '-bufsize', '2200k', '-g', '30',
                '-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', '128k', '-ac', '2', '-ar', '48000',
                '-movflags', '+empty_moov+default_base_moof+frag_keyframe', '-f', 'mp4', 'pipe:1',
            ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
            process.on('error', () => stop());
            process.on('close', () => {
                active.delete(stop);
                stop();
            });
            process.stdin.on('error', () => stop());
            process.stdout.once('data', () => {
                if (stopped) return;
                clearTimeout(timeout);
                res.set('Content-Type', FORMAT);
            });
            process.stdout.pipe(res, { end: false });
            upstream = open(number, incoming => {
                if (stopped || incoming.statusCode !== 200) { incoming.destroy(); stop(); return; }
                source = incoming;
                source.on('error', () => stop());
                source.pipe(process.stdin);
            });
            upstream.on('error', () => stop());
        } catch {
            stop();
        }
    });
    return {
        router,
        stop() {
            closing = true;
            for (const stop of active) stop(503);
        },
    };
}

module.exports = { browserTv, FORMAT };
