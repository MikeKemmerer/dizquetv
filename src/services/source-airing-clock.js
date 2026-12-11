const crypto = require('crypto');

const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const signature = program => [
    program.key, program.serverKey, program.duration, program._sourceRef, program.isOffline,
    program.channel, program.plexFile, program.file, program.type, program.ratingKey,
];
const programHash = programs => hash(programs.map(signature));

function ownsPrograms(channel) {
    const active = channel._sourceAutomation && channel._sourceAutomation.active;
    if (!active || active.detached || !active.programHash || !Array.isArray(channel.programs) ||
        !Array.isArray(active.entries) || active.entries.length > 40000 ||
        channel.programs.length !== active.entries.length || !channel.programs.length ||
        !Number.isSafeInteger(active.clockIndex) || active.clockIndex < 0 || active.clockIndex > active.entries.length) return false;
    const onDemand = Boolean(channel.onDemand && channel.onDemand.isOnDemand);
    if (active.accounting !== (onDemand ? 'completion' : 'clock')) return false;
    let end = active.startedAt;
    for (const entry of active.entries) {
        if (!entry || !Number.isSafeInteger(entry.duration) || entry.duration <= 0 ||
            entry.start !== end || entry.end !== end + entry.duration) return false;
        end = entry.end;
    }
    if (end !== active.end) return false;
    const first = channel.programs[0]._sourceRef;
    if (!first || !Number.isSafeInteger(first.entry) || first.entry < 0 || first.entry >= active.entries.length) return false;
    for (let index = 0; index < channel.programs.length; index++) {
        const program = channel.programs[index], ref = program._sourceRef;
        if (!ref || ref.generation !== active.id || ref.channelId !== channel._channelId ||
            ref.entry !== (first.entry + index) % active.entries.length ||
            program.duration !== active.entries[ref.entry].duration) return false;
    }
    const start = (channel.programs.length - first.entry) % channel.programs.length;
    const ordered = channel.programs.slice(start).concat(channel.programs.slice(0, start));
    if (programHash(ordered) !== active.programHash) return false;
    return onDemand || first.entry === 0 && Date.parse(channel.startTime) === active.startedAt;
}

function endOfGeneration(channel, lease) {
    const active = channel._sourceAutomation && channel._sourceAutomation.active;
    if (!ownsPrograms(channel)) return null;
    const breaks = channel._hardBreaks;
    if (breaks?.generation === active.id) {
        const clock = breaks.clock;
        if (!clock?.running || clock.cursor.index !== channel.programs.length || clock.cursor.breakRemaining) return null;
        return Math.max(clock.at, lease?.ref?.generation === active.id ? lease.deadline : clock.at);
    }
    let end = active.end;
    if (channel.onDemand && channel.onDemand.isOnDemand) {
        if (channel.onDemand.paused) return null;
        end = Date.parse(channel.startTime);
        for (const program of channel.programs) {
            end += program.duration;
            if (program._sourceRef.entry === active.entries.length - 1) break;
        }
    }
    if (lease && lease.ref && lease.ref.generation === active.id) end = Math.max(end, lease.deadline);
    return Number.isSafeInteger(end) ? end : null;
}

function exhausted(channel, now, lease) {
    const active = channel._sourceAutomation && channel._sourceAutomation.active;
    if (!active || !ownsPrograms(channel)) return false;
    const end = endOfGeneration(channel, lease);
    return active.exhausted === true || end !== null && now >= end;
}

function applyEntry(state, index, cursors = new Map()) {
    const active = state.active, entry = active.entries[index];
    if (entry.kind === 'media') {
        let cached = cursors.get(entry.sourceId);
        if (!cached) {
            const cursor = state.airedState.sources[entry.sourceId] || { seen: [], repeatSeen: [], cycle: 0 };
            state.airedState.sources[entry.sourceId] = cursor;
            cached = { cursor, seen: new Set(cursor.seen), repeats: new Set(cursor.repeatSeen) };
            cursors.set(entry.sourceId, cached);
        }
        const { cursor, seen } = cached;
        if (!seen.has(entry.itemId)) { seen.add(entry.itemId); cursor.seen.push(entry.itemId); }
        if (entry.phase === 'repeat' && entry.cycle >= cursor.cycle) {
            if (entry.cycle > cursor.cycle) {
                cursor.cycle = entry.cycle; cursor.repeatSeen = []; cached.repeats = new Set();
            }
            if (!cached.repeats.has(entry.itemId)) { cached.repeats.add(entry.itemId); cursor.repeatSeen.push(entry.itemId); }
        }
    }
    if (index > active.lastCompleted) {
        active.lastCompleted = index;
        state.airedState.mixIndex = entry.mixIndexAfter;
        state.airedState.drawIndex = entry.drawIndexAfter;
    }
}

function settle(channel, now, lease) {
    if (!Number.isSafeInteger(now)) throw new Error('Invalid source-airing clock.');
    const state = channel._sourceAutomation, active = state && state.active;
    if (!active || !ownsPrograms(channel)) return false;
    let changed = false;
    if (active.accounting === 'clock' && !(channel.onDemand && channel.onDemand.isOnDemand)) {
        let index = active.clockIndex || 0;
        const cursors = new Map(), completed = new Set(active.completed);
        const leases = lease ? lease.entries || [lease] : [];
        const blocked = new Set(leases.filter(item => item.ref && item.ref.generation === active.id &&
            item.deadline > now).map(item => item.ref.entry));
        const breaks = channel._hardBreaks;
        const position = breaks?.generation === active.id ? breaks.clock?.cursor.index ?? 0 : null;
        // A bound generation counts the saved content cursor, not time spent in a break.
        while (index < active.entries.length && (position === null ? active.entries[index].end <= now : index < position)) {
            if (blocked.has(index)) break;
            if (!completed.has(index)) applyEntry(state, index, cursors);
            index++;
            changed = true;
        }
        if (changed) active.clockIndex = index;
    }
    if (!active.exhausted && exhausted(channel, now, lease)) {
        active.exhausted = true;
        changed = true;
    }
    if (changed) state.airedRevision = crypto.randomUUID();
    if (changed && Buffer.byteLength(JSON.stringify(state)) > 16 * 1024 * 1024) {
        const error = new Error('GENERATION_STORAGE_LIMIT');
        error.code = 'GENERATION_STORAGE_LIMIT';
        throw error;
    }
    return changed;
}

module.exports = { applyEntry, endOfGeneration, exhausted, ownsPrograms, programHash, settle };
