const events = require('events')
const channelCache = require("../channel-cache");
const { ChannelRecovery, conflict } = require('./channel-recovery');
const airingClock = require('./source-airing-clock');

function channelNumber(value) {
    if (typeof value === 'string') {
        if (!/^(0|[1-9][0-9]*)$/.test(value)) throw invalidChannelNumber();
        value = Number(value);
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw invalidChannelNumber();
    }
    return value;
}

function invalidChannelNumber() {
    const error = new Error('Invalid channel number');
    error.code = 'INVALID_CHANNEL_NUMBER';
    return error;
}

class ChannelService extends events.EventEmitter {

    constructor(channelDB, options) {
        super();
        this.channelDB = channelDB;
        this.onDemandService = null;
        this.recovery = channelDB.folder ? new ChannelRecovery(channelDB, options) : null;
        this.fillerDecisions = new Map();
    }

    recordFillerDecision(channel, decision) {
        if (!this.recovery || !decision.outcome) return;
        const key = `${channel.number}:${this.recovery.channelId(channel)}`;
        const last = this.fillerDecisions.get(key);
        if (last && last.at > decision.at) return;
        this.fillerDecisions.delete(key);
        this.fillerDecisions.set(key, decision);
        if (this.fillerDecisions.size > 128) {
            this.fillerDecisions.delete(this.fillerDecisions.keys().next().value);
        }
    }

    clearFillerDecision(number) {
        for (const key of this.fillerDecisions.keys()) {
            if (key.startsWith(`${number}:`)) this.fillerDecisions.delete(key);
        }
    }

    async getFillerDecision(number) {
        number = channelNumber(number);
        const channel = await this.getChannel(number);
        if (!channel || !this.recovery) return null;
        const id = this.recovery.channelId(channel);
        return { id, instance: this.recovery.instance, decision: this.fillerDecisions.get(`${number}:${id}`) ?? null };
    }

    setOnDemandService(onDemandService) {
        this.onDemandService = onDemandService;
    }

    async updateSourceState(number, update, expected) {
        number = channelNumber(number);
        if (!this.recovery) throw new Error('Followed sources require durable channel storage.');
        return this.recovery.run(async () => {
            const current = await this.channelDB.getChannel(number);
            if (!current) { const error = new Error('Channel not found'); error.code = 'ENOENT'; throw error; }
            const identity = { ...this.recovery.identity(current), instance: this.recovery.instance };
            if (expected && (expected.id !== identity.id || expected.revision !== identity.revision ||
                expected.instance !== identity.instance)) throw conflict();
            const state = await update(JSON.parse(JSON.stringify(current)), identity);
            const channel = await this.recovery.commit(number, current, { expected: identity, sourceState: state });
            // Queue discovery is not a schedule edit: do not flush a viewer's
            // cached playhead, run on-demand fixups or emit a playback update.
            channelCache.saveChannelConfig(number, channel, { preservePlayback: true });
            return channel;
        }).catch(error => { channelCache.invalidateChannelConfig(number); throw error; });
    }

    async updateAutomationState(number, update, { expected, configuration = false, notify = false, clockNow } = {}) {
        number = channelNumber(number);
        if (!this.recovery) throw new Error('Source automation requires durable channel storage.');
        return this.recovery.run(async () => {
            const current = await this.channelDB.getChannel(number);
            if (!current) { const error = new Error('Channel not found'); error.code = 'ENOENT'; throw error; }
            const identity = { ...this.recovery.identity(current), instance: this.recovery.instance };
            if (expected && (expected.id !== identity.id || expected.revision !== identity.revision ||
                expected.instance !== identity.instance)) throw conflict();
            const clockChanged = airingClock.settle(current,
                clockNow === undefined ? this.recovery.now() : clockNow, channelCache.getPlaybackLease(number));
            const result = await update(JSON.parse(JSON.stringify(current)), identity);
            if (!result && !clockChanged) return current;
            if (result && result.patch && Object.keys(result.patch).some(key => !['startTime', 'programs', 'onDemand'].includes(key))) {
                throw new Error('Unsupported source automation channel patch.');
            }
            const channel = result && result.patch ? cleanUpChannel({ ...current, ...result.patch }) : current;
            const saved = await this.recovery.commit(number, channel, {
                expected: identity, runtime: !(result && configuration),
                automationState: result ? result.state : current._sourceAutomation,
                ...(result?.hardBreakState ? { hardBreakState: result.hardBreakState } : {}),
            });
            channelCache.saveChannelConfig(number, saved, { preservePlayback: true });
            if (notify && result) this.emit('channel-update', { channelNumber: number, channel: saved,
                ignoreOnDemand: true, preservePlayback: true });
            return saved;
        }).catch(error => { channelCache.invalidateChannelConfig(number); throw error; });
    }

    async updateHardBreakState(number, expected, update, { configuration = false, clockNow } = {}) {
        number = channelNumber(number);
        if (!this.recovery) throw new Error('Hard breaks require durable channel storage.');
        return this.recovery.run(async () => {
            const current = await this.channelDB.getChannel(number);
            if (!current) { const error = new Error('Channel not found'); error.code = 'ENOENT'; throw error; }
            const identity = { ...this.recovery.identity(current), instance: this.recovery.instance };
            if (!expected || expected.id !== identity.id || expected.revision !== identity.revision ||
                expected.instance !== identity.instance) throw conflict();
            const state = await update(current);
            if (state === current._hardBreaks) return current;
            const settlement = { ...current, _hardBreaks: state };
            const landed = state?.generation && airingClock.settle(settlement,
                clockNow ?? this.recovery.now(), channelCache.getPlaybackLease(number));
            const saved = await this.recovery.commit(number, current, {
                expected: identity, runtime: !configuration, hardBreakState: state, clockNow,
                ...(landed ? { automationState: settlement._sourceAutomation } : {}),
            });
            channelCache.saveChannelConfig(number, saved, { preservePlayback: !configuration });
            if (configuration || current._hardBreaks?.clock?.running !== state?.clock?.running) {
                this.emit('channel-update', { channelNumber: number, channel: saved,
                    ignoreOnDemand: !configuration, preservePlayback: !configuration });
            }

            return saved;
        }).catch(error => { channelCache.invalidateChannelConfig(number); throw error; });
    }

    async setGeneratedChannel(number, expected, generatedState) {
        number = channelNumber(number);
        return this.recovery.run(async () => {
            const channel = await this.channelDB.getChannel(number);
            if (!channel) { const error = new Error('Channel not found'); error.code = 'ENOENT'; throw error; }
            if (generatedState && (channel._sourceAutomation?.enabled || channel._hardBreaks || channel.onDemand?.isOnDemand)) {
                throw new RangeError('Turn off followed sources, scheduled breaks, and on-demand mode first.');
            }

            const saved = await this.recovery.commit(number, channel, { expected, generatedState });
            channelCache.saveChannelConfig(number, saved);
            this.emit('channel-update', { channelNumber: number, channel: saved });
            return saved;
        });
    }

    // Called while the channel recovery lock is held by the filler deletion.
    async saveGeneratedClipRemoval(channel, activeBreak) {
        const options = {};
        if (activeBreak) {
            options.hardBreakState = { ...channel._hardBreaks };
            delete options.hardBreakState.clip;
        }
        const saved = await this.recovery.commit(channel.number, channel, options);
        channelCache.saveChannelConfig(channel.number, saved, { preservePlayback: true });
        this.emit('channel-update', { channelNumber: channel.number, channel: saved,
            ignoreOnDemand: true, preservePlayback: true });
    }

    async saveChannel(number, channelJson, options) {
        if (this.recovery && !(options && options.locked)) {
            return this.recovery.run(() => this.saveChannel(number, channelJson, { ...options, locked: true }))
                .catch(error => { channelCache.clear(); throw error; });
        }
        number = channelNumber(number);
        channelJson = JSON.parse(JSON.stringify(channelJson));
        const hasOriginalNumber = channelJson != null &&
            Object.prototype.hasOwnProperty.call(channelJson, '_originalChannelNumber');
        const originalNumber = hasOriginalNumber
            ? channelNumber(channelJson._originalChannelNumber) : number;
        const previousNumber = options && options.allowRenumber ? originalNumber : number;
        let previousChannel = null;
        if (this.onDemandService != null && (!options || options.ignoreOnDemand !== true)) {
            const existing = await this.getChannel(previousNumber);
            previousChannel = existing == null ? null : JSON.parse(JSON.stringify(existing));
        }
        let channel = cleanUpChannel(channelJson);
        if (options?.ignoreOnDemand !== true && this.assertGeneratedClips) {
            await this.assertGeneratedClips(channel.fallback);
            await this.assertGeneratedClips(channel.programs);
        }
        if (options?.generatedState && !channel.programs.length) {
            channel.duration = 24 * 60 * 60 * 1000;
            channel.programs = [{ isOffline: true, duration: channel.duration }];
        }
        delete channel._originalChannelNumber;
        let ignoreOnDemand = true;
        if (
            (this.onDemandService != null)
            &&
            ( (typeof(options) === 'undefined') || (options.ignoreOnDemand !== true) )
        ) {
            ignoreOnDemand = false;
            this.onDemandService.fixupChannelBeforeSave( channel, previousChannel, previousNumber );
        }
        if (this.recovery) {
            const configuration = options && options.sourceConfiguration
                ? await options.sourceConfiguration(channel, originalNumber) : {};
            channel = await this.recovery.commit(number, channel, {
                originalNumber: options && options.atomicRenumber ? originalNumber : number,
                expected: options && options.expected,
                runtime: options && options.ignoreOnDemand === true,
                ...(options?.generatedState ? { generatedState: options.generatedState } : {}),
                ...configuration,
            });
        } else await this.channelDB.saveChannel( number, channel );
        if (options && options.atomicRenumber && originalNumber !== number) {
            this.clearFillerDecision(originalNumber);
            this.clearFillerDecision(number);
            channelCache.clear();
        }
        channelCache.saveChannelConfig( number, channel);

        this.emit('channel-update', { channelNumber: number,  channel: channel, ignoreOnDemand: ignoreOnDemand} );
        if (options && options.atomicRenumber && originalNumber !== number) {
            this.emit('channel-update', { channelNumber: originalNumber, channel: null });
        }
        return channel;
    }

    async deleteChannel(number, options) {
        if (this.recovery && !(options && options.locked)) {
            return this.recovery.run(() => this.deleteChannel(number, { ...options, locked: true }))
                .catch(error => { channelCache.clear(); throw error; });
        }
        number = channelNumber(number);
        if (this.recovery) await this.recovery.commit(number, null, { expected: options && options.expected });
        else await this.channelDB.deleteChannel( number );
        this.clearFillerDecision(number);
        this.emit('channel-update', { channelNumber: number,  channel: null} );

        channelCache.clear();
    }

    async getChannel(number) {
        if (this.recovery) await this.recovery.ready;
        let lis = await channelCache.getChannelConfig(this.channelDB, number)
        if ( lis == null || lis.length !== 1) {
            return null;
        }
        return lis[0];
    }

    async getAllChannelNumbers() {
        if (this.recovery) await this.recovery.ready;
        return await channelCache.getAllNumbers(this.channelDB);
    }

    async getAllChannels() {
        if (this.recovery) await this.recovery.ready;
        return await channelCache.getAllChannels(this.channelDB);
    }


}


function cleanUpProgram(program) {
    delete program.start
    delete program.stop
    delete program.streams;
    delete program.durationStr;
    delete program.commercials;
    if (
      (typeof(program.duration) === 'undefined')
      ||
      (program.duration <= 0)
    ) {
      console.error(`Input contained a program with invalid duration: ${program.duration}. This program has been deleted`);
      return [];
    }
    if (! Number.isInteger(program.duration) ) {
      console.error(`Input contained a program with invalid duration: ${program.duration}. Duration got fixed to be integer.`);
      program.duration = Math.ceil(program.duration);
    }
    return [ program ];
}

function cleanUpChannel(channel) {
    if (
      (typeof(channel.groupTitle) === 'undefined')
      ||
      (channel.groupTitle === '')
    ) {
      channel.groupTitle = "dizqueTV";
    }
    channel.programs = channel.programs.flatMap( cleanUpProgram );
    delete channel.fillerContent;
    delete channel.filler;
    channel.fallback = channel.fallback.flatMap( cleanUpProgram );
    channel.duration = 0;
    for (let i = 0; i < channel.programs.length; i++) {
      channel.duration += channel.programs[i].duration;
    }
    return channel;

}


module.exports = ChannelService