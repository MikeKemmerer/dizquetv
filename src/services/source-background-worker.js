const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const cache = require('../channel-cache');
const { retrySchedule } = require('./followed-sources');
const { MAX_BYTES } = require('./source-generations');
const { nextScheduledCheckpoint } = require('./hard-break-schedule');

const LIMITS = Object.freeze({ interval: 5000, channels: 16, directoryEntries: 128, jobs: 4, cached: 128 });
const NEVER = Number.MAX_SAFE_INTEGER;
const owners = new Map();
const failure = code => Object.assign(new Error(code), { code });
const codeFor = error => /^[A-Z_]{1,60}$/.test(error && error.code || '') ? error.code : 'BACKGROUND_FAILED';
const fingerprint = (channel, revision) => crypto.createHash('sha256').update(JSON.stringify([
    revision, channel.startTime, channel.onDemand, channel._sourceAutomation.recipe.revision,
    channel._sourceAutomation.active && channel._sourceAutomation.active.id,
])).digest('hex');
const scheduled = (value, revision) => value && value.revision === revision &&
    Number.isSafeInteger(value.nextAttempt) && value.nextAttempt >= 0;
const signature = stat => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;

function nextClock(channel) {
    const active = channel._sourceAutomation.active;
    if (!active || active.detached || active.accounting !== 'clock') return NEVER;
    const index = active.clockIndex || 0, entry = active.entries[index];
    if (!entry) return NEVER;
    const lease = cache.getPlaybackLease(channel.number);
    const deadlines = (lease ? lease.entries || [lease] : []).filter(item =>
        item.ref && item.ref.generation === active.id && item.ref.entry === index).map(item => item.deadline);
    return Math.max(entry.end, ...deadlines);
}

function nextGeneration(channel, now) {
    const state = channel._sourceAutomation, pending = state.pending;
    if (channel.onDemand && channel.onDemand.isOnDemand && channel.onDemand.paused &&
        pending && pending.waitingForResume) return NEVER;
    if (!pending || pending.start === null) return now;
    return Math.max(pending.start, cache.getPlaybackDeadline(channel.number) || 0);
}

class SourceBackgroundWorker {
    constructor({ channelService, followedSources, generations, hardBreakSchedule = null, now = () => channelService.recovery.now(),
        timers = { setTimeout, clearTimeout } }) {
        this.channels = channelService;
        this.sources = followedSources;
        this.generations = generations;
        this.hardBreakSchedule = hardBreakSchedule;
        this.folder = path.resolve(channelService.channelDB.folder);
        this.ownerKey = process.platform === 'win32' ? this.folder.toLowerCase() : this.folder;
        this.now = now;
        this.timers = timers;
        this.running = false;
        this.stopping = null;
        this.timer = null;
        this.pollWork = null;
        this.directory = null;
        this.jobs = new Map();
        this.metadata = new Map();
        this.fallbacks = new Map();
        this.lastError = null;
    }

    time() {
        const now = this.now();
        if (!Number.isSafeInteger(now) || !Number.isFinite(new Date(now).getTime())) throw failure('BACKGROUND_INVALID_CLOCK');
        return now;
    }

    claim() {
        if (this.stopping) throw failure('BACKGROUND_STOPPING');
        if (owners.has(this.ownerKey) && owners.get(this.ownerKey) !== this) throw failure('BACKGROUND_OWNED');
        owners.set(this.ownerKey, this);
    }

    release() {
        if (!this.running && !this.stopping && !this.pollWork && !this.jobs.size &&
            owners.get(this.ownerKey) === this) owners.delete(this.ownerKey);
    }

    start() {
        this.claim();
        if (this.running) return false;
        this.running = true;
        this.arm(0);
        return true;
    }

    arm(delay) {
        this.timer = this.timers.setTimeout(() => {
            this.timer = null;
            return this.poll().catch(error => { this.lastError = codeFor(error); }).finally(() => {
                if (this.running) this.arm(LIMITS.interval);
            });
        }, delay);
    }

    poll() {
        this.claim();
        if (this.pollWork) return this.pollWork;
        const work = this.sweep().catch(async error => {
            if (this.directory) await this.directory.close().catch(() => {});
            this.directory = null;
            throw error;
        });
        this.pollWork = work.finally(() => { this.pollWork = null; this.release(); });
        return this.pollWork;
    }

    async runOnce() {
        await this.poll();
        await this.idle();
    }

    async idle() {
        while (this.jobs.size) await Promise.all([...this.jobs.values()].map(job => job.work));
    }

    stop() {
        if (this.stopping) return this.stopping;
        this.running = false;
        if (this.timer !== null) this.timers.clearTimeout(this.timer);
        this.timer = null;
        this.stopping = (async () => {
            if (this.pollWork) await this.pollWork.catch(() => {});
            await this.idle();
            if (this.directory) await this.directory.close();
            this.directory = null;
            this.metadata.clear();
            this.fallbacks.clear();
        })().finally(() => { this.stopping = null; this.release(); });
        return this.stopping;
    }

    async describe(number, before) {
        const stamp = signature(before), cached = this.metadata.get(number);
        if (cached && cached.stamp === stamp) return cached;
        const snapshot = await this.channels.recovery.snapshot(number);
        if (!snapshot.channel) return null;
        const after = await fs.stat(path.join(this.folder, `${number}.json`), { bigint: true });
        if (stamp !== signature(after)) return null;
        const channel = snapshot.channel, state = channel._followedSources;
        if (state && (!Array.isArray(state.sources) || state.sources.length > 32)) throw failure('SOURCE_INVALID_STATE');
        const sources = (state && state.sources || []).filter(source => !source.paused).map(source => {
            if (!Number.isSafeInteger(source.refreshMinutes) || source.refreshMinutes <= 0) throw failure('SOURCE_INVALID_STATE');
            const last = Date.parse(source.lastAttempt);
            const due = source.checkSchedule && source.checkSchedule.revision !== source.revision ? 0 :
                scheduled(source.checkSchedule, source.revision) ? source.checkSchedule.nextAttempt :
                Number.isFinite(last) ? Math.min(NEVER, last + (source.lastError ? 60000 : source.refreshMinutes * 60000)) : 0;
            return { id: source.id, revision: source.revision, due };
        }).sort((a, b) => a.due - b.due);
        const automation = channel._sourceAutomation;
        let generation = null;
        if (automation && automation.enabled) {
            const input = fingerprint(channel, snapshot.revision), background = automation.background;
            generation = { input, clock: nextClock(channel),
                due: scheduled(background, input) ? background.nextAttempt : 0 };
        }
        const breakDue = this.hardBreakSchedule ? nextScheduledCheckpoint(channel) : Infinity;
        const result = { number, id: snapshot.id, instance: snapshot.instance, revision: snapshot.revision,
            stamp, sources, generation, breakDue };
        this.metadata.delete(number);
        this.metadata.set(number, result);
        if (this.metadata.size > LIMITS.cached) this.metadata.delete(this.metadata.keys().next().value);
        return result;
    }

    async sweep() {
        const now = this.time();
        if (!this.directory) this.directory = await fs.opendir(this.folder);
        let visited = 0, started = 0;
        for (let read = 0; read < LIMITS.directoryEntries && visited < LIMITS.channels; read++) {
            if (this.stopping) break;
            const entry = await this.directory.read();
            if (!entry) { await this.directory.close(); this.directory = null; break; }
            if (!entry.isFile() || !/^(0|[1-9]\d*)\.json$/.test(entry.name)) continue;
            const number = Number(entry.name.slice(0, -5));
            if (!Number.isSafeInteger(number)) continue;
            visited++;
            try {
                const stat = await fs.stat(path.join(this.folder, entry.name), { bigint: true });
                const item = await this.describe(number, stat);
                if (!item || started >= LIMITS.jobs) continue;
                const generation = item.generation;
                if (generation && (generation.clock <= now || generation.due <= now) &&
                    this.launch('generation', item, null, now)) started++;
                const source = item.sources.find(source => source.due <= now &&
                    this.allowed(`${item.id}:${source.id}:${source.revision}`, now));
                if (source && started < LIMITS.jobs && this.launch('discovery', item, source.id, now)) started++;
                if (item.breakDue <= now && started < LIMITS.jobs &&
                    this.launch('hard-break', item, null, now)) started++;
            } catch (error) {
                this.metadata.delete(number);
                if (error.code !== 'ENOENT') this.lastError = codeFor(error);
            }
        }
        return { visited, started };
    }

    allowed(key, now) {
        const fallback = this.fallbacks.get(key);
        return !fallback || fallback.nextAttempt <= now;
    }

    launch(lane, item, sourceId, now) {
        const key = `${item.id}:${lane === 'hard-break' ? `hard-break:${item.revision}` : sourceId
            ? `${sourceId}:${item.sources.find(source => source.id === sourceId).revision}` : `generation:${item.generation.input}`}`;
        if (this.jobs.has(lane) || !this.allowed(key, now) || this.stopping) return false;
        const job = { key };
        job.work = this.execute(lane, item, sourceId, now).then(() => {
            this.fallbacks.delete(key);
        }, error => {
            if (['SOURCE_CONFLICT', 'SOURCE_PAUSED', 'SOURCE_NOT_FOUND', 'CHANNEL_CONFLICT',
                'SOURCE_BUSY', 'GENERATION_BUSY', 'ENOENT'].includes(error.code)) return;
            this.lastError = codeFor(error);
            if (error.sourceRecorded) return;
            let completedAt = now;
            try { completedAt = this.time(); } catch {}
            this.fallbacks.set(key, retrySchedule(this.fallbacks.get(key), key, completedAt, 0, true));
            if (this.fallbacks.size > LIMITS.cached) this.fallbacks.delete(this.fallbacks.keys().next().value);
        }).finally(() => {
            this.metadata.delete(item.number);
            this.jobs.delete(lane);
            this.release();
        });
        this.jobs.set(lane, job);
        return true;
    }

    async execute(lane, item, sourceId, now) {
        const snapshot = await this.channels.recovery.snapshot(item.number);
        if (!snapshot.channel || snapshot.id !== item.id || snapshot.instance !== item.instance) return;
        if (lane === 'hard-break') {
            if (snapshot.revision !== item.revision || nextScheduledCheckpoint(snapshot.channel) > now) return;
            await this.hardBreakSchedule.checkpoint(item.number, snapshot, now, { running: true, scheduledTick: true });
            return;
        }
        if (lane === 'discovery') {
            await this.sources.check(item.number, sourceId);
            return;
        }
        if (!snapshot.channel._sourceAutomation || !snapshot.channel._sourceAutomation.enabled) return;
        await this.channels.updateAutomationState(item.number, () => null, { expected: snapshot, clockNow: now });
        if (item.generation.due > now) return;
        let result, error = null;
        try {
            result = await this.generations.tick(item.number, this.time());
            const lastError = result && result._sourceAutomation && result._sourceAutomation.lastError;
            if (lastError && lastError.attemptedAt >= now) error = failure(lastError.code);
            else if (result && result._sourceAutomationHold && cache.getPlaybackDeadline(item.number) <= this.time()) {
                error = failure('GENERATION_STALE');
            }
        } catch (caught) { error = caught; }
        if (!result) {
            if (error) throw error;
            return;
        }
        await this.channels.updateAutomationState(item.number, (channel, identity) => {
            const state = channel._sourceAutomation;
            if (identity.id !== item.id || identity.instance !== item.instance || identity.revision !== result._revision ||
                !state || !state.enabled || state.active?.id !== result._sourceAutomation.active?.id ||
                state.pending?.id !== result._sourceAutomation.pending?.id) return null;
            const completedAt = this.time(), input = fingerprint(channel, identity.revision);
            state.background = { ...retrySchedule(state.background, input, completedAt,
                Math.max(LIMITS.interval, nextGeneration(channel, completedAt) - completedAt), Boolean(error)),
                lastAttempt: now, lastSuccess: error ? state.background && state.background.lastSuccess || null : completedAt,
                lastError: error ? codeFor(error) : null };
            if (Buffer.byteLength(JSON.stringify(state)) > MAX_BYTES) throw failure('GENERATION_STORAGE_LIMIT');
            return { state };
        }, { clockNow: this.time() });
    }
}

module.exports = { SourceBackgroundWorker, LIMITS };
