const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const airingClock = require('./source-airing-clock');
const { anchorScheduledBreakClock, anchorOnDemandBreakClock } = require('./hard-break-timeline');
const channelCache = require('../channel-cache');

const CHANNEL_BYTES = 64 * 1024 * 1024;
const TOTAL_BYTES = 512 * 1024 * 1024;
const clone = value => JSON.parse(JSON.stringify(value));
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uuid = () => crypto.randomUUID();

function conflict(message = 'This channel has changed. Reopen or compare it before saving.') {
    const error = new Error(message);
    error.code = 'CHANNEL_CONFLICT';
    return error;
}

async function readJson(file, fallback) {
    try { return JSON.parse(await fs.readFile(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

async function atomicJson(file, value) {
    const temporary = `${file}.${uuid()}.tmp`;
    const handle = await fs.open(temporary, 'w', 0o600);
    try {
        await handle.writeFile(JSON.stringify(value));
        await handle.sync();
        await handle.close();
        await fs.rename(temporary, file);
        await syncDirectory(path.dirname(file));
    } catch (error) {
        await handle.close().catch(() => {});
        await fs.unlink(temporary).catch(() => {});
        throw error;
    }
}

async function syncDirectory(directory) {
    let handle;
    try { handle = await fs.open(directory, 'r'); await handle.sync(); }
    catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EISDIR', 'EINVAL', 'ENOTSUP'].includes(error.code)) throw error;
    } finally { if (handle) await handle.close(); }
}

class ChannelRecovery {
    constructor(channelDB, { now = () => Date.now() } = {}) {
        this.db = channelDB;
        this.now = now;
        this.folder = path.join(channelDB.folder, '.recovery');
        this.catalogFile = path.join(this.folder, 'catalog.json');
        this.journalFile = path.join(this.folder, 'pending.json');
        this.tail = Promise.resolve();
        this.ready = this.initialize();
    }

    async initialize() {
        await fs.mkdir(this.folder, { recursive: true, mode: 0o700 });
        const identityFile = path.join(this.folder, 'instance.json');
        // Exclusive creation avoids replacing identity when two readers initialize.
        try {
            const handle = await fs.open(identityFile, 'wx', 0o600);
            try { await handle.writeFile(JSON.stringify({ id: uuid() })); await handle.sync(); }
            finally { await handle.close(); }
            await syncDirectory(this.folder);
        }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        const override = process.env.DIZQUETV_INSTANCE_ID;
        this.instance = override || (await readJson(identityFile)).id;
        if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(this.instance)) {
            throw new Error('DIZQUETV_INSTANCE_ID and stored instance identity must be a UUID.');
        }
        this.catalog = await readJson(this.catalogFile, {});
        const pending = await readJson(this.journalFile, null);
        if (pending) await this.apply(pending);
        await this.collect(true);
    }

    async run(action) {
        const result = this.tail.then(async () => { await this.ready; return action(); });
        this.tail = result.catch(() => {});
        return result;
    }

    channelId(channel) {
        return channel._channelId || digest([this.instance, channel.number]);
    }

    identity(channel) {
        if (!channel) return { id: null, revision: null };
        return {
            id: this.channelId(channel),
            revision: channel._revision || digest(channel),
        };
    }

    async snapshot(number) {
        return this.run(async () => {
            const channel = await this.db.getChannel(number);
            return { channel, ...this.identity(channel), instance: this.instance };
        });
    }

    async apply(transaction) {
        // Once the journal is durable, restart deterministically rolls forward.
        if (transaction.channel) await this.db.saveChannel(transaction.number, transaction.channel);
        else {
            try { await this.db.deleteChannel(transaction.number); }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        if (transaction.oldNumber != null && transaction.oldNumber !== transaction.number) {
            try { await this.db.deleteChannel(transaction.oldNumber); }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        await atomicJson(this.catalogFile, transaction.catalog);
        this.catalog = transaction.catalog;
        await syncDirectory(this.db.folder);
        try { await fs.unlink(this.journalFile); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        await syncDirectory(this.folder);
    }

    async commit(number, value, options = {}) {
        const oldNumber = options.originalNumber == null ? number : options.originalNumber;
        const current = await this.db.getChannel(oldNumber);
        if (!current && value == null) {
            const error = new Error('Channel not found'); error.code = 'ENOENT'; throw error;
        }
        const identity = this.identity(current);
        if (options.expected && (options.expected.instance !== this.instance ||
            options.expected.id !== identity.id || options.expected.revision !== identity.revision)) throw conflict();
        if (oldNumber !== number) {
            const destination = await this.db.getChannel(number);
            if (destination) throw conflict('That channel number is already in use.');
        }
        if (options.runtime && (!current || (current._revision && !value._revision) ||
            (value._revision && current._revision !== value._revision))) {
            throw conflict('Playback progress belongs to an older channel configuration.');
        }
        const channel = value == null ? null : clone(value);
        if (channel) delete channel._sourceEditor;
        const recoveryId = options.expected && options.expected.recoveryId;
        if (recoveryId && (!this.record(recoveryId) || !this.record(recoveryId).deleted || current)) throw conflict();
        if (channel) {
            delete channel._generatedChannel;
            const generated = Object.prototype.hasOwnProperty.call(options, 'generatedState')
                ? options.generatedState : current?._generatedChannel;
            if (generated) {
                if (channel.onDemand?.isOnDemand) {
                    const error = new Error('Switch back to saved programming before enabling on-demand mode.');
                    error.code = 'CHANNEL_GENERATED_ON_DEMAND';
                    throw error;
                }
                channel._generatedChannel = clone(generated);
            }
            delete channel._hardBreaks;
            if (Object.prototype.hasOwnProperty.call(options, 'hardBreakState')) {
                if (options.hardBreakState != null) channel._hardBreaks = clone(options.hardBreakState);
            } else if (current?._hardBreaks) {
                const unchanged = channel.startTime === current.startTime &&
                    Boolean(channel.onDemand?.isOnDemand) === Boolean(current.onDemand?.isOnDemand) &&
                    JSON.stringify(channel.programs) === JSON.stringify(current.programs);
                if (unchanged) channel._hardBreaks = current._hardBreaks;
                else {
                    const rules = current._hardBreaks.rules;
                    const anchor = channel.onDemand?.isOnDemand ? anchorOnDemandBreakClock : anchorScheduledBreakClock;
                    const clock = !options.runtime && !current._hardBreaks.generation
                        ? anchor(channel, options.clockNow ?? this.now()) : null;
                    channel._hardBreaks = { rules, ...(clock ? { clock } : {}) };
                }
            }
            // Import ledgers are server-owned, including during legacy/runtime saves
            // and restores of an older programming snapshot.
            let sources = current && current._followedSources;
            let automation = current && current._sourceAutomation;
            if (current && automation && !Object.prototype.hasOwnProperty.call(options, 'automationState')) {
                const owned = { ...current, _sourceAutomation: clone(automation) };
                airingClock.settle(owned, options.clockNow === undefined ? this.now() : options.clockNow,
                    channelCache.getPlaybackLease(oldNumber));
                automation = owned._sourceAutomation;
                if (airingClock.ownsPrograms(owned) && !airingClock.ownsPrograms({
                    ...channel, _channelId: current._channelId, _sourceAutomation: automation,
                })) {
                    automation.active.detached = true;
                    automation.airedRevision = uuid();
                }
                current._sourceAutomation = clone(automation);
            }
            if (!current && recoveryId) {
                const recovered = await this.deletedChannelState(recoveryId);
                sources = recovered._followedSources;
                automation = recovered._sourceAutomation;
            }
            if (Object.prototype.hasOwnProperty.call(options, 'sourceState')) sources = options.sourceState;
            if (Object.prototype.hasOwnProperty.call(options, 'automationState')) automation = options.automationState;
            delete channel._followedSources;
            delete channel._sourceAutomation;
            if (sources !== undefined && sources !== null) channel._followedSources = clone(sources);
            if (automation !== undefined && automation !== null) channel._sourceAutomation = clone(automation);
        }
        if (!channel && current && current._sourceAutomation) {
            airingClock.settle(current, options.clockNow === undefined ? this.now() : options.clockNow,
                channelCache.getPlaybackLease(oldNumber));
        }
        if (channel) {
            channel._channelId = identity.id || recoveryId || uuid();
            channel._revision = options.runtime ? identity.revision || uuid() : uuid();
        }
        if (options.runtime) {
            await this.db.saveChannel(number, channel);
            return channel;
        }
        await this.collect();
        const catalog = clone(this.catalog);
        const id = identity.id || channel._channelId;
        const record = catalog[id] || { id, number: oldNumber, versions: [] };
        const addVersion = async (item, revision) => {
            const data = clone(item);
            const file = `${id}-${revision}.version.json`;
            const bytes = Buffer.byteLength(JSON.stringify(data));
            if (bytes > CHANNEL_BYTES) throw new Error('Channel exceeds the recovery storage limit.');
            await atomicJson(path.join(this.folder, file), data);
            record.versions.push({
                revision, file, bytes, savedAt: new Date().toISOString(),
                number: data.number, name: String(data.name || ''),
                programs: (data.programs || []).length, duration: data.duration || 0,
            });
        };
        if (current && !record.versions.length) await addVersion(current, identity.revision);
        if (!channel && current && current._sourceAutomation) {
            const revision = uuid();
            await addVersion({ ...current, _revision: revision }, revision);
        }
        if (channel) await addVersion(channel, channel._revision);
        record.number = number;
        record.deleted = channel == null;
        while (record.versions.length > 20 ||
            (record.versions.length > 1 && record.versions.reduce((sum, v) => sum + v.bytes, 0) > CHANNEL_BYTES)) {
            record.versions.shift();
        }
        catalog[id] = record;
        const total = Object.values(catalog).reduce((sum, entry) =>
            sum + entry.versions.reduce((bytes, version) => bytes + version.bytes, 0), 0);
        if (total > TOTAL_BYTES) throw new Error('Recovery storage is full. Export and remove old recovery versions before saving.');
        const transaction = { number, oldNumber, channel, catalog };
        await atomicJson(this.journalFile, transaction);
        try { await this.apply(transaction); }
        catch (error) {
            // Block later operations until the journal has been recovered.
            this.ready = this.apply(transaction);
            this.ready.catch(() => {});
            throw error;
        }
        // Garbage collection cannot turn a completed durable save into a failed save.
        await this.collect().catch(error => console.error('Recovery snapshot cleanup failed:', error.message));
        return channel;
    }

    async collect(startup = false) {
        const retained = new Set(Object.values(this.catalog).flatMap(record => record.versions.map(v => v.file)));
        for (const name of await fs.readdir(this.folder)) {
            if (/^[a-f0-9-]+\.version\.json$/.test(name) && !retained.has(name)) await fs.unlink(path.join(this.folder, name));
            if (startup && /^(?:[a-f0-9-]+\.version|catalog|pending)\.json\.[a-f0-9-]{36}\.tmp$/.test(name)) {
                await fs.unlink(path.join(this.folder, name));
            }
        }
        if (startup) {
            for (const name of await fs.readdir(this.db.folder)) {
                if (/^\d+\.json\.[a-f0-9-]{36}\.tmp$/.test(name)) await fs.unlink(path.join(this.db.folder, name));
            }
        }
    }

    async removeVersion(id, revision) {
        return this.run(async () => {
            const record = this.record(id);
            if (!record || !record.versions.some(v => v.revision === revision)) return false;
            if (record.versions.at(-1).revision === revision) throw new Error('Keep the most recent recovery version.');
            const catalog = clone(this.catalog);
            catalog[id].versions = catalog[id].versions.filter(v => v.revision !== revision);
            await atomicJson(this.catalogFile, catalog);
            this.catalog = catalog;
            await this.collect();
            return true;
        });
    }

    async removeDeleted(id) {
        return this.run(async () => {
            const record = this.record(id);
            if (!record) return false;
            if (!record.deleted) throw conflict('Only deleted-channel recovery can be permanently removed.');
            const catalog = clone(this.catalog);
            delete catalog[id];
            await atomicJson(this.catalogFile, catalog);
            this.catalog = catalog;
            await this.collect();
            return true;
        });
    }

    async versions(id) {
        return this.run(() => {
            const record = this.record(id);
            return record ? clone({ ...record, versions: record.versions.map(({ file, ...version }) => version).reverse() }) : null;
        });
    }

    async version(id, revision) {
        return this.run(async () => {
            const record = this.record(id);
            const entry = record && record.versions.find(version => version.revision === revision);
            return entry ? readJson(path.join(this.folder, entry.file), null) : null;
        });
    }

    record(id) {
        return typeof id === 'string' && Object.hasOwn(this.catalog, id) ? this.catalog[id] : null;
    }

    async deletedChannelState(id) {
        // The caller already owns run's mutation lock; do not acquire it again.
        const record = this.record(id);
        if (!record || !record.deleted) throw conflict();
        const entry = record.versions.at(-1);
        const channel = entry && await readJson(path.join(this.folder, entry.file), null);
        if (!channel) throw new Error('The latest deleted-channel recovery state is unavailable.');
        return channel;
    }

    async deleted() {
        return this.run(() => Object.values(this.catalog).filter(record => record.deleted)
            .map(({ id, number, versions }) => ({ id, number, latest: versions.at(-1) && { ...versions.at(-1), file: undefined } })));
    }
}

module.exports = { ChannelRecovery, atomicJson, conflict };
