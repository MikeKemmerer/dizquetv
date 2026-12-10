const { randomUUID } = require('crypto');
const { PlexSourceDiscovery, failure, identifier } = require('./plex-source-discovery');

const LIMITS = Object.freeze({ sources: 32, entries: 50000, bytes: 16 * 1024 * 1024, concurrent: 2 });
const clone = value => JSON.parse(JSON.stringify(value));
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const connectionId = value => typeof value === 'string' && /^[a-z0-9._-]{1,128}$/i.test(value);

function retrySchedule(previous, revision, now, successDelay, failed) {
    const old = previous && previous.revision === revision && Number.isInteger(previous.failures) ? previous.failures : 0;
    const failures = failed ? Math.min(7, Math.max(0, old) + 1) : 0;
    const delay = failed ? Math.min(3600000, 60000 * 2 ** (failures - 1)) : successDelay;
    return { revision, failures, nextAttempt: Math.min(Number.MAX_SAFE_INTEGER, now + delay) };
}

function stateFor(channel) {
    const state = channel._followedSources || { version: 1, sources: [] };
    if (state.version !== 1 || !Array.isArray(state.sources)) throw failure('SOURCE_INVALID_STATE');
    let entries = 0;
    for (const source of state.sources) {
        if (!source || !UUID.test(source.id) || !UUID.test(source.revision) ||
            !Array.isArray(source.imported) || !Array.isArray(source.queue)) throw failure('SOURCE_INVALID_STATE');
        entries += source.imported.length;
    }
    if (state.sources.length > LIMITS.sources || entries > LIMITS.entries ||
        Buffer.byteLength(JSON.stringify(state)) > LIMITS.bytes) throw failure('SOURCE_STORAGE_LIMIT');
    return state;
}

function configuration(value) {
    if (!value || typeof value !== 'object' || Object.keys(value).some(key =>
        !['connectionId', 'kind', 'key', 'mediaType', 'excludeSpecials', 'order', 'refreshMinutes', 'label'].includes(key))) {
        throw failure('SOURCE_INVALID_CONFIG');
    }
    const config = {
        connectionId: value.connectionId, kind: value.kind, key: String(value.key),
        mediaType: value.mediaType === undefined ? (value.kind === 'show' ? 'episode' : 'video') : value.mediaType,
        excludeSpecials: value.excludeSpecials === undefined ? false : value.excludeSpecials,
        order: value.order === undefined ? 'source' : value.order,
        refreshMinutes: value.refreshMinutes === undefined ? 1440 : value.refreshMinutes,
        ...(value.label !== undefined ? { label: value.label } : {}),
    };
    if (!connectionId(config.connectionId) || !['show', 'playlist', 'collection', 'library'].includes(config.kind) ||
        !identifier(config.key) || !['movie', 'episode', 'track', 'video'].includes(config.mediaType) ||
        (config.kind === 'show' && config.mediaType !== 'episode') ||
        (config.kind !== 'playlist' && config.mediaType === 'video') ||
        typeof config.excludeSpecials !== 'boolean' || !['source', 'episode'].includes(config.order) ||
        (config.order === 'episode' && config.mediaType !== 'episode') ||
        (config.kind === 'playlist' && config.order !== 'source') ||
        (config.label !== undefined && (typeof config.label !== 'string' || !config.label.trim() ||
            config.label.length > 256 || /[\u0000-\u001f]/.test(config.label))) ||
        !Number.isSafeInteger(config.refreshMinutes) || config.refreshMinutes <= 0 ||
        config.refreshMinutes > Math.floor(Number.MAX_SAFE_INTEGER / 60000)) throw failure('SOURCE_INVALID_CONFIG');
    return config;
}

function expectedRevision(expected) {
    if (!expected || !expected.id || !expected.revision || !expected.instance) throw failure('SOURCE_REVISION_REQUIRED');
}

function findSource(state, id) {
    const source = state.sources.find(item => item.id === id);
    if (!source) throw failure('SOURCE_NOT_FOUND');
    return source;
}

class FollowedSources {
    constructor({ channelService, resolveConnection, provider = new PlexSourceDiscovery(), now = Date.now }) {
        this.channels = channelService;
        this.resolveConnection = resolveConnection;
        this.provider = provider;
        this.now = now;
        this.inFlight = new Map();
    }

    async connection(id) {
        let connection;
        try { connection = await this.resolveConnection(id); }
        catch { throw failure('SOURCE_CONNECTION_CHANGED'); }
        if (!connection || connection._id !== id || !UUID.test(connection._sourceAccessId)) {
            throw failure('SOURCE_CONNECTION_CHANGED');
        }
        return connection;
    }

    async follow(number, value, expected) {
        expectedRevision(expected);
        const config = configuration(value);
        const connection = await this.connection(config.connectionId);
        const id = randomUUID();
        await this.channels.updateSourceState(number, channel => {
            const state = stateFor(channel);
            if (state.sources.some(source => Object.entries(config).every(([key, item]) => key === 'label' || source[key] === item))) {
                throw failure('SOURCE_ALREADY_FOLLOWED');
            }
            state.sources.push({
                ...config, id, revision: randomUUID(), accessId: connection._sourceAccessId,
                paused: false, initialized: false, machineIdentifier: null,
                imported: [], queue: [], seeded: [], catalog: [],
                lastAttempt: null, lastSuccess: null, lastError: null,
            });
            return stateFor({ _followedSources: state });
        }, expected);
        return id;
    }

    async setPaused(number, id, paused, expected) {
        expectedRevision(expected);
        if (typeof paused !== 'boolean') throw failure('SOURCE_INVALID_CONFIG');
        return this.channels.updateSourceState(number, async channel => {
            const state = stateFor(channel);
            const source = findSource(state, id);
            if (!paused) source.accessId = (await this.connection(source.connectionId))._sourceAccessId;
            source.paused = paused;
            source.revision = randomUUID();
            return state;
        }, expected);
    }

    async editorState(channel, edits) {
        const state = stateFor(channel);
        const used = new Set();
        for (const addition of edits.add) {
            if (!addition || Object.keys(addition).some(key => !['id', 'source'].includes(key)) ||
                !UUID.test(addition.id) || state.sources.some(source => source.id === addition.id)) {
                throw failure('SOURCE_INVALID_CONFIG');
            }
            const config = configuration(addition.source);
            if (state.sources.some(source => Object.entries(config).every(([key, value]) => key === 'label' || source[key] === value))) {
                throw failure('SOURCE_ALREADY_FOLLOWED');
            }
            const connection = await this.connection(config.connectionId);
            state.sources.push({
                ...config, id: addition.id, revision: randomUUID(), accessId: connection._sourceAccessId,
                paused: false, initialized: false, machineIdentifier: null,
                imported: [], queue: [], seeded: [], catalog: [],
                lastAttempt: null, lastSuccess: null, lastError: null,
            });
        }
        for (const change of edits.pause) {
            if (!change || Object.keys(change).some(key => !['id', 'paused'].includes(key)) ||
                !UUID.test(change.id) || typeof change.paused !== 'boolean' || used.has(change.id)) {
                throw failure('SOURCE_INVALID_CONFIG');
            }
            used.add(change.id);
            const source = findSource(state, change.id);
            if (source.paused === change.paused) continue;
            if (!change.paused) source.accessId = (await this.connection(source.connectionId))._sourceAccessId;
            source.paused = change.paused;
            source.revision = randomUUID();
        }
        return stateFor({ _followedSources: state });
    }

    async check(number, id, expected) {
        if (expected !== undefined) expectedRevision(expected);
        const snapshot = await this.channels.recovery.snapshot(number);
        if (expected && (expected.id !== snapshot.id || expected.revision !== snapshot.revision ||
            expected.instance !== snapshot.instance)) throw failure('SOURCE_CONFLICT');
        if (!snapshot.channel) { const error = new Error('Channel not found'); error.code = 'ENOENT'; throw error; }
        const source = clone(findSource(stateFor(snapshot.channel), id));
        if (source.paused) throw failure('SOURCE_PAUSED');
        const key = `${snapshot.id}:${id}`;
        if (this.inFlight.has(key)) return this.inFlight.get(key);
        if (this.inFlight.size >= LIMITS.concurrent) throw failure('SOURCE_BUSY');
        const attemptedAt = new Date(this.now()).toISOString();
        const work = this.discover(number, snapshot, source, attemptedAt).catch(async error => {
            if (!error.sourceRecorded && !['SOURCE_CONFLICT', 'SOURCE_PAUSED', 'SOURCE_NOT_FOUND', 'ENOENT'].includes(error.code)) {
                await this.channels.updateSourceState(number, (channel, identity) => {
                    if (identity.id !== snapshot.id || identity.instance !== snapshot.instance) throw failure('SOURCE_CONFLICT');
                    const state = stateFor(channel), current = findSource(state, source.id);
                    if (current.revision !== source.revision || current.paused) throw failure('SOURCE_CONFLICT');
                    current.lastAttempt = attemptedAt;
                    current.lastError = /^SOURCE_[A-Z_]{1,50}$/.test(error.code || '') ? error.code : 'SOURCE_SCAN_FAILED';
                    if (['SOURCE_AUTHORIZATION', 'SOURCE_CONNECTION_CHANGED'].includes(current.lastError)) {
                        current.paused = true;
                        current.revision = randomUUID();
                    }
                    current.checkSchedule = retrySchedule(current.checkSchedule, current.revision, this.now(), 0, true);
                    return stateFor({ _followedSources: state });
                }).then(() => { error.sourceRecorded = true; }).catch(() => {});
            }
            throw error;
        });
        this.inFlight.set(key, work);
        try { return await work; } finally { this.inFlight.delete(key); }
    }

    async discover(number, snapshot, source, attemptedAt = new Date(this.now()).toISOString()) {
        let scan, connection, errorCode = null;
        try {
            connection = await this.connection(source.connectionId);
            if (connection._sourceAccessId !== source.accessId) throw failure('SOURCE_CONNECTION_CHANGED');
            scan = await this.provider.scan(source, connection);
        } catch (error) {
            errorCode = ['SOURCE_AUTHORIZATION', 'SOURCE_CONNECTION_CHANGED', 'SOURCE_SCAN_LIMIT',
                'SOURCE_INVALID_RESPONSE', 'SOURCE_INCOMPLETE_SCAN', 'SOURCE_UNAVAILABLE'].includes(error.code)
                ? error.code : 'SOURCE_SCAN_FAILED';
        }
        let added = 0;
        await this.channels.updateSourceState(number, async (channel, identity) => {
            if (identity.id !== snapshot.id || identity.instance !== snapshot.instance) throw failure('SOURCE_CONFLICT');
            const state = stateFor(channel);
            const current = findSource(state, source.id);
            if (current.revision !== source.revision || current.paused) throw failure('SOURCE_CONFLICT');
            if (!errorCode) {
                try {
                    if ((await this.connection(source.connectionId))._sourceAccessId !== source.accessId) {
                        throw failure('SOURCE_CONNECTION_CHANGED');
                    }
                } catch { errorCode = 'SOURCE_CONNECTION_CHANGED'; }
            }
            current.lastAttempt = attemptedAt;
            if (errorCode) {
                current.lastError = errorCode;
                if (['SOURCE_AUTHORIZATION', 'SOURCE_CONNECTION_CHANGED'].includes(errorCode)) {
                    current.paused = true;
                    current.revision = randomUUID();
                }
                current.checkSchedule = retrySchedule(current.checkSchedule, current.revision, this.now(), 0, true);
                return state;
            }
            if (!scan || typeof scan.machineIdentifier !== 'string' || !scan.machineIdentifier ||
                scan.machineIdentifier.length > 256 || !Array.isArray(scan.items) ||
                scan.items.length > LIMITS.entries) throw failure('SOURCE_INVALID_RESPONSE');
            if (current.machineIdentifier && current.machineIdentifier !== scan.machineIdentifier) throw failure('SOURCE_CONNECTION_CHANGED');
            const imported = new Set(current.imported);
            current.seeded = current.seeded || [];
            const known = new Map([...current.queue, ...current.seeded].map(item => [item.id, item]));
            const catalog = [];
            const existing = new Map();
            if (!current.initialized) {
                for (const program of channel.programs) {
                    if (program.serverKey !== connection.name) continue;
                    const ratingKey = program.ratingKey || /^\/library\/metadata\/(\d+)$/.exec(program.key || '')?.[1];
                    if (identifier(ratingKey)) existing.set(String(ratingKey), (existing.get(String(ratingKey)) || 0) + 1);
                }
            }
            const seen = new Set();
            for (const item of scan.items) {
                if (!item || !identifier(item.ratingKey) || !['movie', 'episode', 'track'].includes(item.type) ||
                    !Number.isSafeInteger(item.duration) || item.duration <= 0 || typeof item.title !== 'string' ||
                    item.title.length > 1024 || (current.kind === 'playlist' && !identifier(item.playlistItemId))) {
                    throw failure('SOURCE_INVALID_RESPONSE');
                }
                const itemId = JSON.stringify([String(item.ratingKey), current.kind === 'playlist' ? String(item.playlistItemId) : null]);
                if (seen.has(itemId)) throw failure('SOURCE_INCOMPLETE_SCAN');
                seen.add(itemId);
                catalog.push(itemId);
                // Persist canonical metadata only, never provider objects,
                // credentials, absolute artwork URLs or filesystem paths.
                const entry = {
                    id: itemId, ratingKey: String(item.ratingKey), key: `/library/metadata/${item.ratingKey}`,
                    title: item.title, type: item.type, duration: item.duration,
                };
                if (item.type === 'episode') {
                    if (!Number.isSafeInteger(item.season) || item.season < 0 ||
                        !Number.isSafeInteger(item.episode) || item.episode < 0) throw failure('SOURCE_INVALID_RESPONSE');
                    entry.season = item.season;
                    entry.episode = item.episode;
                    if (typeof item.showTitle === 'string' && item.showTitle.length <= 1024) entry.showTitle = item.showTitle;
                }
                if (current.kind === 'playlist') entry.playlistItemId = String(item.playlistItemId);
                if (known.has(itemId)) Object.assign(known.get(itemId), entry);
                if (imported.has(itemId)) {
                    if (!known.has(itemId)) current.seeded.push(entry);
                    continue;
                }
                imported.add(itemId);
                const count = existing.get(String(item.ratingKey)) || 0;
                if (count) {
                    existing.set(String(item.ratingKey), count - 1);
                    current.seeded.push(entry);
                    continue;
                }
                current.queue.push(entry);
                added++;
            }
            current.imported = [...imported];
            current.catalog = catalog;
            current.machineIdentifier = scan.machineIdentifier;
            current.initialized = true;
            current.lastSuccess = new Date(this.now()).toISOString();
            current.lastError = null;
            current.checkSchedule = retrySchedule(current.checkSchedule, current.revision, this.now(), current.refreshMinutes * 60000, false);
            return stateFor({ _followedSources: state });
        });
        if (errorCode) {
            const error = failure(errorCode);
            error.sourceRecorded = true;
            throw error;
        }
        return { sourceId: source.id, added };
    }
}

module.exports = { FollowedSources, LIMITS, retrySchedule };
