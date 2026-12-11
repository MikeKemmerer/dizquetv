const assert = require('node:assert/strict');
const { weatherForecast, weatherLocations } = require('../src/services/weather-forecast');

async function main() {
    const minute = 60000;
    const start = Date.parse('2026-01-01T10:00:00Z');
    let time = start, offline = false, foreign = false;
    const calls = [];
    const path = '/gridpoints/BOU/62,60/forecast';
    const get = async (url, signal) => {
        assert.ok(signal instanceof AbortSignal);
        calls.push(url);
        if (offline) throw new Error('Synthetic upstream failure with private context');
        if (url.startsWith('/points/')) return { properties: {
            forecast: (foreign ? 'https://weather.example' : 'https://api.weather.gov') + path,
        } };
        assert.equal(url, path);
        return { properties: { updateTime: '2026-01-01T09:00:00-01:00', periods: [
            { name: 'Yesterday', startTime: '2025-12-31T12:00Z', endTime: '2026-01-01T00:00Z',
                shortForecast: 'Rain', temperature: 36, temperatureUnit: 'F' },
            { name: 'Today', startTime: '2026-01-01T10:00Z', endTime: '2026-01-01T23:00Z',
                shortForecast: 'Snow\nShowers', temperature: 26, temperatureUnit: 'F' },
            { name: 'Invalid', startTime: '2026-01-01T10:00', endTime: '2026-01-02T00:00Z',
                shortForecast: 'Snow', temperature: 26, temperatureUnit: 'F' },
        ] } };
    };
    const read = weatherForecast({ get, now: () => time });
    const [first, second] = await Promise.all([read(40, -105.22232), read(40, -105.22221)]);
    assert.deepEqual(calls, ['/points/40.000,-105.222', path]);
    assert.deepEqual(first, { state: 'fresh', updatedAt: start, periods: [{
        startsAt: start, endsAt: Date.parse('2026-01-01T23:00Z'), name: 'Today',
        summary: 'Snow Showers', temperature: 26, unit: 'F',
    }] });
    second.periods[0].name = 'Modified outside the cache';
    assert.deepEqual(await read(40, -105.222), first);
    await assert.rejects(read(40, '105'), /Invalid forecast coordinates/);

    offline = true;
    time += 16 * minute;
    assert.deepEqual(await read(40, -105.222), { ...first, state: 'stale' });
    assert.equal(calls.length, 3);
    assert.equal((await read(40, -105.222)).state, 'stale');
    assert.equal(calls.length, 3, 'Immediate callers must not retry a provider failure.');
    time = start + 361 * minute;
    assert.deepEqual(await read(40, -105.222), { state: 'unavailable', updatedAt: null, periods: [] });
    offline = false;
    foreign = true;
    assert.equal((await read(41, -105)).state, 'unavailable');
    assert.equal(calls.at(-1), '/points/41.000,-105.000', 'A foreign grid URL was followed.');

    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const limited = weatherForecast({ get: () => pending, now: () => start });
    const one = limited(40, -105), two = limited(41, -105);
    assert.equal((await limited(42, -105)).state, 'unavailable');
    release({});
    await Promise.all([one, two]);
    const boston = { name: 'Boston', admin1: 'Massachusetts', country_code: 'US', latitude: 42, longitude: -71 };
    const lookup = weatherLocations({ get: async (url, options) => {
        assert.equal(url, 'https://geocoding-api.open-meteo.com/v1/search');
        assert.deepEqual(options.params, { name: '02108', countryCode: 'US', count: 8, language: 'en', format: 'json' });
        assert.equal(options.maxRedirects, 0);
        assert(options.signal instanceof AbortSignal);
        return { data: { results: [boston, boston, { ...boston, country_code: 'CA' },
            { ...boston, latitude: '42' }, { ...boston, longitude: -181 }] } };
    } });
    assert.deepEqual(await lookup(' 02108 '), [{ name: 'Boston, Massachusetts', latitude: 42, longitude: -71 }]);
    for (const invalid of ['999', '11 Main St', 'https://example.test', ['Boston'], 'x'.repeat(81)]) {
        await assert.rejects(lookup(invalid), /city name or five-digit ZIP code/);
    }
    let finish;
    const search = weatherLocations({ get: () => new Promise(resolve => { finish = resolve; }) });
    const firstSearch = search('Springfield, IL');
    const finishFirst = finish;
    const secondSearch = search('Boston');
    await assert.rejects(search('Portland'), { code: 'WEATHER_LOOKUP_BUSY' });
    finishFirst({ data: { error: true } });
    finish({ data: { generationtime_ms: 0.1 } });
    await assert.rejects(firstSearch, /Invalid location search response/);
    assert.deepEqual(await secondSearch, []);
    const retry = search('Boston');
    finish({ data: { results: [boston] } });
    assert.equal((await retry).length, 1);
    console.log('Weather forecast normalization, cache freshness, failure backoff and provider bounds passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
