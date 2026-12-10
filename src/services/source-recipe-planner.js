const crypto = require('crypto');
const throttle = require('./throttle');
const { calendar, DAY } = require('./broadcast-calendar');

const LIMITS = Object.freeze({ sources: 32, items: 50000, programs: 40000, bytes: 16 * 1024 * 1024, slots: 256 });
const clone = value => JSON.parse(JSON.stringify(value));
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 256;

function invalid(message, code = 'RECIPE_INVALID') {
    const error = new Error(message);
    error.code = code;
    throw error;
}

function checkCancelled(signal) {
    if (signal && signal.aborted) invalid('Recipe generation cancelled.', 'RECIPE_CANCELLED');
}

function ordered(items, policy, seed, cycle = 0) {
    const values = [...items];
    if (policy.order === 'episode') values.sort((a, b) =>
        (a.season - b.season) || (a.episode - b.episode) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (policy.order === 'shuffle') {
        return values.map(item => ({ item, rank: hash(`${seed}:${cycle}:${item.id}`) }))
            .sort((a, b) => a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0).map(value => value.item);
    }
    return values;
}

function cursorFor(value = {}) {
    const { seen = [], repeatSeen = [], cycle = 0 } = value;
    if (!Array.isArray(seen) || !Array.isArray(repeatSeen) || seen.length > LIMITS.items ||
        repeatSeen.length > LIMITS.items || !seen.every(identifier) || !repeatSeen.every(identifier) ||
        !Number.isSafeInteger(cycle) || cycle < 0 || cycle > Number.MAX_SAFE_INTEGER - LIMITS.programs) invalid('Invalid source consumption cursor.');
    return { seen: new Set(seen), repeatSeen: new Set(repeatSeen), cycle };
}

function allowedItem(item, policy) {
    if (policy.includeSpecials === false && item.type === 'episode' && item.season === 0) return false;
    return !policy.seasons || item.type !== 'episode' || policy.seasons.includes(item.season);
}

function sourceState(source, policy, initial, seed) {
    if (!Array.isArray(source.queue) || !Array.isArray(source.seeded) || !Array.isArray(source.catalog) ||
        source.queue.length + source.seeded.length > LIMITS.items || source.catalog.length > LIMITS.items) {
        invalid('Source must have a complete discovered catalog.');
    }
    const all = [...source.queue, ...source.seeded];
    const registry = new Map();
    for (const item of all) {
        if (!item || !identifier(item.id) || !Number.isSafeInteger(item.duration) || item.duration <= 0 ||
            !['movie', 'episode', 'track'].includes(item.type) || registry.has(item.id) ||
            (policy.order === 'episode' && item.type !== 'episode') ||
            (item.type === 'episode' && (!Number.isSafeInteger(item.season) || item.season < 0 ||
                !Number.isSafeInteger(item.episode) || item.episode < 0))) invalid('Invalid discovered source item.');
        registry.set(item.id, item);
    }
    if (new Set(source.catalog).size !== source.catalog.length || source.catalog.some(id => !registry.has(id))) {
        invalid('Invalid source catalog identity.');
    }
    const cursor = cursorFor(initial);
    if ([...cursor.seen, ...cursor.repeatSeen].some(id => !registry.has(id))) invalid('Cursor refers to unknown source items.');
    const queued = ordered(source.queue.filter(item => !cursor.seen.has(item.id) && allowedItem(item, policy)), policy, seed);
    const catalog = source.catalog.map(id => registry.get(id)).filter(item => allowedItem(item, policy));
    let index = 0;
    let repeats = ordered(catalog.filter(item => !cursor.repeatSeen.has(item.id)), policy, seed, cursor.cycle);
    let repeatIndex = 0, nextCycle = null;
    const peek = () => {
        if (index < queued.length) return { item: queued[index], phase: 'new', cycle: cursor.cycle };
        if (policy.exhausted === 'flex' || !catalog.length) return null;
        if (repeatIndex >= repeats.length) {
            if (!nextCycle) nextCycle = ordered(catalog, policy, seed, cursor.cycle + 1);
            return { item: nextCycle[0], phase: 'repeat', cycle: cursor.cycle + 1 };
        }
        return { item: repeats[repeatIndex], phase: 'repeat', cycle: cursor.cycle };
    };
    const take = selection => {
        if (selection.phase === 'new') {
            cursor.seen.add(selection.item.id);
            index++;
        } else {
            if (selection.cycle !== cursor.cycle) {
                cursor.cycle = selection.cycle;
                cursor.repeatSeen.clear();
                repeats = nextCycle;
                nextCycle = null;
                repeatIndex = 0;
            }
            cursor.repeatSeen.add(selection.item.id);
            repeatIndex++;
        }
    };
    return { policy, peek, take, cursor, count: all.length };
}

async function plan({ recipe, sources, state = {}, start, end, versions, signal }) {
    checkCancelled(signal);
    if (!state || typeof state !== 'object' || !recipe || recipe.version !== 1 || !identifier(recipe.revision) || !identifier(recipe.seed) ||
        !['continuous', 'time-slots', 'random-slots'].includes(recipe.mode) ||
        !['round-robin', 'weighted'].includes(recipe.mix) || !Array.isArray(recipe.sources) ||
        !recipe.sources.length || recipe.sources.length > LIMITS.sources || !Array.isArray(sources) ||
        sources.length > LIMITS.sources || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        end <= start || end - start > 15 * DAY || !versions || !identifier(versions.channel) ||
        !identifier(versions.instance) || !identifier(versions.channelId)) invalid('Invalid recipe or planning interval.');
    if (sources.some(source => !source || !identifier(source.id)) ||
        Buffer.byteLength(JSON.stringify({ recipe, sources, state, versions })) > LIMITS.bytes) {
        invalid('Recipe input limit exceeded.', 'RECIPE_LIMIT');
    }
    // Capture once before yielding so a preview cannot combine two revisions.
    recipe = clone(recipe); sources = clone(sources); state = clone(state); versions = clone(versions);
    const dates = calendar(recipe.timeZone);
    dates.parts(start); dates.parts(end);
    const pad = recipe.paddingMs === undefined ? 0 : recipe.paddingMs;
    if (!Number.isSafeInteger(pad) || pad < 0 || pad > DAY) invalid('Invalid padding duration.');
    const sourceMap = new Map(sources.map(source => [source.id, source]));
    if (sourceMap.size !== sources.length) invalid('Duplicate source identity.');
    const cursors = new Map();
    let totalItems = 0;
    for (const policy of recipe.sources) {
        if (!policy || !identifier(policy.id) || cursors.has(policy.id) || !sourceMap.has(policy.id) ||
            !['source', 'episode', 'shuffle'].includes(policy.order) || !['repeat', 'flex'].includes(policy.exhausted) ||
            !Number.isInteger(policy.weight) || policy.weight <= 0 || policy.weight > 1000000 ||
            (policy.seasons && (!Array.isArray(policy.seasons) || policy.seasons.length > 1000 ||
                policy.seasons.some(value => !Number.isInteger(value) || value < 0))) ||
            (policy.includeSpecials !== undefined && typeof policy.includeSpecials !== 'boolean')) invalid('Invalid source rule.');
        const source = sourceMap.get(policy.id);
        if (!identifier(source.revision)) invalid('Source revision required.');
        const next = sourceState(source, policy, (state.sources || {})[policy.id], `${recipe.seed}:${policy.id}`);
        totalItems += next.count;
        if (totalItems > LIMITS.items) invalid('Recipe source limit exceeded.', 'RECIPE_LIMIT');
        cursors.set(policy.id, next);
    }
    let mixIndex = state.mixIndex === undefined ? 0 : state.mixIndex;
    let drawIndex = state.drawIndex === undefined ? 0 : state.drawIndex;
    if (!Number.isSafeInteger(mixIndex) || mixIndex < 0 || !Number.isSafeInteger(drawIndex) || drawIndex < 0 ||
        drawIndex > Number.MAX_SAFE_INTEGER - LIMITS.programs * 8) invalid('Invalid mixing cursor.');
    mixIndex %= recipe.sources.length;
    const weighted = options => {
        const total = options.reduce((sum, option) => sum + option.weight, 0);
        let value = parseInt(hash(`${recipe.seed}:draw:${drawIndex++}`).slice(0, 8), 16) / 0x100000000 * total;
        for (const option of options) { value -= option.weight; if (value < 0) return option; }
        return options.at(-1);
    };
    const validateIds = ids => {
        if (!Array.isArray(ids) || !ids.length || ids.length > LIMITS.sources ||
            new Set(ids).size !== ids.length || ids.some(id => !cursors.has(id))) invalid('Invalid slot sources.');
    };
    let events = [];
    if (recipe.mode === 'time-slots') {
        if (!Array.isArray(recipe.slots) || !recipe.slots.length || recipe.slots.length > LIMITS.slots) invalid('Time slots required.');
        const used = new Set();
        for (const slot of recipe.slots) {
            if (!slot || !Number.isInteger(slot.minute) || slot.minute < 0 || slot.minute >= 1440 ||
                used.has(slot.minute)) invalid('Local slot times must be unique.');
            used.add(slot.minute); validateIds(slot.sources);
        }
        const firstDate = dates.parts(start);
        for (let day = -2; day <= 17; day++) {
            const date = dates.addDays(firstDate, day);
            for (const slot of recipe.slots) {
                // Skip nonexistent local times; choose only the first instant
                // in a repeated hour. No fixed UTC offset or +24h slot stepping.
                const instant = dates.resolve(date, slot.minute)[0];
                if (instant !== undefined && instant < end) events.push({ time: instant, sources: slot.sources });
            }
        }
        events.sort((a, b) => a.time - b.time);
    }
    if (recipe.mode === 'random-slots') {
        if (!Array.isArray(recipe.slots) || !recipe.slots.length || recipe.slots.length > LIMITS.slots) invalid('Random slots required.');
        for (const slot of recipe.slots) {
            if (!slot || !Number.isSafeInteger(slot.durationMs) || slot.durationMs <= 0 || slot.durationMs > DAY ||
                !Number.isInteger(slot.weight) || slot.weight <= 0 || slot.weight > 1000000) invalid('Invalid random slot.');
            validateIds(slot.sources);
        }
    }
    const entries = [];
    let time = start, windowEnd = start, ids = [...cursors.keys()], eventIndex = 0, steps = 0;
    const flex = duration => {
        if (!duration) return;
        const previous = entries.at(-1);
        if (previous && previous.kind === 'flex') { previous.duration += duration; previous.end += duration; }
        else entries.push({ kind: 'flex', start: time, end: time + duration, duration });
        entries.at(-1).mixIndexAfter = mixIndex;
        entries.at(-1).drawIndexAfter = drawIndex;
        time += duration;
    };
    while (time < end) {
        if (entries.length >= LIMITS.programs || ++steps > LIMITS.programs * 4) invalid('Recipe work/program limit exceeded.', 'RECIPE_LIMIT');
        if (steps % 128 === 0) { await throttle(); checkCancelled(signal); }
        if (time >= windowEnd) {
            windowEnd = end;
            if (recipe.mode === 'time-slots') {
                ids = [];
                while (eventIndex < events.length && events[eventIndex].time <= time) ids = events[eventIndex++].sources;
                if (!ids.length && eventIndex) ids = events[eventIndex - 1].sources;
                if (eventIndex < events.length) windowEnd = Math.min(end, events[eventIndex].time);
            } else if (recipe.mode === 'random-slots') {
                const slot = weighted(recipe.slots);
                ids = slot.sources;
                windowEnd = Math.min(end, time + slot.durationMs);
            }
        }
        const available = ids.map(id => ({ id, next: cursors.get(id).peek(), weight: cursors.get(id).policy.weight }))
            .filter(value => value.next && value.next.item.duration <= windowEnd - time);
        if (!available.length) { flex(windowEnd - time); continue; }
        let chosen;
        if (recipe.mix === 'weighted') chosen = weighted(available);
        else {
            for (let offset = 0; offset < recipe.sources.length; offset++) {
                const index = (mixIndex + offset) % recipe.sources.length;
                chosen = available.find(value => value.id === recipe.sources[index].id);
                if (chosen) { mixIndex = (index + 1) % recipe.sources.length; break; }
            }
        }
        const { item, phase, cycle } = chosen.next;
        cursors.get(chosen.id).take(chosen.next);
        entries.push({ kind: 'media', sourceId: chosen.id, itemId: item.id, phase, cycle,
            start: time, end: time + item.duration, duration: item.duration, media: clone(item),
            mixIndexAfter: mixIndex, drawIndexAfter: drawIndex });
        time += item.duration;
        if (pad) flex(Math.min(windowEnd - time, (pad - item.duration % pad) % pad));
    }
    const result = {
        version: 1, start, end, entries, versions: { ...clone(versions), recipe: recipe.revision, recipeHash: hash(JSON.stringify(recipe)),
            sources: Object.fromEntries(recipe.sources.map(policy => {
                const source = sourceMap.get(policy.id);
                return [source.id, hash(JSON.stringify(source))];
            })) },
        reservedState: { mixIndex, drawIndex, sources: Object.fromEntries([...cursors].map(([id, value]) => [id, {
            seen: [...value.cursor.seen], repeatSeen: [...value.cursor.repeatSeen], cycle: value.cursor.cycle,
        }])) },
    };
    if (entries.length > LIMITS.programs || Buffer.byteLength(JSON.stringify(result)) > LIMITS.bytes) invalid('Recipe candidate byte limit exceeded.', 'RECIPE_LIMIT');
    checkCancelled(signal);
    return result;
}

function isCurrent(candidate, { versions, recipe, sources }) {
    if (!candidate || !candidate.versions || !versions || !recipe || !Array.isArray(sources)) return false;
    const captured = candidate.versions;
    if (['channel', 'channelId', 'instance'].some(key => captured[key] !== versions[key]) ||
        captured.recipe !== recipe.revision || captured.recipeHash !== hash(JSON.stringify(recipe))) return false;
    if (!captured.sources || !Array.isArray(recipe.sources) ||
        Object.keys(captured.sources).length !== recipe.sources.length ||
        recipe.sources.some(policy => !Object.hasOwn(captured.sources, policy.id))) return false;
    const actual = new Map(sources.filter(Boolean).map(source => [source.id, source]));
    return Object.entries(captured.sources || {}).every(([id, revision]) =>
        actual.has(id) && hash(JSON.stringify(actual.get(id))) === revision);
}

module.exports = { plan, isCurrent, LIMITS };
