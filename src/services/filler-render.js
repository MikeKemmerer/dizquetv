const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

const RATE = 48000;
const BYTES_PER_FRAME = 4;
const FADE_MS = 250;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_FILE = 32 * 1024 * 1024;
const MAX_AUDIO_MS = 15 * 60 * 1000;
const WIDTH = 1280;
const HEIGHT = 720;

function failure(code, status = 400) {
    return Object.assign(new Error(code), { code, status });
}

function requiredText(value, multiline = false) {
    const text = typeof value === 'string' ? value.trim().replace(/\r\n/g, '\n') : '';
    const invalid = multiline ? /[\u0000-\u0009\u000b-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
    if (!text || [...text].length > 80 || invalid.test(text)) throw failure('FILLER_INVALID_TEXT');
    return text;
}

function audioTimeline(entries, duration, policy) {
    const segments = [];
    const overlap = (a, b) => Math.min(FADE_MS, Math.floor(a.length / 2), Math.floor(b.length / 2));
    const coverage = entries.reduce((sum, entry, i) => sum + entry.length - (i ? overlap(entries[i - 1], entry) : 0), 0);
    if (entries.length && coverage < duration && policy === null) throw failure('FILLER_CHOOSE_SHORTFALL');
    for (let i = 0; entries.length && (i < entries.length || (coverage < duration && policy === 'loop')); i++) {
        const entry = entries[i % entries.length];
        const previous = segments.at(-1), fadeIn = previous ? overlap(previous, entry) : 0;
        const at = previous ? previous.at + previous.length - fadeIn : 0;
        if (at >= duration) break;
        if (previous) previous.fadeOut = fadeIn;
        segments.push({ ...entry, at, fadeIn, fadeOut: 0 });
    }
    return { coverage, segments };
}

function recipeFrom(body, resolveInput) {
    if (!body || !Array.isArray(body.texts) || body.texts.length < 1 || body.texts.length > 6 ||
        !Array.isArray(body.tracks) || body.tracks.length > 8 ||
        !Number.isInteger(body.duration) || body.duration < 2000 || body.duration > 30000 || body.duration % 1000 ||
        !['solid', 'gradient', 'pattern', 'image'].includes(body.look) ||
        !['center', 'lower'].includes(body.position) ||
        !['fade', 'cut'].includes(body.motion) ||
        ![null, 'loop', 'silence'].includes(body.policy)) throw failure('FILLER_INVALID_RECIPE');
    const input = (id, kind) => {
        const item = typeof id === 'string' && UUID.test(id) && resolveInput(id);
        if (!item || item.kind !== kind) throw failure('FILLER_INPUT_UNAVAILABLE', 404);
        return item;
    };
    const texts = body.texts.map(value => requiredText(value, true));
    const entries = body.tracks.map(entry => {
        const source = input(entry?.id, 'audio');
        if (!Number.isSafeInteger(entry.start) || !Number.isSafeInteger(entry.end) || entry.start < 0 ||
            entry.end > source.duration || entry.end - entry.start < FADE_MS) throw failure('FILLER_INVALID_TRIM');
        return { source, start: entry.start, length: entry.end - entry.start };
    });
    return {
        name: requiredText(body.name), texts, duration: body.duration, position: body.position, motion: body.motion,
        look: body.look, image: body.look === 'image' ? input(body.imageId, 'image') : null,
        ...audioTimeline(entries, body.duration, body.policy),
    };
}

function runFfmpeg(binary, args, { cwd, signal, timeout = 60000, capture = false } = {}) {
    if (signal?.aborted) return Promise.reject(failure('FILLER_CANCELED', 409));
    return new Promise((resolve, reject) => {
        const executable = /[\\/]/.test(binary) ? path.resolve(binary) : binary;
        const process = spawn(executable, ['-hide_banner', '-nostdin', '-loglevel', 'error', ...args], {
            cwd, stdio: ['ignore', capture ? 'pipe' : 'ignore', 'ignore'], windowsHide: true,
        });
        let error, output = '';
        const stop = reason => {
            error ??= reason;
            process.kill('SIGKILL');
        };
        process.stdout?.on('data', chunk => {
            output += chunk.toString();
            if (output.length > 65536) stop(failure('FILLER_OUTPUT_LIMIT', 503));
        });
        const cancel = () => stop(failure('FILLER_CANCELED', 409));
        const timer = setTimeout(() => stop(failure('FILLER_ENCODING_TIMEOUT', 503)), timeout);
        signal?.addEventListener('abort', cancel, { once: true });
        const done = code => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', cancel);
            if (error || code !== 0) reject(error ?? failure('FILLER_ENCODING_FAILED', 503));
            else resolve(output);
        };
        process.once('error', () => { error = failure('FILLER_ENCODER_UNAVAILABLE', 503); });
        process.once('close', done);
    });
}

function frames(ms) {
    return ms * (RATE / 1000);
}

async function mixAudio(recipe, signal) {
    const length = frames(recipe.duration), mix = new Float32Array(length * 2);
    let audibleEnd = 0;
    const readers = new Map();
    try {
        for (const segment of recipe.segments) {
            if (signal?.aborted) throw failure('FILLER_CANCELED', 409);
            if (!readers.has(segment.source.file)) readers.set(segment.source.file, await fs.open(segment.source.file, 'r'));
            const start = frames(segment.at), whole = frames(segment.length);
            const take = Math.min(whole, length - start);
            const input = Buffer.allocUnsafe(take * BYTES_PER_FRAME);
            const { bytesRead } = await readers.get(segment.source.file).read(input, 0, input.length,
                (segment.source.offset || 0) + frames(segment.start) * BYTES_PER_FRAME);
            if (bytesRead !== input.length) throw failure('FILLER_INPUT_UNAVAILABLE', 404);
            const fadeIn = frames(segment.fadeIn), fadeOut = frames(segment.fadeOut);
            audibleEnd = Math.max(audibleEnd, start + take);
            for (let i = 0; i < take; i++) {
                const gain = Math.min(1, fadeIn ? i / fadeIn : 1, fadeOut ? (whole - i) / fadeOut : 1);
                for (let channel = 0; channel < 2; channel++) {
                    mix[(start + i) * 2 + channel] += gain * input.readInt16LE(i * BYTES_PER_FRAME + channel * 2);
                }
            }
        }
    } finally {
        await Promise.all([...readers.values()].map(reader => reader.close()));
    }
    const pcm = Buffer.alloc(length * BYTES_PER_FRAME), fade = Math.min(frames(FADE_MS), audibleEnd / 2);
    for (let i = 0; i < audibleEnd; i++) {
        const gain = Math.min(1, i / fade, (audibleEnd - 1 - i) / fade);
        for (let channel = 0; channel < 2; channel++) {
            const value = Math.round(mix[i * 2 + channel] * gain);
            pcm.writeInt16LE(Math.max(-32768, Math.min(32767, value)), i * BYTES_PER_FRAME + channel * 2);
        }
    }
    return pcm;
}

function preset(look) {
    const header = Buffer.from(`P6\n${WIDTH} ${HEIGHT}\n255\n`);
    const pixels = Buffer.allocUnsafe(WIDTH * HEIGHT * 3);
    for (let y = 0, i = 0; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++, i += 3) {
            const ratio = (x / WIDTH + y / HEIGHT) / 2;
            const shade = look === 'pattern' && ((x - y + HEIGHT) % 192 < 96);
            pixels[i] = look === 'gradient' ? 16 + 32 * ratio : shade ? 36 : 23;
            pixels[i + 1] = look === 'gradient' ? 35 + 40 * ratio : shade ? 55 : 35;
            pixels[i + 2] = look === 'gradient' ? 59 + 42 * ratio : shade ? 74 : 50;
        }
    }
    return Buffer.concat([header, pixels]);
}

function formattedText(text) {
    const lines = text.split('\n').flatMap(line => {
        const characters = [...line];
        const chunks = [];
        while (characters.length > 18) {
            const split = characters.slice(0, 19).lastIndexOf(' ');
            chunks.push(characters.splice(0, split > 0 ? split + 1 : 18).join('').trimEnd());
        }
        chunks.push(characters.join(''));
        return chunks;
    });
    if (lines.length > 6) throw failure('FILLER_TEXT_TOO_TALL');
    return lines.join('\n');
}

function textFilters(recipe) {
    const at = i => (i * recipe.duration / recipe.texts.length / 1000).toFixed(6);
    const fade = Math.min(.35, recipe.duration / recipe.texts.length / 2000).toFixed(6);
    return recipe.texts.map((_, i) => {
        const start = at(i), end = at(i + 1);
        const alpha = recipe.motion === 'cut' ? `gte(t,${start})*lt(t,${end})` :
            `clip((t-${start})/${fade},0,1)*${i === recipe.texts.length - 1
                ? '1' : `clip(1-(t-${end})/${fade},0,1)`}`;
        return `drawtext=fontfile=font.ttf:textfile=text-${i}.txt:expansion=none:fontsize=58:fontcolor=white:` +
            `x=${recipe.position === 'lower' ? '76' : '(w-text_w)/2'}:` +
            `y=${recipe.position === 'lower' ? 'h-text_h-48' : '(h-text_h)/2'}:alpha='${alpha}'`;
    });
}

async function renderFiller(binary, recipe, { work, font, signal }) {
    const texts = recipe.texts.map(formattedText);
    const background = recipe.image ? 'background.ppm' : 'preset.ppm';
    await Promise.all([
        recipe.image ? fs.copyFile(recipe.image.file, path.join(work, background)) : fs.writeFile(path.join(work, background), preset(recipe.look)),
        fs.copyFile(font, path.join(work, 'font.ttf')),
        ...texts.map((text, i) => fs.writeFile(path.join(work, `text-${i}.txt`), text)),
        mixAudio(recipe, signal).then(pcm => fs.writeFile(path.join(work, 'audio.pcm'), pcm)),
    ]);
    const video = [
        ...(recipe.image ? ['drawbox=t=fill:c=black@0.58'] : []),
        ...textFilters(recipe), 'format=yuv420p',
    ].join(',');
    await runFfmpeg(binary, [
        '-filter_threads', '2', '-protocol_whitelist', 'file', '-framerate', '30',
        '-loop', '1', '-f', 'image2', '-c:v', 'ppm', '-i', background,
        '-protocol_whitelist', 'file', '-f', 's16le', '-ar', String(RATE), '-ac', '2', '-i', 'audio.pcm',
        '-t', String(recipe.duration / 1000), '-map', '0:v:0', '-map', '1:a:0', '-vf', video,
        '-c:v', 'libx264', '-preset', 'veryfast', '-threads:v', '2', '-b:v', '3M', '-maxrate', '4M', '-bufsize', '8M',
        '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', '-fs', String(MAX_FILE), 'clip.mp4',
    ], { cwd: work, signal });
    const output = path.join(work, 'clip.mp4');
    const stat = await fs.lstat(output);
    if (!stat.isFile() || stat.size === 0 || stat.size >= MAX_FILE) throw failure('FILLER_OUTPUT_LIMIT', 503);
    const progress = await runFfmpeg(binary, [
        '-xerror', '-threads', '1', '-protocol_whitelist', 'file', '-f', 'mov', '-i', 'clip.mp4',
        '-map', '0:v:0', '-map', '0:a:0', '-progress', 'pipe:1', '-f', 'null', '-',
    ], { cwd: work, signal, capture: true });
    const final = progress.trim().split('progress=continue').at(-1);
    const frames = Number(final.match(/^frame=(\d+)$/m)?.[1]);
    const duration = Number(final.match(/^out_time_us=(\d+)$/m)?.[1]);
    if (!final.endsWith('progress=end') || frames !== recipe.duration * 30 / 1000 ||
        !Number.isFinite(duration) || Math.abs(duration - recipe.duration * 1000) > 40000) {
        throw failure('FILLER_INVALID_OUTPUT', 503);
    }
    return output;
}

module.exports = { UUID, MAX_AUDIO_MS, MAX_FILE, RATE, WIDTH, HEIGHT, BYTES_PER_FRAME,
    failure, audioTimeline, recipeFrom, mixAudio, runFfmpeg, renderFiller };
