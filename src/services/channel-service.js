const events = require('events')
const channelCache = require("../channel-cache");
const { ChannelRecovery } = require('./channel-recovery');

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

    constructor(channelDB) {
        super();
        this.channelDB = channelDB;
        this.onDemandService = null;
        this.recovery = channelDB.folder ? new ChannelRecovery(channelDB) : null;
    }

    setOnDemandService(onDemandService) {
        this.onDemandService = onDemandService;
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
            channel = await this.recovery.commit(number, channel, {
                originalNumber: options && options.atomicRenumber ? originalNumber : number,
                expected: options && options.expected,
                runtime: options && options.ignoreOnDemand === true,
            });
        } else await this.channelDB.saveChannel( number, channel );
        if (options && options.atomicRenumber && originalNumber !== number) channelCache.clear();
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