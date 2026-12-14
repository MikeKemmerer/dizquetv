const SLACK = require('./constants').SLACK;

let cache = {};
let playbackLeases = {};

let fillerPlayTimeCache = {};
let configCache = {};
let numbers = null;

async function getChannelConfig(channelDB, channelId) {
    //with lazy-loading
     
    if ( typeof(configCache[channelId]) === 'undefined') {
        let channel = await channelDB.getChannel(channelId)
        if (channel == null) {
            configCache[channelId]  = [];
        } else {
            configCache[channelId] = [channel];
        }
    }
    return configCache[channelId];
}

async function getAllNumbers(channelDB) {
    if (numbers === null) {
        let n = await channelDB.getAllChannelNumbers();
        numbers = n;
    }
    return numbers;
}

async function getAllChannels(channelDB) {
    let channelNumbers = await getAllNumbers(channelDB);
    return (await Promise.all( channelNumbers.map( async (x) => {
        return (await getChannelConfig(channelDB, x))[0];
    }) )).filter( (channel) => {
        if (channel == null) {
            console.error("Found a null channel " + JSON.stringify(channelNumbers) );
            return false;
        }
        if ( typeof(channel) === "undefined") {
            console.error("Found a undefined channel " + JSON.stringify(channelNumbers) );
            return false;
        }
        if ( typeof(channel.number) === "undefined") {
            console.error("Found a channel without number " + JSON.stringify(channelNumbers) );
            return false;
        }

        return true;
    } );
}


function saveChannelConfig(number, channel, { preservePlayback = false } = {}) {
    configCache[number] = [channel];
    if (!preservePlayback) delete playbackLeases[number];
    
    // flush the item played cache for the channel and any channel in its
    // redirect chain
    if (!preservePlayback && typeof(cache[number]) !== 'undefined') {
        let lineupItem = cache[number].lineupItem;
        for (let i = 0; i < lineupItem.redirectChannels.length; i++) {
            delete cache[ lineupItem.redirectChannels[i].number ];
            delete playbackLeases[lineupItem.redirectChannels[i].number];
        }
        delete cache[number];

    }
    numbers = null;
}

function invalidateChannelConfig(number) {
    delete configCache[number];
    numbers = null;
}

function getCurrentLineupItem(channelId, t1, { exactBoundaries = false } = {}) {
    if (typeof(cache[channelId]) === 'undefined') {
        return null;
    }
    let recorded = cache[channelId];
    let lineupItem =  JSON.parse( JSON.stringify(recorded.lineupItem) );
    let diff = t1 - recorded.t0;
    const strict = lineupItem.exactBounds === true;
    if (strict && diff < 0) return null;
    const tail = strict || exactBoundaries ? 1 : SLACK;
    let rem = lineupItem.duration - lineupItem.start;
    if (typeof(lineupItem.streamDuration) !== 'undefined') {
        rem = Math.min(rem, lineupItem.streamDuration);
    }
    if (!strict && (diff <= SLACK) && (diff + SLACK < rem)) {
        //closed the stream and opened it again let's not lose seconds for
        //no reason
        let originalT0 = recorded.lineupItem.originalT0;
        if (typeof(originalT0) === 'undefined') {
            originalT0 = recorded.t0;
        }
        if (t1 - originalT0 <= SLACK) {
            lineupItem.originalT0 = originalT0;
            return lineupItem;
        }
    }
   
    lineupItem.start += diff;
    if (typeof(lineupItem.streamDuration)!=='undefined') {
        lineupItem.streamDuration -= diff;
        if (lineupItem.streamDuration < tail) { //let's not waste time playing some loose seconds
            return null;
        }
    }
    if(lineupItem.start + tail > lineupItem.duration) {
        return null;
    }
    return lineupItem;
}

function getPlaybackDeadline(channelId) {
    const lease = getPlaybackLease(channelId);
    return lease ? lease.deadline : rawPlaybackDeadline(channelId);
}

function rawPlaybackDeadline(channelId) {
    const recorded = cache[channelId];
    if (!recorded) return null;
    return lineupDeadline(recorded.t0, recorded.lineupItem);
}

function lineupDeadline(t0, item) {
    const remaining = Math.min(item.duration - item.start,
        item.streamDuration === undefined ? Infinity : item.streamDuration);
    return Number.isFinite(remaining) && remaining > 0 ? t0 + remaining : null;
}

function getPlaybackLease(channelId) {
    const entries = playbackLeases[channelId] ? [...playbackLeases[channelId].values()] : [];
    if (!entries.length) return null;
    const longest = entries.reduce((a, b) => a.deadline >= b.deadline ? a : b);
    return JSON.parse(JSON.stringify({ ...longest, entries }));
}
function getProgramKey(program) {
    if (typeof program.generatedClipId === 'string') return `generated|${program.generatedClipId}`;
    let serverKey = "!unknown!";
    if (typeof(program.serverKey) !== 'undefined') {
        if (typeof(program.serverKey) !== 'undefined') {
            serverKey = "plex|" + program.serverKey;
        }
    }
    let programKey = "!unknownProgram!";
    if (typeof(program.key) !== 'undefined') {
        programKey = program.key;
    }
    return serverKey + "|" + programKey;
}


function getFillerKey(channelId, fillerId) {
    return channelId + "|" + fillerId;
}



function recordProgramPlayTime(programPlayTime, channelId, lineupItem, t0, preserveCooldown) {
    let remaining;
    if ( typeof(lineupItem.streamDuration) !== 'undefined') {
        remaining = lineupItem.streamDuration;
    } else {
        remaining = lineupItem.duration - lineupItem.start;
    }
    const end = t0 + remaining;
    if (!preserveCooldown || end > getProgramLastPlayTime(programPlayTime, channelId, lineupItem)) {
        setProgramLastPlayTime(programPlayTime, channelId, lineupItem, end);
    }
    if (typeof(lineupItem.fillerId) !== 'undefined') {
        const key = getFillerKey(channelId, lineupItem.fillerId);
        fillerPlayTimeCache[key] = preserveCooldown ? Math.max(end, fillerPlayTimeCache[key] ?? 0) : end;
    }
}

function setProgramLastPlayTime(programPlayTime, channelId, lineupItem, t) {
    let programKey = getProgramKey(lineupItem);
    programPlayTime.update(channelId, programKey, t);
}

function getProgramLastPlayTime(programPlayTime, channelId, program) {
    let programKey = getProgramKey(program);
    return programPlayTime.getProgramLastPlayTime(channelId, programKey);
}

function getFillerLastPlayTime(channelId, fillerId) {
    let v = fillerPlayTimeCache[ getFillerKey(channelId, fillerId) ];
    if (typeof(v) === 'undefined') {
        return 0;
    } else {
        return v;
    }
}

function recordPlayback(programPlayTime, channelId, t0, lineupItem, { cacheLineup = true, preserveCooldown = false } = {}) {
    recordProgramPlayTime(programPlayTime, channelId, lineupItem, t0, preserveCooldown);
    
    if (cacheLineup) cache[channelId] = { t0, lineupItem };
    const deadline = lineupDeadline(t0, lineupItem);
    if (deadline !== null) {
        const leases = playbackLeases[channelId] || new Map();
        for (const [key, lease] of leases) if (lease.deadline <= t0) leases.delete(key);
        const ref = lineupItem._sourceRef, key = ref ? `${ref.generation}:${ref.entry}` : '!unowned';
        if (!leases.has(key) || deadline >= leases.get(key).deadline) {
            leases.set(key, { deadline, ref: ref ? { ...ref } : null });
        }
        playbackLeases[channelId] = leases;
    }
}

function clearPlayback(channelId) {
    delete cache[channelId];
    delete playbackLeases[channelId];
}

function forgetGeneratedClip(id) {
    for (const number of Object.keys(cache)) {
        if (cache[number].lineupItem.generatedClipId === id) delete cache[number];
    }
}

function clear() {
    //it's not necessary to clear the playback cache and it may be undesirable
    configCache = {};
    cache = {};
    playbackLeases = {};
    numbers = null;
}

module.exports = {
    getCurrentLineupItem: getCurrentLineupItem,
    getPlaybackDeadline: getPlaybackDeadline,
    getPlaybackLease: getPlaybackLease,
    recordPlayback: recordPlayback,
    clear: clear,
    getProgramLastPlayTime: getProgramLastPlayTime,
    getAllChannels: getAllChannels,
    getAllNumbers: getAllNumbers,
    getChannelConfig: getChannelConfig,
    saveChannelConfig: saveChannelConfig,
    invalidateChannelConfig: invalidateChannelConfig,
    getFillerLastPlayTime: getFillerLastPlayTime,
    clearPlayback: clearPlayback,
    forgetGeneratedClip,
}
