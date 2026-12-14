const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const { Transform, pipeline } = require('node:stream');
const { promisify } = require('node:util');
const axios = require('axios');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { failure, MAX_AUDIO_MS, UUID } = require('./filler-render');
const { AUDIO_INPUT_MAX, IMAGE_INPUT_MAX } = require('./filler-generator');

const transfer = promisify(pipeline);
const key = value => typeof value === 'string' && /^\d{1,20}$/.test(value);
const label = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 100) : '';

function plexMusic(db, id, deadline = 30000, scopedToken) {
    if (typeof id !== 'string' || !/^[a-z0-9-]{1,80}$/i.test(id)) throw failure('FILLER_PLEX_CONNECTION', 404);
    const connection = db.getSourceConnection(id);
    let url;
    try { url = new URL(connection?.uri); } catch { throw failure('FILLER_PLEX_CONNECTION', 404); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.search || url.hash || url.pathname !== '/' || !connection.accessToken) throw failure('FILLER_PLEX_CONNECTION', 404);
    const signal = AbortSignal.timeout(deadline);
    const check = () => {
        const latest = db.getSourceConnection(id);
        if (!latest || latest._sourceAccessId !== connection._sourceAccessId || latest.uri !== connection.uri ||
            latest.accessToken !== connection.accessToken) throw failure('FILLER_PLEX_CONNECTION', 409);
    };
    const get = async (endpoint, config = {}) => {
        check();
        let response;
        try {
            response = await axios.get(new URL(endpoint, url.origin).href, {
                headers: { Accept: 'application/json', 'X-Plex-Token': scopedToken ?? connection.accessToken },
                timeout: 10000, maxRedirects: 0, maxContentLength: 1024 * 1024, proxy: false, ...config,
                signal: config.signal ? AbortSignal.any([signal, config.signal]) : signal,
            });
        } catch (error) {
            error.response?.data?.destroy?.();
            throw failure('FILLER_PLEX_UNAVAILABLE', 502);
        }
        try { check(); } catch (error) { response.data?.destroy?.(); throw error; }
        return response.data;
    };
    return { get, signal, check };
}

function fillerGeneratorRouter({ generator, plexServerDB, fillerDB }) {
    const router = express.Router();
    const limit = rateLimit({ windowMs: 60000, max: 30, message: { error: 'FILLER_REQUEST_LIMIT' } });
    const json = express.json({ limit: '16kb' });
    const raw = {
        audio: express.raw({ type: () => true, limit: AUDIO_INPUT_MAX, inflate: false }),
        image: express.raw({ type: () => true, limit: IMAGE_INPUT_MAX, inflate: false }),
    };
    const handle = run => (req, res, next) => Promise.resolve().then(() => run(req, res, next)).catch(next);
    router.use((req, res, next) => {
        res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        if (!generator) return res.status(503).json({ error: 'FILLER_GENERATOR_UNAVAILABLE' });
        next();
    });

    router.get('/plex', handle((req, res) => res.json(plexServerDB.getMusicConnections()
        .map(connection => ({ id: connection.id, name: label(connection.name) })))));
    let searching = 0;
    router.get('/plex/:connection/search', limit, handle(async (req, res) => {
        if (searching >= 2) throw failure('FILLER_INPUT_BUSY', 429);
        searching++;
        try {
            const query = typeof req.query.title === 'string' && req.query.title.trim();
            if (!query || query.length > 100) throw failure('FILLER_PLEX_QUERY');
            const plex = plexMusic(plexServerDB, req.params.connection);
            const container = (await plex.get('/library/sections'))?.MediaContainer;
            const sections = container?.Directory;
            if (!container || (sections != null && !Array.isArray(sections))) throw failure('FILLER_PLEX_UNAVAILABLE', 502);
            const music = (sections ?? []).filter(section => section?.type === 'artist' && key(String(section.key)));
            if (!music.length) throw failure('FILLER_PLEX_NO_MUSIC_LIBRARY', 422);
            const result = [];
            let unavailable = false;
            for (const section of music.slice(0, 8)) {
                const params = new URLSearchParams({ type: '10', title: query, 'X-Plex-Container-Start': '0',
                    'X-Plex-Container-Size': '25' });
                let list;
                try {
                    list = (await plex.get(`/library/sections/${section.key}/all?${params}`))?.MediaContainer?.Metadata;
                } catch (error) {
                    if (error.code !== 'FILLER_PLEX_UNAVAILABLE') throw error;
                    unavailable = true;
                    continue;
                }
                if (!Array.isArray(list)) continue;
                for (const item of list.slice(0, 25)) {
                    if (item?.type !== 'track' || !key(String(item.ratingKey))) continue;
                    result.push({ id: String(item.ratingKey), title: label(item.title), artist: label(item.grandparentTitle),
                        duration: Number.isSafeInteger(item.duration) ? item.duration : null });
                }
            }
            if (!result.length && unavailable) throw failure('FILLER_PLEX_UNAVAILABLE', 502);
            res.json(result.slice(0, 50));
        } finally {
            searching--;
        }
    }));

    router.post('/plex/:connection/:track', limit, handle(async (req, res) => {
        if (!key(req.params.track)) throw failure('FILLER_INVALID_INPUT');
        const item = await generator.withInput('audio', 'Plex track', async file => {
            const plex = plexMusic(plexServerDB, req.params.connection, 120000);
            const meta = (await plex.get(`/library/metadata/${req.params.track}`))?.MediaContainer?.Metadata?.[0];
            if (meta?.type !== 'track' || String(meta.ratingKey) !== req.params.track ||
                !Number.isSafeInteger(meta.duration) || !Array.isArray(meta.Media)) throw failure('FILLER_PLEX_TRACK_UNSUPPORTED', 422);
            if (meta.duration > MAX_AUDIO_MS || meta.duration < 250) throw failure('FILLER_INVALID_AUDIO_DURATION', 422);
            const parts = meta.Media.filter(media => media?.Part?.length === 1).map(media => media.Part[0]).filter(part =>
                typeof part?.key === 'string' && /^\/library\/parts\/[a-z0-9_./~-]{1,1024}$/i.test(part.key) &&
                !part.key.split('/').some(segment => segment === '..' || segment === '.'));
            if (!parts.length) throw failure('FILLER_PLEX_TRACK_UNSUPPORTED', 422);
            const part = parts.find(part => !Number.isFinite(Number(part.size)) || Number(part.size) <= AUDIO_INPUT_MAX);
            if (!part) throw failure('FILLER_INPUT_TOO_LARGE', 413);
            // Metadata has a smaller Axios cap; the file transfer below enforces its own byte limit.
            const stream = await plex.get(part.key, { responseType: 'stream', decompress: false, maxContentLength: -1 });
            let size = 0;
            await transfer(stream, new Transform({
                transform(chunk, encoding, done) {
                    size += chunk.length;
                    if (size > AUDIO_INPUT_MAX) return done(failure('FILLER_INPUT_TOO_LARGE', 413));
                    done(null, chunk);
                },
            }), createWriteStream(file, { flags: 'wx', mode: 0o600 })).catch(error => {
                throw error.code === 'FILLER_INPUT_TOO_LARGE' ? error : failure('FILLER_PLEX_UNAVAILABLE', 502);
            });
            plex.check();
            return { label: label(meta.title) };
        });
        res.status(201).json(item);
    }));

    let uploading = false;
    router.post('/inputs/:kind', limit, (req, res, next) => {
        if (uploading) return res.status(429).json({ error: 'FILLER_INPUT_BUSY' });
        if (!['image', 'audio'].includes(req.params.kind)) return res.status(404).end();
        uploading = true;
        const oldTimeout = req.socket.timeout;
        req.setTimeout(30000);
        const deadline = setTimeout(() => req.destroy(), req.params.kind === 'audio' ? 120000 : 45000);
        const release = () => {
            clearTimeout(deadline);
            req.socket.setTimeout(oldTimeout || 0);
            uploading = false;
            res.removeListener('finish', release);
            res.removeListener('close', release);
        };
        res.once('finish', release);
        res.once('close', release);
        raw[req.params.kind](req, res, next);
    }, handle(async (req, res) => {
        if (!Buffer.isBuffer(req.body) || !req.body.length) throw failure('FILLER_INVALID_INPUT');
        let name;
        try { name = label(decodeURIComponent(req.get('X-Filler-Name') || '')); } catch { throw failure('FILLER_INVALID_INPUT'); }
        const item = await generator.withInput(req.params.kind, name, async file => {
            await fs.writeFile(file, req.body, { flag: 'wx', mode: 0o600 });
            req.body = undefined;
            return { type: (req.get('Content-Type') || '').split(';')[0] };
        });
        res.status(201).json(item);
    }));
    router.get('/inputs/:id', handle(async (req, res, next) => {
        await generator.ready();
        const item = generator.getInput(req.params.id);
        res.type(item.kind === 'audio' ? 'audio/wav' : 'application/octet-stream');
        res.sendFile(item.file, { cacheControl: false, dotfiles: 'allow' }, error => { if (error) next(error); });
    }));
    router.delete('/inputs/:id', limit, handle(async (req, res) => {
        await generator.discardInput(req.params.id);
        res.status(204).end();
    }));
    router.post('/preview', limit, json, handle(async (req, res) => {
        const controller = new AbortController();
        const close = () => controller.abort();
        res.once('close', close);
        try {
            const audio = await generator.preview(req.body, controller.signal);
            if (!res.destroyed) res.type('audio/wav').send(audio);
        } finally {
            res.removeListener('close', close);
        }
    }));
    router.get('/jobs', handle(async (req, res) => res.json(await generator.list())));
    router.post('/jobs/:id', limit, json, handle(async (req, res) => res.status(202).json(await generator.create(req.params.id, req.body))));
    router.delete('/jobs/:id', limit, handle(async (req, res) => res.json(await generator.cancel(req.params.id))));
    router.get('/clips/:id', handle(async (req, res, next) => {
        const { file } = await generator.asset(req.params.id);
        res.type('video/mp4').sendFile(file, { cacheControl: false, dotfiles: 'allow' }, error => { if (error) next(error); });
    }));
    router.get('/clips/:id/usage', limit, handle(async (req, res) => {
        res.json(await generator.reviewClipDeletion(req.params.id, fillerDB));
    }));
    router.delete('/clips/:id', limit, handle(async (req, res) => {
        const revision = req.get('X-Filler-Usage-Revision');
        if (!/^[a-f0-9]{64}$/.test(revision ?? '')) throw failure('FILLER_CONFIRM_DELETE', 409);
        await generator.reviewClipDeletion(req.params.id, fillerDB, revision);
        res.status(204).end();
    }));
    router.put('/clips/:id/lists/:list', limit, handle(async (req, res) => {
        if (!UUID.test(req.params.list)) throw failure('FILLER_LIST_NOT_FOUND', 404);
        await generator.ready();
        const attached = await generator.serialize(async () => {
            const { record } = await generator.asset(req.params.id);
            return fillerDB.attachGeneratedClip(req.params.list, record);
        });
        if (!attached) throw failure('FILLER_LIST_NOT_FOUND', 404);
        res.status(204).end();
    }));
    router.use((error, req, res, next) => {
        if (res.headersSent) return next(error);
        const known = typeof error.code === 'string' && error.code.startsWith('FILLER_');
        const parser = error.type && [400, 413, 415].includes(error.status);
        res.status(known || parser ? error.status : 500).json({
            error: known ? error.code : error.status === 413 ? 'FILLER_INPUT_TOO_LARGE' :
                parser ? 'FILLER_INVALID_INPUT' : 'FILLER_STORAGE_UNAVAILABLE',
        });
    });
    return router;
}

module.exports = fillerGeneratorRouter;
module.exports.plexMusic = plexMusic;
