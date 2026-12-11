const axios = require('axios');

const ORIGIN = 'https://api.weather.gov';
const LOCATION_SEARCH = 'https://geocoding-api.open-meteo.com/v1/search';
const FRESH_MS = 15 * 60000;
const ISSUE_FRESH_MS = 3 * 60 * 60000;
const STALE_MS = 6 * 60 * 60000;
const RETRY_MS = 2 * 60000;
const CACHE_LIMIT = 32;

function locationKey(latitude, longitude) {
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
        Math.abs(latitude) > 90 || Math.abs(longitude) > 180) throw new RangeError('Invalid forecast coordinates.');
    return `${latitude.toFixed(3)},${longitude.toFixed(3)}`;
}

function forecastPath(value) {
    if (typeof value !== 'string' || value.length > 200) return null;
    try {
        const url = new URL(value);
        if (url.origin === ORIGIN && !url.search && !url.hash && !url.username && !url.password &&
            /^\/gridpoints\/[A-Z]{3}\/\d{1,4},\d{1,4}\/forecast$/.test(url.pathname)) return url.pathname;
    } catch { /* An unsupported provider response must not be followed. */ }
    return null;
}

const text = (value, limit) => typeof value === 'string'
    ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, limit) : '';
const instant = value => typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? Date.parse(value) : NaN;

function readForecast(payload, now) {
    const updatedAt = instant(payload?.properties?.updateTime ?? payload?.properties?.updated);
    const raw = payload?.properties?.periods;
    if (!Number.isFinite(updatedAt) || updatedAt > now + 5 * 60000 || !Array.isArray(raw)) throw new Error('Invalid forecast.');
    const periods = [];
    for (const period of raw.slice(0, 20)) {
        const endsAt = instant(period?.endTime);
        const startsAt = instant(period?.startTime);
        const name = text(period?.name, 32);
        const summary = text(period?.shortForecast, 64);
        const unit = period?.temperatureUnit;
        const temperature = period?.temperature;
        if (endsAt > now && endsAt > startsAt && name && summary && (unit === 'F' || unit === 'C') &&
            Number.isInteger(temperature) && temperature >= -150 && temperature <= 165) {
            periods.push({ startsAt, endsAt, name, summary, temperature, unit });
        }
    }
    if (!periods.length) throw new Error('No usable forecast periods.');
    return { updatedAt, periods: periods.sort((a, b) => a.startsAt - b.startsAt) };
}

async function fetchWeather(path, signal) {
    const response = await axios.get(ORIGIN + path, {
        headers: { Accept: 'application/geo+json', 'User-Agent': 'dizqueTV (https://github.com/MikeKemmerer/dizquetv)' },
        signal, timeout: 5000, responseType: 'json', maxContentLength: 1024 * 1024,
        maxRedirects: 0, proxy: false,
    });
    return response.data;
}

function weatherForecast({ get = fetchWeather, now = Date.now } = {}) {
    const entries = new Map();
    let active = 0;
    function snapshot(entry, time) {
        const value = entry.value;
        const periods = value?.periods.filter(period => period.endsAt > time).slice(0, 4)
            .map(period => ({ ...period }));
        if (!periods?.length || time - value.updatedAt > STALE_MS || time - entry.fetchedAt > STALE_MS) {
            return { state: 'unavailable', updatedAt: null, periods: [] };
        }
        return { state: time - entry.fetchedAt < FRESH_MS && time - value.updatedAt < ISSUE_FRESH_MS && !entry.failed
            ? 'fresh' : 'stale', updatedAt: value.updatedAt, periods };
    }
    async function refresh(entry, key) {
        active++;
        const signal = AbortSignal.timeout(10000);
        try {
            const point = await get(`/points/${key}`, signal);
            const route = forecastPath(point?.properties?.forecast);
            if (!route) throw new Error('Unsupported forecast grid.');
            const value = await get(route, signal);
            entry.value = readForecast(value, now());
            entry.fetchedAt = now();
            entry.failed = false;
        } catch {
            entry.failed = true;
            entry.retryAt = now() + RETRY_MS;
        } finally {
            active--;
        }
    }
    return async (latitude, longitude) => {
        const key = locationKey(latitude, longitude);
        const time = now();
        let entry = entries.get(key);
        if (!entry) {
            if (active >= 2) return snapshot({}, time);
            if (entries.size >= CACHE_LIMIT) {
                for (const [candidate, item] of entries) {
                    if (!item.pending) { entries.delete(candidate); break; }
                }
            }
            entry = { fetchedAt: 0, retryAt: 0, failed: false };
        }
        entries.delete(key);
        entries.set(key, entry);
        if (entry.pending) await entry.pending;
        else if (active < 2 && time >= entry.retryAt &&
            (entry.failed || !entry.value || time - entry.fetchedAt >= FRESH_MS)) {
            entry.pending = refresh(entry, key);
            try { await entry.pending; } finally { entry.pending = null; }
        }
        return snapshot(entry, now());
    };
}

function weatherLocations({ get = axios.get } = {}) {
    let active = 0;
    return async value => {
        const query = typeof value === 'string' && value.length <= 80 ? value.trim() : '';
        if (!/^\d{5}$/.test(query) && (query.length < 2 ||
            !/^[\p{L}\p{M} ,.'\u2019-]+$/u.test(query) || !/\p{L}/u.test(query))) {
            throw Object.assign(new RangeError('Enter a US city name or five-digit ZIP code.'), { code: 'WEATHER_LOOKUP_INPUT' });
        }
        if (active >= 2) throw Object.assign(new Error('Location search is busy.'), { code: 'WEATHER_LOOKUP_BUSY' });
        active++;
        try {
            const { data } = await get(LOCATION_SEARCH, {
                params: { name: query, countryCode: 'US', count: 8, language: 'en', format: 'json' },
                signal: AbortSignal.timeout(6000), timeout: 5000, responseType: 'json',
                maxContentLength: 64 * 1024, maxRedirects: 0, proxy: false,
            });
            if (!data || typeof data !== 'object' || data.error ||
                !(Array.isArray(data.results) || (data.results === undefined && Number.isFinite(data.generationtime_ms)))) {
                throw new Error('Invalid location search response.');
            }
            const seen = new Set();
            return (data.results || []).slice(0, 8).flatMap(place => {
                const { latitude, longitude } = place || {};
                const city = text(place?.name, 64);
                const state = text(place?.admin1, 36);
                if (place?.country_code !== 'US' || !city || !Number.isFinite(latitude) || !Number.isFinite(longitude) ||
                    Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return [];
                const name = state && city !== state ? `${city.slice(0, 62 - state.length)}, ${state}` : city;
                const key = `${name}:${latitude}:${longitude}`;
                if (seen.has(key)) return [];
                seen.add(key);
                return [{ name, latitude, longitude }];
            });
        } finally { active--; }
    };
}

module.exports = { weatherForecast, weatherLocations };
