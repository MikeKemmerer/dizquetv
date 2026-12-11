const crypto = require('crypto');
const { plan, isCurrent } = require('./source-recipe-planner');
const { calendar, protectedBoundary } = require('./broadcast-calendar');
const { PlexSourceDiscovery } = require('./plex-source-discovery');
const cache = require('../channel-cache');
const airingClock = require('./source-airing-clock');

const clone = value => JSON.parse(JSON.stringify(value));
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uuid = () => crypto.randomUUID();
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_MEDIA = 1000;

function failure(code) { const error = new Error(code); error.code = code; return error; }
function stateFor(channel) {
    const state = channel._sourceAutomation;
    if (!state || state.version !== 1 || typeof state.enabled !== 'boolean') throw failure('GENERATION_NOT_CONFIGURED');
    return state;
}
function versions(snapshot) {
    return { channel: snapshot.revision, channelId: snapshot.id, instance: snapshot.instance };
}
function playhead(channel) {
    return digest({ startTime: channel.startTime, onDemand: channel.onDemand,
        programs: channel.programs.map(item => [item.key, item.serverKey, item.duration, item._sourceRef, item.isOffline, item.channel]) });
}
function bounded(state) {
    if (Buffer.byteLength(JSON.stringify(state)) > MAX_BYTES) throw failure('GENERATION_STORAGE_LIMIT');
    return state;
}
function paused(channel) {
    return Boolean(channel.onDemand?.isOnDemand &&
        (channel._hardBreaks?.generation ? !channel._hardBreaks.clock?.running : channel.onDemand.paused));
}
function references(channel, recipe, { allowUninitialized = false } = {}) {
    const sources = channel._followedSources && channel._followedSources.sources || [];
    if (!Array.isArray(recipe.sources)) throw failure('GENERATION_INVALID_RECIPE');
    return recipe.sources.map(policy => {
        const source = sources.find(item => item.id === policy.id);
        if (!source || !allowUninitialized && !source.initialized) throw failure('GENERATION_SOURCE_NOT_READY');
        return source;
    });
}
function sameSnapshot(current, identity, snapshot, state) {
    if (identity.id !== snapshot.id || identity.instance !== snapshot.instance || identity.revision !== snapshot.revision ||
        digest(state.recipe) !== digest(stateFor(snapshot.channel).recipe) ||
        state.airedRevision !== stateFor(snapshot.channel).airedRevision ||
        playhead(current) !== playhead(snapshot.channel)) throw failure('GENERATION_STALE');
}

class SourceGenerations {
    constructor({ channelService, onDemandService, resolveConnection, provider = new PlexSourceDiscovery() }) {
        this.channels = channelService;
        this.onDemand = onDemandService;
        this.resolveConnection = resolveConnection;
        this.provider = provider;
        this.now = channelService && channelService.recovery ? () => channelService.recovery.now() : () => Date.now();
        this.preparing = new Map();
        this.handoffs = new Map();
    }

    async bindings(sources) {
        const result = new Map();
        for (const source of sources) {
            let connection;
            try { connection = await this.resolveConnection(source.connectionId); }
            catch { throw failure('GENERATION_AUTHORIZATION'); }
            if (!connection || connection._id !== source.connectionId ||
                connection._sourceAccessId !== source.accessId) throw failure('GENERATION_AUTHORIZATION');
            result.set(source.id, connection);
        }
        return result;
    }

    async configure(number, recipe, { expected, enabled = true, horizonDays = 3 } = {}) {
        if (!expected || !expected.id || !expected.revision || !expected.instance) throw failure('GENERATION_REVISION_REQUIRED');
        return this.channels.updateAutomationState(number, async channel => ({
            state: await this.configurationState(channel, recipe, { expected, enabled, horizonDays }),
        }), { expected, configuration: true });
    }

    async configurationState(channel, recipe, { expected, enabled = true, horizonDays = 3, saveDisabledRecipe = false }) {
        const replaceRecipe = enabled || saveDisabledRecipe;
        if (typeof enabled !== 'boolean' || replaceRecipe && (!recipe || typeof recipe !== 'object') ||
            !Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 7) throw failure('GENERATION_INVALID_RECIPE');
        const previous = channel._sourceAutomation;
        if (enabled && channel._generatedChannel) throw failure('GENERATION_INVALID_CHANNEL_TYPE');
        if (channel._hardBreaks && enabled !== Boolean(previous?.enabled)) {
            throw failure('GENERATION_DISABLE_BREAKS_FIRST');
        }
        const state = {
            version: 1, enabled, recipe: replaceRecipe ? { ...clone(recipe), revision: uuid() } : previous && previous.recipe || null,
            horizonDays, airedRevision: previous && previous.airedRevision || uuid(),
            airedState: previous && previous.airedState || { mixIndex: 0, drawIndex: 0, sources: {} },
            active: previous && previous.active || null,
            pending: enabled && previous && previous.enabled && previous.pending ? {
                id: uuid(), notBefore: previous.pending.notBefore, start: null,
                waitingForResume: paused(channel),
                createdAt: previous.pending.createdAt, needsRegeneration: true,
            } : null,
            lastError: null,
        };
        if (replaceRecipe) {
            const sources = references(channel, state.recipe, { allowUninitialized: true });
            // Validate the new rule contract without reserving or airing media.
            await plan({ recipe: state.recipe, sources, state: state.airedState, start: 0, end: 1,
                versions: { channel: expected.revision, channelId: expected.id, instance: expected.instance } });
            if (enabled) await this.bindings(sources);
        }
        return bounded(state);
    }

    async prepare(number, now, hydration = {}) {
        if (!Number.isSafeInteger(now)) throw failure('GENERATION_INVALID_CLOCK');
        const key = String(number);
        if (this.preparing.has(key)) return this.preparing.get(key);
        if (this.preparing.size >= 2) throw failure('GENERATION_BUSY');
        const work = this.build(number, now, hydration);
        this.preparing.set(key, work);
        try { return await work; } finally { this.preparing.delete(key); }
    }

    async build(number, now, hydration) {
        await this.channels.updateAutomationState(number, channel => {
            const state = stateFor(channel);
            if (!state.enabled) throw failure('GENERATION_DISABLED');
            const expired = airingClock.exhausted(channel, now, cache.getPlaybackLease(number));
            if (state.pending && (!expired || state.pending.notBefore <= now)) return null;
            state.pending = { id: uuid(), notBefore: expired ? now : calendar(state.recipe.timeZone).nextDay(now),
                start: null, waitingForResume: paused(channel),
                createdAt: now, needsRegeneration: true };
            return { state: bounded(state) };
        }, { clockNow: now });
        const snapshot = await this.channels.recovery.snapshot(number);
        if (!snapshot.channel) throw failure('ENOENT');
        const state = stateFor(snapshot.channel);
        if (!state.enabled) throw failure('GENERATION_DISABLED');
        const sources = references(snapshot.channel, state.recipe);
        const dates = calendar(state.recipe.timeZone);
        const notBefore = state.pending ? state.pending.notBefore : dates.nextDay(now);
        const boundary = !paused(snapshot.channel) && airingClock.exhausted(snapshot.channel, now, cache.getPlaybackLease(number))
            ? { activateAt: now, waitForResume: false }
            : protectedBoundary({ channel: snapshot.channel, now, timeZone: state.recipe.timeZone, notBefore });
        const id = uuid();
        let pending = { id, notBefore, waitingForResume: boundary.waitForResume, start: null, createdAt: now };
        if (!boundary.waitForResume) {
            let start = boundary.activateAt;
            if (state.pending && state.pending.start !== null && state.pending.playhead === playhead(snapshot.channel)) {
                start = Math.max(now, state.pending.start);
            }
            start = Math.max(start, cache.getPlaybackDeadline(number) || start);
            let end = dates.nextDay(start);
            for (let day = 1; day < state.horizonDays; day++) end = dates.nextDay(end);
            const candidate = await plan({ recipe: state.recipe, sources, state: state.airedState,
                start, end, versions: versions(snapshot) });
            const connections = await this.bindings(sources);
            const programs = await this.hydrate(candidate, sources, connections, snapshot.id, id, hydration);
            await this.bindings(sources);
            pending = { ...pending, start, playhead: playhead(snapshot.channel), airedRevision: state.airedRevision,
                candidate: { ...candidate, entries: candidate.entries.map(({ media, ...entry }) => entry) }, programs };
        }
        await this.channels.updateAutomationState(number, async (current, identity) => {
            const latest = stateFor(current);
            sameSnapshot(current, identity, snapshot, latest);
            if (!latest.enabled) throw failure('GENERATION_DISABLED');
            await this.bindings(references(current, latest.recipe));
            latest.pending = pending;
            latest.lastError = null;
            return { state: bounded(latest) };
        }, { clockNow: now });
        return clone(pending);
    }

    async hydrate(candidate, sources, connections, channelId, generationId, hydration = {}) {
        const bySource = new Map(sources.map(source => [source.id, source]));
        const unique = new Map();
        for (const entry of candidate.entries) {
            if (entry.kind === 'media') {
                const key = `${entry.sourceId}:${entry.media.ratingKey}`;
                if (unique.has(key) && (unique.get(key).duration !== entry.duration || unique.get(key).media.type !== entry.media.type)) {
                    throw failure('GENERATION_INVALID_MEDIA');
                }
                unique.set(key, entry);
            }
        }
        if (unique.size > MAX_MEDIA) throw failure('GENERATION_MEDIA_LIMIT');
        const queue = [...unique], resolved = new Map();
        const controller = new AbortController();
        hydration.resolved = hydration.resolved || new Map();
        hydration.requested = hydration.requested || new Set();
        hydration.signal = hydration.signal || AbortSignal.timeout(60000);
        hydration.budget = hydration.budget || { bytes: 0 };
        const signal = AbortSignal.any([controller.signal, hydration.signal]), budget = hydration.budget;
        let next = 0;
        const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
          try {
            while (next < queue.length) {
                const [key, entry] = queue[next++];
                if (signal.aborted) throw failure('GENERATION_MEDIA_LIMIT');
                const source = bySource.get(entry.sourceId), connection = connections.get(entry.sourceId);
                const memoKey = digest([entry.media, source.id, source.revision, source.machineIdentifier,
                    connection._id, connection._sourceAccessId, connection.uri, connection.name]);
                let program = hydration.resolved.get(memoKey);
                if (!program) {
                    if (hydration.requested.size >= MAX_MEDIA) throw failure('GENERATION_MEDIA_LIMIT');
                    hydration.requested.add(memoKey);
                    program = await this.provider.resolve(entry.media, source, connection, { signal, budget });
                }
                const allowed = ['title', 'type', 'duration', 'ratingKey', 'key', 'serverKey', '_plexConnectionId',
                    'plexFile', 'file', 'showTitle', 'season', 'episode', 'summary', 'rating', 'year', 'date'];
                if (!program || Object.keys(program).some(field => !allowed.includes(field)) ||
                    program.duration !== entry.duration || program.type !== entry.media.type ||
                    program.key !== `/library/metadata/${entry.media.ratingKey}` ||
                    String(program.ratingKey) !== String(entry.media.ratingKey) ||
                    program.serverKey !== connections.get(entry.sourceId).name ||
                    program._plexConnectionId !== bySource.get(entry.sourceId).connectionId ||
                    typeof program.plexFile !== 'string' || !/^\/library\/parts\/[a-z0-9_./%~-]+$/i.test(program.plexFile) ||
                    /[?&]X-Plex-Token=/i.test(JSON.stringify(program))) throw failure('GENERATION_INVALID_MEDIA');
                hydration.resolved.set(memoKey, program);
                resolved.set(key, program);
            }
          } catch (error) { controller.abort(); throw error; }
        });
        const results = await Promise.allSettled(workers);
        const rejected = results.find(result => result.status === 'rejected');
        if (rejected) throw rejected.reason;
        return candidate.entries.map((entry, index) => ({
            ...(entry.kind === 'flex' ? { isOffline: true, duration: entry.duration } :
                { ...clone(resolved.get(`${entry.sourceId}:${entry.media.ratingKey}`)),
                    ...Object.fromEntries(['title', 'type', 'duration', 'showTitle', 'season', 'episode']
                        .filter(key => entry.media[key] !== undefined).map(key => [key, entry.media[key]])) }),
            _sourceRef: {
                channelId, generation: generationId, entry: index,
                ...(entry.kind === 'media' ? {
                    connectionId: bySource.get(entry.sourceId).connectionId,
                    accessId: bySource.get(entry.sourceId).accessId,
                } : {}),
            },
        }));
    }

    current(pending, snapshot, { ignoreAiring = false } = {}) {
        const state = stateFor(snapshot.channel);
        return pending && pending.candidate && pending.playhead === playhead(snapshot.channel) &&
            (ignoreAiring || pending.airedRevision === state.airedRevision) && isCurrent(pending.candidate, {
                versions: versions(snapshot), recipe: state.recipe, sources: references(snapshot.channel, state.recipe),
            });
    }

    async activateDue(number, now) {
        if (!Number.isSafeInteger(now)) throw failure('GENERATION_INVALID_CLOCK');
        return this.channels.updateAutomationState(number, async (channel, identity) => {
            const state = stateFor(channel), pending = state.pending;
            const breaks = channel._hardBreaks;
            const lease = cache.getPlaybackLease(number);
            const breakEnd = breaks?.generation ? airingClock.endOfGeneration(channel, lease) : null;
            if (!state.enabled || !pending || pending.start === null || now < pending.start ||
                cache.getPlaybackDeadline(number) > now || paused(channel) ||
                (breaks && (breakEnd === null || breakEnd > now))) return null;
            if (pending.start !== now || !this.current(pending, { channel, ...identity })) throw failure('GENERATION_STALE');
            await this.bindings(references(channel, state.recipe));
            state.active = { id: pending.id, entries: pending.candidate.entries, completed: [], lastCompleted: -1,
                startedAt: now, end: pending.candidate.end, clockIndex: 0,
                accounting: channel.onDemand && channel.onDemand.isOnDemand ? 'completion' : 'clock',
                programHash: airingClock.programHash(pending.programs) };
            state.pending = null;
            state.lastError = null;
            return { state: bounded(state), ...(breaks ? { hardBreakState: {
                rules: breaks.rules, generation: pending.id, clock: { at: now, running: true,
                    cursor: { index: 0, offset: 0, content: breaks.clock.cursor.content, breakRemaining: 0 } },
            } } : {}), patch: {
                startTime: new Date(now).toISOString(), programs: pending.programs,
                ...(channel.onDemand && channel.onDemand.isOnDemand ? { onDemand: {
                    ...channel.onDemand, paused: false, playedOffset: 0,
                    firstProgramModulo: now % channel.onDemand.modulo,
                } } : {}),
            } };
        }, { configuration: true, notify: true, clockNow: now });
    }

    async forPlayback(number, now) {
        return this.coordinate(number, now, true);
    }

    async tick(number, now) {
        return this.coordinate(number, now, false);
    }

    async coordinate(number, now, resumeOnDemand) {
        if (!Number.isSafeInteger(now)) throw failure('GENERATION_INVALID_CLOCK');
        const key = String(number);
        const running = this.handoffs.get(key);
        if (running) {
            const result = await running.work;
            if (running.now === now && (!resumeOnDemand || running.resumeOnDemand)) return result;
            return this.coordinate(number, now, resumeOnDemand);
        }
        const work = this.handoff(number, now, resumeOnDemand);
        this.handoffs.set(key, { work, now, resumeOnDemand });
        try { return await work; } finally { this.handoffs.delete(key); }
    }

    guard(channel, now) {
        if (!channel || !channel._sourceAutomation || !stateFor(channel).enabled ||
            channel._hardBreaks?.generation ||
            !airingClock.exhausted(channel, now, null)) return channel;
        return { ...channel, startTime: new Date(now).toISOString(), duration: 60000,
            programs: [{ isOffline: true, duration: 30000 }, { isOffline: true, duration: 30000 }],
            ...(channel.onDemand && channel.onDemand.isOnDemand ? {
                onDemand: { ...channel.onDemand, paused: false, playedOffset: 0 },
            } : {}),
            _sourceAutomationHold: true };
    }

    async handoff(number, now, resumeOnDemand) {
        const hydration = {};
        for (let attempt = 0; attempt < 3; attempt++) {
            let snapshot = await this.channels.recovery.snapshot(number);
            if (!snapshot.channel || !snapshot.channel._sourceAutomation || !stateFor(snapshot.channel).enabled) return snapshot.channel;
            try {
                await this.channels.updateAutomationState(number, () => null, { clockNow: now });
                snapshot = await this.channels.recovery.snapshot(number);
                if (!snapshot.channel || !stateFor(snapshot.channel).enabled) return snapshot.channel;
                now = Math.max(now, this.now());
                if (snapshot.channel._hardBreaks?.generation) {
                    if (paused(snapshot.channel) || !airingClock.exhausted(snapshot.channel, now, cache.getPlaybackLease(number))) {
                        return snapshot.channel;
                    }
                } else if (paused(snapshot.channel)) {
                    if (!resumeOnDemand) {
                        if (!stateFor(snapshot.channel).pending || !stateFor(snapshot.channel).pending.waitingForResume) {
                            await this.prepare(number, now, hydration);
                        }
                        return (await this.channels.recovery.snapshot(number)).channel;
                    }
                    await this.channels.updateAutomationState(number, channel => {
                        if (!stateFor(channel).enabled || !channel.onDemand.paused) return null;
                        const resumed = this.onDemand.resumeOnDemandChannel(now, channel);
                        return { state: stateFor(channel), patch: {
                            startTime: resumed.startTime, programs: resumed.programs, onDemand: resumed.onDemand,
                        } };
                    }, { notify: true, clockNow: now });
                    snapshot = await this.channels.recovery.snapshot(number);
                }
                let pending = stateFor(snapshot.channel).pending;
                if (pending && pending.start > now && !airingClock.exhausted(snapshot.channel, now, cache.getPlaybackLease(number)) &&
                    this.current(pending, snapshot, { ignoreAiring: true })) {
                    return this.guard(snapshot.channel, now);
                }
                if (!pending || pending.waitingForResume || !this.current(pending, snapshot)) {
                    pending = await this.prepare(number, now, hydration);
                    snapshot = await this.channels.recovery.snapshot(number);
                }
                now = Math.max(now, this.now());
                if (pending.start === null || now < pending.start || cache.getPlaybackDeadline(number) > now) return this.guard(snapshot.channel, now);
                if (pending.start < now) {
                    await this.prepare(number, now, hydration);
                }
                // Provider latency must not become skipped, newly queued airtime.
                if (this.now() - now > 1000) throw failure('GENERATION_STALE');
                return this.guard(await this.activateDue(number, now), now);
            } catch (error) {
                if (['GENERATION_STALE', 'CHANNEL_CONFLICT'].includes(error.code)) continue;
                await this.channels.updateAutomationState(number, channel => {
                    const state = stateFor(channel);
                    state.lastError = { code: /^[A-Z_]{1,60}$/.test(error.code || '') ? error.code : 'GENERATION_FAILED', attemptedAt: now };
                    return { state: bounded(state) };
                }, { clockNow: now }).catch(() => {
                    console.error('Source automation could not persist its clock/error state.');
                });
                return this.guard((await this.channels.recovery.snapshot(number)).channel, now);
            }
        }
        return this.guard((await this.channels.recovery.snapshot(number)).channel, now);
    }

    async complete(number, ref, { successful = false, reachedEnd = false } = {}) {
        if (successful !== true || reachedEnd !== true || !ref) return;
        return this.channels.updateAutomationState(number, (channel, identity) => {
            const state = stateFor(channel), active = state.active;
            if (identity.id !== ref.channelId || !active || active.id !== ref.generation ||
                active.accounting === 'clock' || active.detached ||
                !Number.isSafeInteger(ref.entry) || ref.entry < 0 || !active.entries[ref.entry] ||
                active.completed.includes(ref.entry)) return null;
            active.completed.push(ref.entry);
            airingClock.applyEntry(state, ref.entry);
            state.airedRevision = uuid();
            return { state: bounded(state) };
        }, { clockNow: this.now() });
    }
}

module.exports = { SourceGenerations, MAX_BYTES };
