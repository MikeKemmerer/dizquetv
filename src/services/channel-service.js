const events = require('events')
const channelCache = require("../channel-cache");

function channelNumber(value) {
    if (typeof value === 'string') {
        if (!/^(0|[1-9][0-9]*)$/.test(value)) throw invalidChannelNumber();
        value = Number(value);
    }
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 9999) {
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
    }

    setOnDemandService(onDemandService) {
        this.onDemandService = onDemandService;
    }

    async saveChannel(number, channelJson, options) {
        number = channelNumber(number);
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
        channelCache.saveChannelConfig( number, channel);
        await this.channelDB.saveChannel( number, channel );

        this.emit('channel-update', { channelNumber: number,  channel: channel, ignoreOnDemand: ignoreOnDemand} );
    }

    async deleteChannel(number) {
        number = channelNumber(number);
        await this.channelDB.deleteChannel( number );
        this.emit('channel-update', { channelNumber: number,  channel: null} );

        channelCache.clear();
    }

    async getChannel(number) {
        let lis = await channelCache.getChannelConfig(this.channelDB, number)
        if ( lis == null || lis.length !== 1) {
            return null;
        }
        return lis[0];
    }

    async getAllChannelNumbers() {
        return await channelCache.getAllNumbers(this.channelDB);
    }

    async getAllChannels() {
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