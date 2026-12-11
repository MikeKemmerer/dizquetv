const assert = require('node:assert/strict');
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
console.log('Now and Next checks passed.');
