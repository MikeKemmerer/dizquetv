const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Readable, addAbortSignal } = require('node:stream');

function generatedMusicCache(dir, { maxBytes = 512 * 1024 * 1024, maxEntries = 512,
    maxAge = 7 * 24 * 60 * 60 * 1000, now = Date.now } = {}) {
    const entries = new Map(), pending = new Map();
    const file = (key, suffix = '.audio') => path.join(dir, key + suffix);
    let bytes = 0, queue = Promise.resolve(), ready;

    async function drop(key) {
        try { await fs.rm(file(key), { force: true }); }
        catch { return false; }
        bytes -= entries.get(key).size;
        entries.delete(key);
        return true;
    }

    async function makeRoom(size = 0) {
        const oldest = [...entries].sort((a, b) => a[1].used - b[1].used);
        for (const [key, entry] of oldest) {
            if (now() - entry.saved >= maxAge || bytes + size > maxBytes ||
                entries.size + pending.size + Number(size > 0) > maxEntries) await drop(key);
        }
        return bytes + size <= maxBytes && entries.size + pending.size + Number(size > 0) <= maxEntries;
    }

    async function initialize() {
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        for (const item of await fs.readdir(dir, { withFileTypes: true })) {
            if (!item.isFile()) continue;
            const match = /^([a-f0-9]{64})\.(audio|partial)$/.exec(item.name);
            if (!match) continue;
            const [, key, kind] = match;
            if (kind === 'partial') { await fs.rm(file(key, '.partial'), { force: true }); continue; }
            const stat = await fs.stat(file(key));
            entries.set(key, { size: stat.size, saved: stat.mtimeMs, used: stat.mtimeMs });
            bytes += stat.size;
        }
        await makeRoom();
    }

    function reserve(key, size) {
        const result = queue.then(async () => {
            const entry = entries.get(key);
            if (entry && now() - entry.saved < maxAge) return null;
            if (pending.has(key) || !await makeRoom(size) || entries.has(key)) return null;
            const output = await fs.open(file(key, '.partial'), 'wx', 0o600);
            pending.set(key, size);
            bytes += size;
            return output;
        });
        queue = result.catch(() => {});
        return result.catch(() => null);
    }

    async function* copy(input, key, size, signal) {
        let output, received = 0, complete = false, writable = true;
        try {
            for await (const chunk of input) {
                if (!received) output = await reserve(key, size);
                received += chunk.length;
                if (output && writable && received <= size) {
                    try {
                        const { bytesWritten } = await output.write(chunk);
                        writable = bytesWritten === chunk.length;
                    } catch { writable = false; }
                }
                yield chunk;
            }
            // Only publish an exact, complete download; a channel change can abort at any byte.
            if (output && writable && !signal?.aborted && received === size) {
                try {
                    const saved = now();
                    await output.utimes(saved / 1000, saved / 1000);
                    await output.close();
                    signal?.throwIfAborted();
                    await fs.rename(file(key, '.partial'), file(key));
                    entries.set(key, { size, saved, used: saved });
                    complete = true;
                } catch { /* Playback is independent of the cache. */ }
            }
        } finally {
            if (output) {
                await output.close().catch(() => {});
                if (!complete) {
                    await fs.rm(file(key, '.partial'), { force: true }).catch(() => {});
                    bytes -= size;
                }
                pending.delete(key);
            }
        }
    }

    async function open(identity, size, load, signal, warm = false) {
        const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
        if (size > maxBytes || !maxEntries) return warm ? null : load();
        ready ??= initialize().then(() => true, () => false);
        if (!await ready) return warm ? null : load();
        signal?.throwIfAborted();
        const entry = entries.get(key);
        if (entry?.size === size && now() - entry.saved < maxAge) {
            try {
                const input = await fs.open(file(key), 'r');
                entry.used = now();
                if (warm) { await input.close(); return null; }
                return input.createReadStream({ signal });
            } catch { entry.saved = -Infinity; }
        }
        if (warm && pending.has(key)) return null;
        const input = await load();
        if (signal?.aborted) { input.destroy(); signal.throwIfAborted(); }
        const stream = Readable.from(copy(input, key, size, signal), { objectMode: false, signal });
        input.once('error', error => stream.destroy(error));
        if (signal) addAbortSignal(signal, input);
        stream.once('close', () => input.destroy());
        return stream;
    }

    return {
        open,
        async prefetch(identity, size, load, signal) {
            const input = await open(identity, size, load, signal, true);
            if (!input) return;
            let bytes = 0;
            for await (const chunk of input) {
                bytes += chunk.length;
                if (bytes > size) break;
            }
        },
    };
}

module.exports = { generatedMusicCache };
