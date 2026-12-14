const fs = require('node:fs/promises');
const { createReadStream, createWriteStream } = require('node:fs');
const { pipeline } = require('node:stream/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { forgetGeneratedClip } = require('../channel-cache');
const { UUID, MAX_AUDIO_MS, MAX_FILE, RATE, WIDTH, HEIGHT, BYTES_PER_FRAME,
    failure, recipeFrom, mixAudio, runFfmpeg, renderFiller } = require('./filler-render');

const IMAGE_INPUT_MAX = 8 * 1024 * 1024;
const AUDIO_INPUT_MAX = 64 * 1024 * 1024;
const LIBRARY_MAX = 512 * 1024 * 1024;
const INPUT_MAX_COUNT = 16;
const INPUT_TTL = 60 * 60 * 1000;
const SAVED_STATES = new Set(['queued', 'rendering', 'ready', 'canceled', 'failed', 'deleting']);

async function writeRecord(folder, id, value) {
    const temporary = path.join(folder, `${id}.next`);
    try {
        await fs.writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
        await fs.rename(temporary, path.join(folder, `${id}.json`));
    } finally {
        await fs.rm(temporary, { force: true });
    }
}

async function directory(folder) {
    await fs.mkdir(folder, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    if (!(await fs.lstat(folder)).isDirectory()) throw failure('FILLER_STORAGE_UNAVAILABLE', 503);
}

function waveHeader(size) {
    const header = Buffer.alloc(44);
    header.write('RIFF');
    header.writeUInt32LE(size + 36, 4);
    header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(2, 22);
    header.writeUInt32LE(RATE, 24);
    header.writeUInt32LE(RATE * BYTES_PER_FRAME, 28);
    header.writeUInt16LE(BYTES_PER_FRAME, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(size, 40);
    return header;
}

async function* waveWithPeaks(file, size, peaks) {
    yield waveHeader(size);
    const frames = size / BYTES_PER_FRAME;
    let frame = 0, bin = 0, end = Math.floor(frames / peaks.length);
    for await (const chunk of createReadStream(file)) {
        for (let i = 0; i < chunk.length; i += BYTES_PER_FRAME, frame++) {
            if (frame === end) end = Math.floor(frames * (++bin + 1) / peaks.length);
            peaks[bin] = Math.max(peaks[bin], Math.abs(chunk.readInt16LE(i)), Math.abs(chunk.readInt16LE(i + 2)));
        }
        yield chunk;
    }
}

class FillerGenerator {
    constructor({ root, font, binary, render = renderFiller }) {
        this.root = root;
        this.font = font;
        this.binary = binary;
        this.render = render;
        this.jobs = new Map();
        this.inputs = new Map();
        this.working = null;
        this.preparing = false;
        this.mixing = false;
        this.previewRecipe = null;
        this.writes = Promise.resolve();
        this.closing = false;
    }

    async init() {
        const root = await fs.realpath(this.root);
        this.assets = path.join(root, 'generated-filler');
        this.scratch = path.join(root, 'generated-filler-work');
        await directory(this.assets);
        await directory(this.scratch);
        for (const entry of await fs.readdir(this.scratch, { withFileTypes: true })) {
            const id = entry.name.replace(/^(job|input)-/, '');
            if (UUID.test(id) && entry.isDirectory()) await fs.rm(path.join(this.scratch, entry.name), { recursive: true, force: true });
        }
        for (const filename of await fs.readdir(this.assets)) {
            const id = filename.slice(0, -5);
            if (filename.endsWith('.next') && UUID.test(id)) await fs.rm(path.join(this.assets, filename), { force: true });
            if (!filename.endsWith('.json') || !UUID.test(id)) continue;
            const file = path.join(this.assets, filename), stat = await fs.lstat(file);
            if (!stat.isFile() || stat.size > 16384) continue;
            let record;
            try { record = JSON.parse(await fs.readFile(file, 'utf8')); } catch { continue; }
            if (record?.id !== id || !SAVED_STATES.has(record.state)) continue;
            if (record.state === 'deleting') {
                try { await this.removeClipFiles(id); continue; } catch { /* Allow retry if the file is in use. */ }
            }
            if (['queued', 'rendering'].includes(record.state)) {
                record.state = 'failed';
                record.error = 'FILLER_INTERRUPTED';
                await fs.rm(path.join(this.assets, `${id}.mp4`), { force: true });
                await writeRecord(this.assets, id, record);
            }
            this.jobs.set(id, { record });
        }
    }

    ready() {
        return this.initialization ??= this.init();
    }

    serialize(run) {
        const operation = this.writes.then(run);
        this.writes = operation.catch(() => {});
        return operation;
    }

    async persist(job, state, extra = {}) {
        const record = { ...job.record, ...extra, state };
        await writeRecord(this.assets, record.id, record);
        job.record = record;
    }

    async pruneInputs() {
        const pinned = new Set();
        for (const recipe of [this.previewRecipe, ...Array.from(this.jobs.values(), job => job.recipe)]) {
            if (!recipe) continue;
            if (recipe.image) pinned.add(recipe.image.id);
            recipe.segments.forEach(segment => pinned.add(segment.source.id));
        }
        for (const [id, input] of this.inputs) {
            if (pinned.has(id) || (!input.discarded && input.created + INPUT_TTL > Date.now())) continue;
            this.inputs.delete(id);
            await fs.rm(input.folder, { recursive: true, force: true });
        }
    }

    async withInput(kind, name, load) {
        await this.ready();
        if (this.closing || this.preparing) throw failure('FILLER_INPUT_BUSY', 429);
        this.preparing = true;
        let folder;
        try {
            await this.pruneInputs();
            if (this.inputs.size >= INPUT_MAX_COUNT) throw failure('FILLER_INPUT_LIMIT', 429);
            const id = randomUUID();
            folder = path.join(this.scratch, `input-${id}`);
            await directory(folder);
            const raw = path.join(folder, 'source');
            const { type, label } = await load(raw);
            const stats = await fs.lstat(raw);
            if (!stats.isFile() || stats.size <= 0) throw failure('FILLER_INVALID_INPUT');
            if (stats.size > (kind === 'image' ? IMAGE_INPUT_MAX : AUDIO_INPUT_MAX)) throw failure('FILLER_INPUT_TOO_LARGE', 413);
            const item = { id, folder, kind, name: String(label || name || 'Audio').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 100),
                created: Date.now() };
            const binary = this.binary(), run = args => runFfmpeg(binary, args, { cwd: folder, timeout: 30000 });
            if (kind === 'image') {
                const codec = new Map([['image/png', 'png'], ['image/jpeg', 'mjpeg'], ['image/webp', 'webp']]).get(type);
                if (!codec) throw failure('FILLER_INVALID_IMAGE');
                await run([
                    '-protocol_whitelist', 'file', '-threads', '1', '-max_pixels', '16000000',
                    '-f', 'image2', '-c:v', codec, '-i', 'source',
                    '-filter_threads', '1', '-frames:v', '1',
                    '-vf', `scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=increase,crop=${WIDTH}:${HEIGHT}`,
                    '-c:v', 'ppm', '-f', 'image2', '-update', '1', 'background.ppm',
                ]);
                item.file = path.join(folder, 'background.ppm');
            } else {
                await run([
                    '-protocol_whitelist', 'file', '-format_whitelist', 'wav,mp3,flac,ogg,aac,mov,matroska,webm',
                    '-threads', '1', '-i', 'source', '-map', '0:a:0', '-vn', '-sn', '-dn',
                    '-t', String(MAX_AUDIO_MS / 1000 + .02), '-ac', '2', '-ar', String(RATE), '-c:a', 'pcm_s16le', '-f', 's16le', 'decoded.pcm',
                ]);
                const decoded = path.join(folder, 'decoded.pcm');
                const { size } = await fs.stat(decoded);
                item.duration = Math.floor(size * 1000 / (RATE * BYTES_PER_FRAME));
                if (item.duration < 250 || size > MAX_AUDIO_MS * (RATE * BYTES_PER_FRAME / 1000)) {
                    throw failure('FILLER_INVALID_AUDIO_DURATION');
                }
                const peaks = new Array(120).fill(0);
                item.file = path.join(folder, 'audio.wav');
                item.offset = 44;
                await pipeline(waveWithPeaks(decoded, size, peaks), createWriteStream(item.file, { flags: 'wx', mode: 0o600 }));
                const scale = Math.max(1, ...peaks);
                item.peaks = peaks.map(value => Math.round(value * 100 / scale));
                await fs.unlink(decoded);
            }
            await fs.unlink(raw);
            this.inputs.set(id, item);
            return { id, name: item.name, kind, duration: item.duration, peaks: item.peaks };
        } catch (error) {
            if (folder) await fs.rm(folder, { recursive: true, force: true });
            if (error.code === 'FILLER_ENCODING_FAILED') throw failure('FILLER_INVALID_MEDIA');
            throw error;
        } finally {
            this.preparing = false;
        }
    }

    getInput(id) {
        const input = this.inputs.get(id);
        if (!input || input.discarded || input.created + INPUT_TTL <= Date.now()) throw failure('FILLER_INPUT_UNAVAILABLE', 404);
        return input;
    }

    async discardInput(id) {
        await this.ready();
        const input = this.inputs.get(id);
        if (input) input.discarded = true;
        await this.pruneInputs();
    }

    async preview(body, signal) {
        await this.ready();
        if (this.closing || this.mixing) throw failure('FILLER_INPUT_BUSY', 429);
        this.mixing = true;
        try {
            this.previewRecipe = recipeFrom(body, inputId => this.getInput(inputId));
            const pcm = await mixAudio(this.previewRecipe, signal);
            return Buffer.concat([waveHeader(pcm.length), pcm]);
        } finally {
            this.previewRecipe = null;
            this.mixing = false;
        }
    }

    async create(id, body) {
        await this.ready();
        if (!UUID.test(id)) throw failure('FILLER_INVALID_JOB');
        return this.serialize(async () => {
            if (this.closing) throw failure('FILLER_QUEUE_BUSY', 503);
            if (this.jobs.has(id)) return this.jobs.get(id).record;
            let waiting = 0, reserved = 0;
            for (const { record } of this.jobs.values()) {
                if (record.state === 'queued') waiting++;
                if (['queued', 'rendering'].includes(record.state)) reserved += MAX_FILE;
                else if (record.state === 'ready') reserved += record.size;
            }
            if (waiting >= 4) throw failure('FILLER_QUEUE_BUSY', 429);
            if (this.jobs.size >= 4096 || reserved + MAX_FILE > LIBRARY_MAX) throw failure('FILLER_LIBRARY_FULL', 409);
            const recipe = recipeFrom(body, inputId => this.getInput(inputId));
            const job = { recipe, record: { id, name: recipe.name, texts: recipe.texts, duration: recipe.duration, created: Date.now() } };
            this.jobs.set(id, job);
            try { await this.persist(job, 'queued'); } catch (error) { this.jobs.delete(id); throw error; }
            this.startNext();
            return job.record;
        });
    }

    startNext() {
        if (this.working || this.closing) return;
        const next = [...this.jobs.values()].find(job => job.record.state === 'queued');
        if (!next) return;
        this.working = this.perform(next).catch(() => {}).finally(() => {
            this.working = null;
            this.startNext();
        });
    }

    async perform(job) {
        const { id } = job.record, work = path.join(this.scratch, `job-${id}`);
        const ctrl = new AbortController();
        job.controller = ctrl;
        try {
            await this.serialize(async () => {
                if (job.record.state !== 'queued') throw failure('FILLER_CANCELED', 409);
                await this.persist(job, 'rendering');
            });
            await directory(work);
            const file = await this.render(this.binary(), job.recipe, { work, font: this.font, signal: ctrl.signal });
            await this.serialize(async () => {
                if (ctrl.signal.aborted) throw failure('FILLER_CANCELED', 409);
                const { size } = await fs.stat(file);
                const target = path.join(this.assets, `${id}.mp4`);
                await fs.rename(file, target);
                try {
                    await this.persist(job, 'ready', { size });
                } catch (error) {
                    await fs.rm(target, { force: true });
                    throw error;
                }
            });
        } catch (error) {
            await this.serialize(async () => {
                if (job.record.state === 'canceled') return;
                try {
                    await this.persist(job, ctrl.signal.aborted ? 'canceled' : 'failed', {
                        error: error.code?.startsWith('FILLER_') ? error.code : 'FILLER_STORAGE_UNAVAILABLE',
                    });
                } catch {
                    job.record = { ...job.record, state: 'failed', error: 'FILLER_STORAGE_UNAVAILABLE' };
                }
            });
        } finally {
            delete job.recipe;
            delete job.controller;
            await fs.rm(work, { recursive: true, force: true });
        }
    }

    async cancel(id) {
        await this.ready();
        return this.serialize(async () => {
            const job = this.jobs.get(id);
            if (!job) throw failure('FILLER_JOB_NOT_FOUND', 404);
            if (job.record.state === 'queued') {
                job.controller?.abort();
                await this.persist(job, 'canceled');
                delete job.recipe;
            } else if (job.record.state === 'rendering') {
                job.controller.abort();
            } else if (job.record.state !== 'canceled') throw failure('FILLER_JOB_FINISHED', 409);
            return job.record;
        });
    }

    async list() {
        await this.ready();
        return [...this.jobs.values()].map(job => job.record).reverse();
    }

    async asset(id) {
        await this.ready();
        const record = this.jobs.get(id)?.record;
        if (record?.state !== 'ready') throw failure('FILLER_JOB_NOT_FOUND', 404);
        const file = path.join(this.assets, `${record.id}.mp4`);
        if (!(await fs.lstat(file).catch(() => null))?.isFile()) throw failure('FILLER_JOB_NOT_FOUND', 404);
        return { record, file };
    }

    async removeClipFiles(id) {
        await fs.rm(path.join(this.assets, `${id}.mp4`), { force: true });
        await fs.rm(path.join(this.assets, `${id}.json`), { force: true });
        this.jobs.delete(id);
    }

    async assertClipReferences(items) {
        if (!Array.isArray(items)) return;
        const ids = new Set();
        for (const item of items) {
            if (item?.generatedClipId !== undefined) ids.add(item.generatedClipId);
        }
        for (const id of ids) {
            try { await this.asset(id); }
            catch (error) {
                if (error.code !== 'FILLER_JOB_NOT_FOUND') throw error;
                const unavailable = failure('FILLER_CLIP_REMOVED', 409);
                unavailable.message = 'A generated clip is no longer available. Remove it from this draft and try again.';
                throw unavailable;
            }
        }
    }

    async reviewClipDeletion(id, fillerDB, revision) {
        await this.ready();
        return this.serialize(async () => {
            const job = this.jobs.get(id);
            if (!job || !['ready', 'deleting'].includes(job.record.state)) throw failure('FILLER_JOB_NOT_FOUND', 404);
            return fillerDB.withGeneratedClipUsage(id, async (usage, detach) => {
                const version = createHash('sha256').update(JSON.stringify([id, usage])).digest('hex');
                if (revision === undefined) return { ...usage, revision: version };
                if (revision !== version) throw failure('FILLER_USAGE_CHANGED', 409);
                await detach();
                forgetGeneratedClip(id);
                if (job.record.state !== 'deleting') await this.persist(job, 'deleting');
                await this.removeClipFiles(id);
            });
        });
    }

    async stop() {
        this.closing = true;
        for (const job of this.jobs.values()) job.controller?.abort();
        await this.working;
        await this.writes;
    }
}

module.exports = { FillerGenerator, IMAGE_INPUT_MAX, AUDIO_INPUT_MAX };
