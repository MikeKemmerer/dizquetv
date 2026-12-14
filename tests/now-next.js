const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const { router } = require('../src/api');
const TVGuideService = require('../src/services/tv-guide-service');

const guide = new TVGuideService();
const now = Date.parse('2026-01-15T12:00:00Z');
const time = seconds => new Date(now + seconds * 1000).toISOString();
const program = (title, start, stop) => ({ title, start: time(start), stop: time(stop), icon: 'private fixture' });
assert.deepEqual(guide.getNowNext(now), { sampledAt: now, updatedAt: null, channels: {} });

guide.lastUpdate = now - 1000;
guide.cached = {
    7: { programs: [program('Previous', -60, 0), program('At noon', 0, 60), program('After the gap', 120, 180)] },
    8: { programs: [program('Expired', -60, -1)] },
};

assert.deepEqual(guide.getNowNext(now), {
    sampledAt: now, updatedAt: now - 1000, channels: {
        7: { now: { title: 'At noon', start: time(0), stop: time(60) },
            next: { title: 'After the gap', start: time(120), stop: time(180) } },
        8: { now: null, next: null },
    },
});
assert.equal(guide.getNowNext(now + 60000).channels[7].now, null);
assert.equal(guide.getNowNext(now + 60000).channels[7].next.title, 'After the gap');
assert.equal(guide.getNowNext(now + 120000).channels[7].now.title, 'After the gap');
guide.cached[7].programs[1].sub = { title: 'The Mystery Clock', season: 2, episode: 3 };
guide.cached[7].programs[2].sub = { title: '  ' };
assert.deepEqual(guide.getNowNext(now).channels[7], {
    now: { title: 'At noon', episodeTitle: 'The Mystery Clock', start: time(0), stop: time(60) },
    next: { title: 'After the gap', start: time(120), stop: time(180) },
});
guide.cached[7].programs[1].summary = `  ${'A'.repeat(361)}  `;
guide.cached[7].programs[2].summary = 'Upcoming synopsis';
assert.equal(guide.getNowNext(now).channels[7].now.summary, undefined);
const detail = guide.getNowNext(now, '7');
assert.deepEqual(Object.keys(detail.channels), ['7']);
assert.equal(detail.channels[7].now.summary, `${'A'.repeat(359)}…`);
assert.equal(detail.channels[7].next.summary, undefined);
assert.deepEqual(guide.getNowNext(now, '9').channels, {});
const previousZone = process.env.DIZQUETV_GUIDE_TIME_ZONE;
try {
    process.env.DIZQUETV_GUIDE_TIME_ZONE = 'America/Los_Angeles';
    assert.equal(guide.getNowNext(now, '7').timeZone, 'America/Los_Angeles');
    assert.equal(guide.getNowNext(now).timeZone, undefined);
    process.env.DIZQUETV_GUIDE_TIME_ZONE = 'Invalid/Zone';
    assert.equal(guide.getNowNext(now, '7').timeZone, undefined);
} finally {
    if (previousZone === undefined) delete process.env.DIZQUETV_GUIDE_TIME_ZONE;
    else process.env.DIZQUETV_GUIDE_TIME_ZONE = previousZone;
}
async function checkApi() {
    const app = express();
    let refresh = 2;
    const db = { 'xmltv-settings': { find: () => [{ refresh }] } };
    const guideService = {
        getNowNext: (_sample, channel) => guide.getNowNext(now, channel),
        get cachedUntil() { return guide.cachedUntil; },
    };
    app.use(router(db, {}, {}, {}, {}, guideService, {}, {}, {}));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
        const url = `http://127.0.0.1:${server.address().port}/api/guide/now-next`;
        const compact = await (await fetch(url)).json();
        assert.equal(compact.freshUntil, undefined);
        assert.equal(compact.channels[7].now.summary, undefined);
        const response = await fetch(url + '?channel=7');
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const detailed = await response.json();
        assert.equal(detailed.freshUntil, guide.lastUpdate + 2 * 3600000 + 300000);
        assert.deepEqual(Object.keys(detailed.channels), ['7']);
        assert.equal(detailed.channels[7].now.summary.length, 360);
        assert.equal((await fetch(url + '?channel=7&channel=8')).status, 400);
        refresh = 0;
        const coverage = now + 10 * 3600000;
        guide.currentUpdate = now - 2 * 3600000;
        guide.currentLimit = coverage;
        guide.buildItManaged = async () => guide.cached;
        guide.refreshXML = async () => {};
        await guide.buildIt();
        guide.currentLimit += 3600000;
        const manual = await (await fetch(url + '?channel=7')).json();
        assert.equal(manual.channels[7].now.title, 'At noon');
        assert.equal(manual.freshUntil, coverage);
        console.log('Now and Next checks passed.');
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}
checkApi().catch(error => { console.error(error); process.exitCode = 1; });
