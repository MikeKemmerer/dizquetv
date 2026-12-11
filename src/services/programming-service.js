
const helperFuncs = require("../helperFuncs");

/* Tells us what is or should be playing in some channel
   If the channel is a an on-demand channel and is paused, resume the channel.
   Before running the logic.

   This hub for the programming logic used to be helperFuncs.getCurrentProgramAndTimeElapsed.

   This class will still call that function, but this should be the entry point
   for that logic.

   Eventually it looks like a good idea to move that logic here.

*/

class ProgrammingService
{
    /****
     *
     **/
    constructor(onDemandService, sourceGenerations = null) {
        this.onDemandService = onDemandService;
        this.sourceGenerations = sourceGenerations;
    }

    async prepareChannel(moment, channel) {
        if (!channel || !this.sourceGenerations || !channel._sourceAutomation || !channel._sourceAutomation.enabled) return channel;
        return this.sourceGenerations.forPlayback(channel.number, moment);
    }

    getCurrentProgramAndTimeElapsed(moment, channel, { exactBoundaries = false } = {}) {
        channel = this.onDemandService.activateChannelIfNeeded(moment, channel);
        if (this.sourceGenerations) channel = this.sourceGenerations.guard(channel, moment);
        return helperFuncs.getCurrentProgramAndTimeElapsed(moment, channel, {
            exactBoundaries: exactBoundaries || Boolean(channel._sourceAutomation && channel._sourceAutomation.enabled),
        });
    }

    async finishPlayback(number, lineupItem, outcome) {
        if (!this.sourceGenerations || !lineupItem || !lineupItem._sourceRef) return;
        const remaining = lineupItem.duration - lineupItem.start;
        const streamed = lineupItem.streamDuration === undefined ? remaining : lineupItem.streamDuration;
        return this.sourceGenerations.complete(number, lineupItem._sourceRef, {
            successful: Boolean(outcome && outcome.successful === true),
            reachedEnd: Number.isFinite(remaining) && remaining > 0 && streamed >= remaining,
        });
    }



}

module.exports = ProgrammingService
