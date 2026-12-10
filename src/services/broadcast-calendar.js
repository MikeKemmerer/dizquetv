const MINUTE = 60000;
const DAY = 24 * 60 * MINUTE;

function invalid(message) {
    const error = new Error(message);
    error.code = 'RECIPE_CALENDAR';
    throw error;
}

function calendar(timeZone) {
    let formatter;
    try {
        formatter = new Intl.DateTimeFormat('en-GB', {
            timeZone, calendar: 'iso8601', numberingSystem: 'latn', hourCycle: 'h23',
            year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
        });
    } catch { invalid('Select a supported IANA channel timezone.'); }
    if (typeof timeZone !== 'string' || !timeZone) invalid('A channel timezone is required.');
    const parts = epoch => {
        if (!Number.isSafeInteger(epoch) || !Number.isFinite(new Date(epoch).getTime())) invalid('Invalid clock value.');
        return Object.fromEntries(formatter.formatToParts(epoch).filter(part => part.type !== 'literal')
            .map(part => [part.type, Number(part.value)]));
    };
    const utc = date => Date.UTC(date.year, date.month - 1, date.day, date.hour || 0, date.minute || 0, date.second || 0);
    const addDays = (date, count) => {
        const next = new Date(Date.UTC(date.year, date.month - 1, date.day + count));
        return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() };
    };
    const offsets = new Map();
    const resolve = (date, minute = 0) => {
        if (!Number.isInteger(minute) || minute < 0 || minute >= 1440) invalid('Slot time must be a minute within the local day.');
        const key = `${date.year}-${date.month}-${date.day}`;
        if (!offsets.has(key)) {
            const values = new Set();
            const noon = utc({ ...date, hour: 12 });
            for (let hours = -36; hours <= 36; hours += 6) {
                const sample = noon + hours * 60 * MINUTE;
                values.add(utc(parts(sample)) - sample);
            }
            offsets.set(key, [...values]);
        }
        const local = { ...date, hour: Math.floor(minute / 60), minute: minute % 60, second: 0 };
        const target = utc(local);
        const matches = [];
        for (const offset of offsets.get(key)) {
            const candidate = target - offset;
            const actual = parts(candidate);
            if (['year', 'month', 'day', 'hour', 'minute', 'second'].every(name => actual[name] === local[name])) matches.push(candidate);
        }
        return [...new Set(matches)].sort((a, b) => a - b);
    };
    const startOfDay = date => {
        // Some zones change clocks at midnight; an entire date can also be
        // skipped. Return the first real instant, never invent a local time.
        for (let minute = 0; minute < 1440; minute++) {
            const matches = resolve(date, minute);
            if (matches.length) return matches[0];
        }
        return null;
    };
    const nextDay = epoch => {
        const today = parts(epoch);
        for (let step = 1; step <= 3; step++) {
            const result = startOfDay(addDays(today, step));
            if (result !== null) return result;
        }
        invalid('Could not resolve the next broadcast day.');
    };
    return { parts, addDays, resolve, startOfDay, nextDay };
}

function protectedBoundary({ channel, now, timeZone, notBefore }) {
    const dates = calendar(timeZone);
    dates.parts(now);
    const earliest = notBefore === undefined ? dates.nextDay(now) : notBefore;
    dates.parts(earliest);
    const boundary = Math.max(now, earliest);
    const protectNow = earliest <= now;
    if (!channel || !Array.isArray(channel.programs) || channel.programs.length > 50000) invalid('Invalid active programming.');
    const paused = channel.onDemand && channel.onDemand.isOnDemand === true && channel.onDemand.paused === true;
    if (paused) {
        const first = channel.programs[0];
        const elapsed = channel.onDemand.playedOffset;
        if (!first && elapsed === 0) return { notBefore: earliest, activateAt: null, waitForResume: true,
            remainingMs: 0, programIndex: null };
        if (!first || !Number.isSafeInteger(first.duration) || first.duration <= 0 ||
            !Number.isSafeInteger(elapsed) || elapsed < 0 || elapsed >= first.duration) invalid('Invalid paused program/offset.');
        return { notBefore: earliest, activateAt: null, waitForResume: true,
            remainingMs: first.duration - elapsed, programIndex: 0 };
    }
    if (!channel.programs.length) return { notBefore: earliest, activateAt: boundary, waitForResume: false, programIndex: null };
    let total = 0;
    for (const item of channel.programs) {
        if (!Number.isSafeInteger(item.duration) || item.duration <= 0) invalid('Invalid active program duration.');
        total += item.duration;
        if (!Number.isSafeInteger(total)) invalid('Active schedule duration is too large.');
    }
    if (channel.duration !== undefined && channel.duration !== total) invalid('Active schedule duration does not match its programming.');
    if (typeof channel.startTime === 'string' && !/(?:Z|[+-]\d{2}:\d{2})$/i.test(channel.startTime)) {
        invalid('Active schedule anchor must include an explicit timezone.');
    }
    const anchor = new Date(channel.startTime).getTime();
    if (!Number.isSafeInteger(anchor)) invalid('Invalid active schedule anchor.');
    if (anchor > boundary) return { notBefore: earliest, activateAt: anchor + (protectNow ? channel.programs[0].duration : 0),
        waitForResume: false, programIndex: null };
    const offset = (boundary - anchor) % total;
    if (offset === 0 && !protectNow) return { notBefore: earliest, activateAt: boundary, waitForResume: false, programIndex: 0 };
    let preceding = 0;
    for (let index = 0; index < channel.programs.length; index++) {
        const end = preceding + channel.programs[index].duration;
        if (offset === preceding && !protectNow) return { notBefore: earliest, activateAt: boundary, waitForResume: false, programIndex: index };
        if (offset < end) return { notBefore: earliest, activateAt: boundary + end - offset,
            waitForResume: false, programIndex: index };
        preceding = end;
    }
    invalid('Could not locate the protected boundary.');
}

module.exports = { calendar, protectedBoundary, MINUTE, DAY };
