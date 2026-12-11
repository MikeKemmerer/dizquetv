const { calendar, DAY } = require('./broadcast-calendar');

const MAX_HORIZON = 7 * DAY;
const MAX_SEGMENTS = 40000;
const MAX_BREAK = 30 * 60000;
const MAX_INSTANT = 8640000000000000 - 2 * DAY;

const integer = (value, min, max = Number.MAX_SAFE_INTEGER) =>
    Number.isSafeInteger(value) && value >= min && value <= max;

function wallEvents(start, end, wallClock, timeZone) {
    if (!Array.isArray(wallClock) || wallClock.length > 32) throw new RangeError('Invalid wall-clock rules.');
    const minutes = new Set();
    for (const { minute, duration } of wallClock) {
        if (!integer(minute, 0, 1439) || !integer(duration, 1000, MAX_BREAK) || minutes.has(minute)) {
            throw new RangeError('Invalid or duplicate wall-clock rule.');
        }
        minutes.add(minute);
    }
    if (!wallClock.length) return [];
    const dates = calendar(timeZone);
    const first = dates.parts(start);
    const last = dates.parts(end - 1);
    const dayKey = date => Date.UTC(date.year, date.month - 1, date.day);
    const events = [];
    for (let day = first; dayKey(day) <= dayKey(last); day = dates.addDays(day, 1)) {
        for (const { minute, duration } of wallClock) {
            const [at] = dates.resolve(day, minute);
            if (at >= start && at < end) events.push({ at, duration });
        }
    }
    return events.sort((a, b) => a.at - b.at);
}

function planHardBreaks({ start, end, programs, wallClock = [], timeZone, elapsedContent,
    cursor = { index: 0, offset: 0, content: 0, breakRemaining: 0 }, firstOnly = false, finite = false }) {
    if (!integer(start, 0, MAX_INSTANT) || !integer(end, start + 1, start + MAX_HORIZON) ||
        end > MAX_INSTANT || !Array.isArray(programs) || programs.length === 0 ||
        programs.length > 50000 || programs.some(program => !program || !integer(program.duration, 1))) {
        throw new RangeError('Invalid hard break timeline.');
    }
    if (elapsedContent && (!integer(elapsedContent.interval, 1000) ||
        !integer(elapsedContent.duration, 1000, MAX_BREAK))) throw new RangeError('Invalid elapsed-content rule.');
    const interval = elapsedContent ? elapsedContent.interval : Infinity;
    let { index, offset, content, breakRemaining } = cursor;
    if (!integer(index, 0, programs.length - (finite ? 0 : 1)) ||
        !integer(offset, 0, index === programs.length ? 0 : programs[index].duration - 1) ||
        (index === programs.length && breakRemaining !== 0) ||
        !integer(content, 0, elapsedContent ? interval : 0) || !integer(breakRemaining, 0, MAX_BREAK) ||
        (breakRemaining > 0 && content === interval)) throw new RangeError('Invalid hard break cursor.');

    const events = wallEvents(start, end, wallClock, timeZone);
    const segments = [];
    let eventIndex = 0;
    let now = start;
    while (now < end) {
        if (segments.length >= MAX_SEGMENTS) throw new RangeError('Too many hard break segments.');
        if (index === programs.length) {
            segments.push({ kind: 'hold', start: now, duration: end - now });
            break;
        }
        while (events[eventIndex]?.at < now) eventIndex++;
        const event = events[eventIndex];
        if (!breakRemaining && (event?.at === now || content === interval)) {
            // A fixed and elapsed trigger at the same instant occupy a single
            // break. An active break owns its half-open interval.
            breakRemaining = event?.at === now ? event.duration : elapsedContent.duration;
            if (content === interval) content = 0;
        }
        if (breakRemaining) {
            const duration = Math.min(end - now, breakRemaining);
            segments.push({ kind: 'break', start: now, duration });
            breakRemaining -= duration;
            now += duration;
            if (firstOnly) break;
            continue;
        }
        const program = programs[index];
        const counts = Boolean(elapsedContent && !program.isOffline);
        const duration = Math.min(end - now, program.duration - offset,
            (event?.at ?? Infinity) - now, counts ? interval - content : Infinity);
        segments.push({ kind: 'program', start: now, duration, index, offset });
        if (counts) content += duration;
        offset += duration;
        now += duration;
        if (offset === program.duration) {
            index = finite ? index + 1 : (index + 1) % programs.length;
            offset = 0;
        }
        if (firstOnly) break;
    }
    return { segments, cursor: { index, offset, content, breakRemaining } };
}

function transitionOnDemandBreakClock(rules, state, now, running) {
    if (!integer(state.at, 0) || !integer(now, state.at) ||
        typeof state.running !== 'boolean' || typeof running !== 'boolean') {
        throw new RangeError('Invalid on-demand break clock transition.');
    }
    const plan = state.running && now > state.at
        ? planHardBreaks({ ...rules, start: state.at, end: now, cursor: state.cursor })
        : { segments: [], cursor: state.cursor };
    return { segments: plan.segments, state: { at: now, running, cursor: plan.cursor } };
}

function recoverScheduledBreakClock(rules, state, now) {
    if (!state.running || !integer(state.at, 0) || !integer(now, state.at, MAX_INSTANT - 1)) {
        throw new RangeError('Invalid scheduled break recovery instant.');
    }
    if (now === state.at) return state;
    planHardBreaks({ ...rules, start: now, end: now + 1, cursor: state.cursor });
    const { programs, elapsedContent, finite } = rules;
    let { index, offset, content, breakRemaining } = state.cursor;
    const gap = now - state.at;
    const breakElapsed = Math.min(gap, breakRemaining);
    breakRemaining -= breakElapsed;
    let remaining = gap - breakElapsed;
    const cycle = programs.reduce((sum, program) => sum + program.duration, 0);
    if (!Number.isSafeInteger(cycle)) throw new RangeError('Invalid hard break cycle duration.');
    if (remaining > 0 && index < programs.length) {
        const playable = elapsedContent
            ? programs.reduce((sum, program) => sum + (program.isOffline ? 0 : program.duration), 0) : 0;
        const cycles = finite ? 0 : Math.floor(remaining / cycle);
        let played = cycles * playable;
        remaining -= cycles * cycle;
        // A whole cycle returns to the same offset. Check the preceding millisecond
        // to distinguish a trigger due exactly now from one missed before Flex.
        let lastPlayed = offset > 0 ? !programs[index].isOffline
            : !programs[(index + programs.length - 1) % programs.length].isOffline;
        while (remaining > 0 && index < programs.length) {
            const program = programs[index];
            const step = Math.min(remaining, program.duration - offset);
            lastPlayed = !program.isOffline;
            if (elapsedContent && lastPlayed) played += step;
            offset += step;
            remaining -= step;
            if (offset === program.duration) {
                index = finite ? index + 1 : (index + 1) % programs.length;
                offset = 0;
            }
        }
        if (elapsedContent) {
            const interval = elapsedContent.interval;
            const residue = Number((BigInt(content) + BigInt(played)) % BigInt(interval));
            content = residue === 0 && played > 0 && lastPlayed ? interval : residue;
        }
    }
    return { at: now, running: true, cursor: { index, offset, content, breakRemaining } };
}

function anchorScheduledBreakClock(channel, now) {
    const start = new Date(channel.startTime).getTime();
    const at = Math.max(start, now);
    if (!integer(at, 0, MAX_INSTANT - 1) || !integer(at - start, 0) || !integer(channel.duration, 1)) return null;
    let offset = (at - start) % channel.duration;
    const index = channel.programs.findIndex(program => {
        if (offset < program.duration) return true;
        offset -= program.duration;
        return false;
    });
    return index < 0 ? null : { at, running: true, cursor: { index, offset, content: 0, breakRemaining: 0 } };
}

function anchorOnDemandBreakClock(channel, now) {
    if (!channel.onDemand.paused) return anchorScheduledBreakClock(channel, now);
    if (!integer(now, 0, MAX_INSTANT - 1) || !channel.programs.length) return null;
    const saved = channel.onDemand.playedOffset;
    const offset = integer(saved, 0, channel.programs[0].duration - 1) ? saved : 0;
    return { at: now, running: false, cursor: { index: 0, offset, content: 0, breakRemaining: 0 } };
}

module.exports = { planHardBreaks, transitionOnDemandBreakClock, recoverScheduledBreakClock,
    anchorScheduledBreakClock, anchorOnDemandBreakClock, MAX_HORIZON };
