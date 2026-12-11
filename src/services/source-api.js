const express = require('express');
const rateLimit = require('express-rate-limit');
const airingClock = require('./source-airing-clock');
const cache = require('../channel-cache');
const { randomUUID } = require('crypto');

const MAX_BODY = 1024 * 1024;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const REVISION = /^(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const failure = code => Object.assign(new Error(code), { code });
const fields = (value, allowed) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).some(key => !allowed.includes(key))) throw failure('SOURCE_INVALID_REQUEST');
};
const pick = (value, keys) => Object.fromEntries(keys.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
const safeCode = code => typeof code === 'string' && /^(?:SOURCE|GENERATION|RECIPE|CHANNEL)_[A-Z_]{1,50}$/.test(code)
    ? code : 'SOURCE_OPERATION_FAILED';
const identity = snapshot => pick(snapshot, ['id', 'revision', 'instance']);
const timestamp = value => {
    const time = typeof value === 'string' ? Date.parse(value) : value;
    return Number.isSafeInteger(time) && Number.isFinite(new Date(time).getTime()) ? time : null;
};
const times = (value, keys) => Object.fromEntries(keys.map(key => [key, timestamp(value[key])]));

function recipeInput(recipe) {
    fields(recipe, ['version', 'revision', 'seed', 'timeZone', 'mode', 'mix', 'paddingMs', 'sources', 'slots']);
    if (!Array.isArray(recipe.sources) || recipe.sources.length > 32) throw failure('RECIPE_INVALID');
    for (const source of recipe.sources) {
        fields(source, ['id', 'order', 'exhausted', 'weight', 'seasons', 'includeSpecials']);
        if (!UUID.test(source.id)) throw failure('RECIPE_INVALID');
    }
    if (recipe.slots !== undefined) {
        if (!Array.isArray(recipe.slots) || recipe.slots.length > 256 ||
            !['time-slots', 'random-slots'].includes(recipe.mode)) throw failure('RECIPE_INVALID');
        for (const slot of recipe.slots) {
            fields(slot, recipe.mode === 'time-slots' ? ['minute', 'sources'] : ['durationMs', 'weight', 'sources']);
        }
    }
    return recipe;
}

function status(snapshot, services) {
    const channel = snapshot.channel, state = channel._sourceAutomation;
    if (channel._followedSources && channel._followedSources.version !== 1 ||
        state && (state.version !== 1 || typeof state.enabled !== 'boolean')) throw failure('SOURCE_INVALID_STATE');
    const sources = channel._followedSources && channel._followedSources.sources || [];
    if (!Array.isArray(sources) || sources.length > 32) throw failure('SOURCE_INVALID_STATE');
    const active = state && state.active, pending = state && state.pending, recipe = state && state.recipe;
    const sourceStatuses = sources.map(source => {
        const cursor = state && state.airedState && state.airedState.sources[source.id];
        const seen = new Set(cursor && cursor.seen || []);
        const schedule = source.checkSchedule;
        return {
            ...pick(source, ['id', 'revision', 'connectionId', 'kind', 'key', 'mediaType', 'excludeSpecials', 'label',
                'order', 'refreshMinutes', 'paused', 'initialized']),
            ...times(source, ['lastAttempt', 'lastSuccess']),
            lastError: source.lastError ? safeCode(source.lastError) : null,
            inRecipe: Boolean(recipe && recipe.sources.some(policy => policy.id === source.id)),
            nextCheckAt: !source.paused && schedule && schedule.revision === source.revision ? timestamp(schedule.nextAttempt) : null,
            checking: services.followedSources.inFlight.has(`${snapshot.id}:${source.id}`),
            counts: { imported: source.imported.length, queued: source.queue.length,
                unaired: source.queue.reduce((total, item) => total + !seen.has(item.id), 0),
                seeded: (source.seeded || []).length, catalog: (source.catalog || []).length },
        };
    });
    const recipeView = recipe ? {
        ...pick(recipe, ['version', 'revision', 'seed', 'timeZone', 'mode', 'mix', 'paddingMs']),
        sources: recipe.sources.map(source => pick(source, ['id', 'order', 'exhausted', 'weight', 'seasons', 'includeSpecials'])),
        ...(recipe.slots ? { slots: recipe.slots.map(slot => pick(slot, recipe.mode === 'time-slots' ?
            ['minute', 'sources'] : ['durationMs', 'weight', 'sources'])) } : {}),
    } : null;
    return { ...identity(snapshot), number: channel.number, sources: sourceStatuses, automation: {
        configured: Boolean(state), enabled: Boolean(state && state.enabled), recipe: recipeView,
        waitingForSources: Boolean(state && state.enabled && recipe &&
            recipe.sources.some(policy => !sources.some(source => source.id === policy.id && source.initialized))),
        preparing: services.generations.preparing.has(String(channel.number)),
        horizonDays: state && state.horizonDays || null,
        airedRevision: state && state.airedRevision || null,
        lastError: state && state.lastError ? { code: safeCode(state.lastError.code), attemptedAt: timestamp(state.lastError.attemptedAt) } : null,
        active: active ? { ...pick(active, ['id', 'accounting', 'clockIndex', 'exhausted', 'detached']),
            ...times(active, ['startedAt', 'end']),
            entries: active.entries.length, completed: active.completed.length } : null,
        pending: pending ? { ...pick(pending, ['id', 'waitingForResume', 'needsRegeneration']),
            ...times(pending, ['notBefore', 'start', 'createdAt']),
            ready: Boolean(pending.candidate && pending.programs) } : null,
        background: state && state.background ? {
            failures: state.background.failures,
            ...times(state.background, ['nextAttempt', 'lastAttempt', 'lastSuccess']),
            lastError: state.background.lastError ? safeCode(state.background.lastError) : null,
        } : null,
    } };
}

function editorConfiguration(channelService, services, edits, expected) {
    if (!services.followedSources || !services.generations) throw failure('SOURCE_API_DISABLED');
    fields(edits, ['add', 'pause', 'recipe', 'enabled', 'horizonDays']);
    if (Buffer.byteLength(JSON.stringify(edits)) > MAX_BODY) throw failure('SOURCE_STORAGE_LIMIT');
    if (!Array.isArray(edits.add) || edits.add.length > 32 ||
        !Array.isArray(edits.pause) || edits.pause.length > 32) throw failure('SOURCE_INVALID_REQUEST');
    const hasRecipe = Object.prototype.hasOwnProperty.call(edits, 'recipe');
    if (hasRecipe) recipeInput(edits.recipe);
    if (!hasRecipe && ['enabled', 'horizonDays'].some(key => edits[key] !== undefined)) throw failure('SOURCE_INVALID_REQUEST');
    return async (channel, oldNumber) => {
        // Runs inside saveChannel's existing lock. Never nest recovery.run.
        const current = await channelService.channelDB.getChannel(oldNumber);
        const identity = { ...channelService.recovery.identity(current), instance: channelService.recovery.instance };
        if (['id', 'revision', 'instance'].some(key => expected[key] !== identity[key])) throw failure('SOURCE_CONFLICT');
        const recovered = !current && expected.recoveryId
            ? await channelService.recovery.deletedChannelState(expected.recoveryId) : null;
        const authoritative = current ? JSON.parse(JSON.stringify(current)) : recovered || { ...channel };
        // New channels cannot import server-owned state from their payload.
        if (!current && !recovered) { delete authoritative._followedSources; delete authoritative._sourceAutomation; }
        if (current) airingClock.settle(authoritative, channelService.recovery.now(), cache.getPlaybackLease(oldNumber));
        if (airingClock.ownsPrograms(authoritative) && !airingClock.ownsPrograms({
            ...channel, _channelId: authoritative._channelId, _sourceAutomation: authoritative._sourceAutomation,
        })) {
            authoritative._sourceAutomation.active.detached = true;
            authoritative._sourceAutomation.airedRevision = randomUUID();
        }
        authoritative._followedSources = await services.followedSources.editorState(authoritative, edits);
        if (hasRecipe) {
            authoritative._sourceAutomation = await services.generations.configurationState({
                ...authoritative, onDemand: channel.onDemand,
            }, edits.recipe, { expected: {
                id: identity.id || 'new-channel', revision: identity.revision || 'new-revision', instance: identity.instance,
            }, enabled: edits.enabled, horizonDays: edits.horizonDays, saveDisabledRecipe: true });
        } else if (edits.add.length) throw failure('GENERATION_INVALID_RECIPE');
        return { sourceState: authoritative._followedSources,
            ...(authoritative._sourceAutomation ? { automationState: authoritative._sourceAutomation } : {}) };
    };
}

function sourceRouter({ channelService, followedSources, generations } = {}) {
    const router = express.Router();
    const services = { followedSources, generations };
    router.use((req, res, next) => {
        res.set('Cache-Control', 'no-store');
        if (!channelService || !channelService.recovery || !followedSources || !generations) {
            return res.status(503).json({ error: 'SOURCE_API_DISABLED' });
        }
        next();
    });
    router.use(express.json({ limit: MAX_BODY }));
    router.use((req, res, next) => {
        if (!['GET', 'HEAD'].includes(req.method)) {
            if (!req.is('application/json')) return res.status(415).json({ error: 'SOURCE_JSON_REQUIRED' });
            let bytes;
            try { bytes = Buffer.byteLength(JSON.stringify(req.body) || ''); }
            catch { return res.status(400).json({ error: 'SOURCE_INVALID_REQUEST' }); }
            if (bytes > MAX_BODY) {
                return res.status(413).json({ error: 'SOURCE_REQUEST_TOO_LARGE' });
            }
        }
        next();
    });
    const mutations = rateLimit({ windowMs: 60000, max: 30, standardHeaders: true, legacyHeaders: false,
        message: { error: 'SOURCE_RATE_LIMITED' } });
    router.use((req, res, next) => ['GET', 'HEAD'].includes(req.method) ? next() : mutations(req, res, next));

    router.param('number', (req, res, next, value) => {
        if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
            return res.status(400).json({ error: 'INVALID_CHANNEL_NUMBER' });
        }
        req.channelNumber = Number(value);
        next();
    });
    router.param('sourceId', (req, res, next, value) => {
        if (!UUID.test(value)) return res.status(400).json({ error: 'SOURCE_INVALID_REQUEST' });
        next();
    });
    const handle = action => (req, res, next) => Promise.resolve().then(() => action(req, res)).catch(next);
    const snapshotFor = async (req, allowed) => {
        if (allowed) {
            fields(req.body, ['expected', ...allowed]);
            const expected = req.body.expected;
            if (!expected || !['id', 'revision', 'instance'].every(key => typeof expected[key] === 'string') ||
                !REVISION.test(expected.id) || !REVISION.test(expected.revision) || !UUID.test(expected.instance)) {
                throw failure('SOURCE_REVISION_REQUIRED');
            }
        }
        const snapshot = await channelService.recovery.snapshot(req.channelNumber);
        if (!snapshot.channel) throw failure('SOURCE_NOT_FOUND');
        if (allowed && Object.entries(identity(snapshot)).some(([key, value]) => value !== req.body.expected[key])) {
            throw failure('SOURCE_CONFLICT');
        }
        return snapshot;
    };

    router.get('/:number', handle(async (req, res) => {
        res.json(status(await snapshotFor(req), services));
    }));
    router.post('/:number', handle(async (req, res) => {
        await snapshotFor(req, ['source']);
        if (!req.body.source || typeof req.body.source.key !== 'string' && !Number.isSafeInteger(req.body.source.key)) {
            throw failure('SOURCE_INVALID_CONFIG');
        }
        const sourceId = await followedSources.follow(req.channelNumber, req.body.source, req.body.expected);
        res.location(`${req.baseUrl}/${req.params.number}`).status(201).json({ sourceId });
    }));
    router.put('/:number/:sourceId/pause', handle(async (req, res) => {
        await snapshotFor(req, ['paused']);
        await followedSources.setPaused(req.channelNumber, req.params.sourceId, req.body.paused, req.body.expected);
        res.json({ sourceId: req.params.sourceId, saved: true });
    }));
    router.post('/:number/:sourceId/check', handle(async (req, res) => {
        await snapshotFor(req, []);
        res.json(await followedSources.check(req.channelNumber, req.params.sourceId, req.body.expected));
    }));
    router.put('/:number/recipe', handle(async (req, res) => {
        const snapshot = await snapshotFor(req, ['recipe', 'enabled', 'horizonDays']);
        const { enabled = true, horizonDays = snapshot.channel._sourceAutomation?.horizonDays || 3 } = req.body;
        if (enabled !== false) recipeInput(req.body.recipe);
        await generations.configure(req.channelNumber, req.body.recipe, { expected: req.body.expected, enabled, horizonDays });
        res.json({ saved: true });
    }));
    router.use((error, req, res, next) => {
        if (res.headersSent) return next(error);
        if (error.type === 'entity.too.large') return res.status(413).json({ error: 'SOURCE_REQUEST_TOO_LARGE' });
        if (error instanceof SyntaxError && error.status === 400) return res.status(400).json({ error: 'SOURCE_INVALID_REQUEST' });
        const code = error.code;
        let http = 500;
        if (['SOURCE_INVALID_REQUEST', 'SOURCE_INVALID_CONFIG', 'SOURCE_REVISION_REQUIRED', 'RECIPE_INVALID', 'RECIPE_CALENDAR',
            'GENERATION_INVALID_RECIPE', 'GENERATION_REVISION_REQUIRED', 'GENERATION_DISABLE_BREAKS_FIRST',
            'GENERATION_INVALID_CHANNEL_TYPE', 'INVALID_CHANNEL_NUMBER'].includes(code)) http = 400;
        else if (['SOURCE_NOT_FOUND', 'ENOENT'].includes(code)) http = 404;
        else if (['SOURCE_CONFLICT', 'CHANNEL_CONFLICT', 'SOURCE_ALREADY_FOLLOWED', 'SOURCE_PAUSED',
            'GENERATION_SOURCE_NOT_READY', 'GENERATION_STALE', 'GENERATION_DISABLED'].includes(code)) http = 409;
        else if (['SOURCE_AUTHORIZATION', 'SOURCE_CONNECTION_CHANGED', 'GENERATION_AUTHORIZATION'].includes(code)) http = 403;
        else if (['SOURCE_BUSY', 'GENERATION_BUSY'].includes(code)) { http = 429; res.set('Retry-After', '5'); }
        else if (['SOURCE_STORAGE_LIMIT', 'GENERATION_STORAGE_LIMIT', 'RECIPE_LIMIT'].includes(code)) http = 413;
        else if (['SOURCE_INVALID_RESPONSE', 'SOURCE_INCOMPLETE_SCAN', 'SOURCE_SCAN_FAILED', 'SOURCE_SCAN_LIMIT',
            'SOURCE_METADATA_CHANGED', 'SOURCE_UNSUPPORTED_MEDIA'].includes(code)) http = 502;
        else if (['SOURCE_UNAVAILABLE', 'SOURCE_RUNTIME_STOPPING'].includes(code)) http = 503;
        res.status(http).json({ error: http === 500 ? 'SOURCE_OPERATION_FAILED' : safeCode(code) });
    });
    return router;
}

module.exports = { sourceRouter, editorConfiguration };
