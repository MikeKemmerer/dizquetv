const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const ChannelDB = require('../src/dao/channel-db');
const ChannelService = require('../src/services/channel-service');
const cache = require('../src/channel-cache');

async function run() {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-recovery-'));
    try {
        const db = new ChannelDB(folder);
        const service = new ChannelService(db);
        const sample = number => ({
            number, name: 'Synthetic recovery fixture', startTime: '2024-01-01T00:00:00.000Z',
            programs: [{ title: 'First', duration: 1000 }], fallback: [], onDemand: { isOnDemand: false },
        });
        let snapshot = await service.recovery.snapshot(12);
        assert.equal(snapshot.channel, null);
        await service.saveChannel(12, sample(12), { expected: snapshot });
        snapshot = await service.recovery.snapshot(12);
        assert.equal(snapshot.channel.name, 'Synthetic recovery fixture');
        const originalId = snapshot.id;
        const staleProgress = { ...snapshot.channel };
        const old = snapshot;
        await service.saveChannel(12, { ...snapshot.channel, name: 'Edited' }, { expected: snapshot });
        await assert.rejects(service.saveChannel(12, old.channel, { expected: old }), { code: 'CHANNEL_CONFLICT' });
        assert.equal((await service.getChannel(12)).name, 'Edited');
        await assert.rejects(service.saveChannel(12, staleProgress, { ignoreOnDemand: true }), { code: 'CHANNEL_CONFLICT' });
        const unversionedProgress = { ...staleProgress };
        delete unversionedProgress._revision;
        await assert.rejects(service.saveChannel(12, unversionedProgress, { ignoreOnDemand: true }), { code: 'CHANNEL_CONFLICT' });
        snapshot = await service.recovery.snapshot(12);
        const runtime = { ...snapshot.channel, startTime: '2024-01-01T00:00:01.000Z' };
        await service.saveChannel(12, runtime, { ignoreOnDemand: true });
        assert.equal((await service.recovery.snapshot(12)).revision, snapshot.revision);
        assert.equal((await service.recovery.versions(originalId)).versions.length, 2);
        // Simultaneous editors cannot both save the same revision.
        const competing = await Promise.allSettled([
            service.saveChannel(12, { ...runtime, name: 'Winner A' }, { expected: snapshot }),
            service.saveChannel(12, { ...runtime, name: 'Winner B' }, { expected: snapshot }),
        ]);
        assert.equal(competing.filter(result => result.status === 'fulfilled').length, 1);
        snapshot = await service.recovery.snapshot(12);
        await service.saveChannel(18, { ...snapshot.channel, number: 18, _originalChannelNumber: 12 }, {
            expected: snapshot, allowRenumber: true, atomicRenumber: true,
        });
        assert.equal(await db.getChannel(12), null);
        snapshot = await service.recovery.snapshot(18);
        assert.equal(snapshot.id, originalId);
        await service.saveChannel(22, sample(22));
        await assert.rejects(service.saveChannel(22, { ...snapshot.channel, number: 22, _originalChannelNumber: 18 }, {
            expected: snapshot, allowRenumber: true, atomicRenumber: true,
        }), { code: 'CHANNEL_CONFLICT' });
        assert.equal((await db.getChannel(22)).name, 'Synthetic recovery fixture');
        // A crash after journaling but before the channel write rolls forward.
        const save = db.saveChannel.bind(db);
        let failures = 2;
        db.saveChannel = async (...args) => { if (failures-- > 0) throw new Error('injected disk failure'); return save(...args); };
        await assert.rejects(service.saveChannel(18, { ...snapshot.channel, name: 'Recovered commit' }, { expected: snapshot }));
        await service.recovery.ready.catch(() => {});
        assert.equal((await db.getChannel(18)).name, snapshot.channel.name);
        cache.clear();
        const abandoned = path.join(folder, '18.json.00000000-0000-4000-8000-000000000001.tmp');
        await fs.writeFile(abandoned, '{}');
        const restarted = new ChannelService(new ChannelDB(folder));
        const recovered = await restarted.recovery.snapshot(18);
        assert.equal(recovered.channel.name, 'Recovered commit');
        await assert.rejects(fs.stat(abandoned), { code: 'ENOENT' });
        assert.equal(await restarted.recovery.versions('__proto__'), null);
        assert.equal(await restarted.recovery.version('constructor', 'anything'), null);
        assert.equal(await restarted.recovery.removeDeleted('__proto__'), false);
        assert.equal(recovered.instance, snapshot.instance);
        assert.equal((await restarted.getChannel(18)).name, 'Recovered commit');
        for (let i = 0; i < 25; i++) await restarted.saveChannel(18, { ...recovered.channel, name: `Edit ${i}` });
        const versions = await restarted.recovery.versions(originalId);
        assert.equal(versions.versions.length, 20);
        const historical = await restarted.recovery.version(originalId, versions.versions[1].revision);
        assert.equal(historical.name, 'Edit 23');
        assert.equal((await restarted.getChannel(18)).name, 'Edit 24', 'reading recovery never writes live data');
        await assert.rejects(restarted.recovery.removeVersion(originalId, versions.versions[0].revision));
        assert.equal(await restarted.recovery.removeVersion(originalId, versions.versions[1].revision), true);
        await restarted.deleteChannel(18, { expected: await restarted.recovery.snapshot(18) });
        await assert.rejects(restarted.saveChannel(18, recovered.channel, { ignoreOnDemand: true }), { code: 'CHANNEL_CONFLICT' });
        assert.equal(await db.getChannel(18), null);
        assert.equal((await restarted.recovery.deleted())[0].id, originalId);
        await restarted.saveChannel(18, sample(18));
        assert.notEqual((await restarted.recovery.snapshot(18)).id, originalId, 'number reuse gets a new identity');
        await assert.rejects(restarted.saveChannel('../outside', sample(1)), { code: 'INVALID_CHANNEL_NUMBER' });
        await fs.writeFile(path.join(folder, '91.json'), 'broken JSON');
        await assert.rejects(restarted.recovery.snapshot(91), SyntaxError);
        // Exercise the real retention/commit paths with small byte ceilings.
        const Module = require('node:module');
        const filename = require.resolve('../src/services/channel-recovery');
        const budgetModule = new Module(filename, module);
        budgetModule.paths = module.paths;
        const source = await fs.readFile(filename, 'utf8');
        budgetModule._compile(source.replace('const CHANNEL_BYTES = 64 * 1024 * 1024;', 'const CHANNEL_BYTES = 1024;')
            .replace('const TOTAL_BYTES = 512 * 1024 * 1024;', 'const TOTAL_BYTES = 4096;'), filename);
        const budgetFolder = path.join(folder, 'budget-fixture');
        await fs.mkdir(budgetFolder);
        const budgetDB = new ChannelDB(budgetFolder);
        const budget = new budgetModule.exports.ChannelRecovery(budgetDB);
        const commit = (number, value) => budget.run(() => budget.commit(number, value));
        for (let index = 0; index < 5; index++) await commit(1, { ...sample(1), note: 'x'.repeat(100), name: `Edit ${index}` });
        const budgetId = (await budget.snapshot(1)).id;
        const retained = (await budget.versions(budgetId)).versions;
        assert(retained.length < 5 && retained.reduce((sum, item) => sum + item.bytes, 0) <= 1024);
        await assert.rejects(commit(2, { ...sample(2), note: 'x'.repeat(2048) }), /storage limit/);
        assert.equal(await budgetDB.getChannel(2), null);
        let fullAt;
        for (let number = 2; number <= 20; number++) {
            try { await commit(number, { ...sample(number), note: 'x'.repeat(100) }); }
            catch (error) { assert.match(error.message, /storage is full/); fullAt = number; break; }
        }
        assert(fullAt, 'Aggregate recovery budget was not enforced');
        assert.equal(await budgetDB.getChannel(fullAt), null, 'Budget refusal partially saved the channel');
        await commit(1, null);
        assert.equal(await budget.removeDeleted(budgetId), true);
        assert.equal(await budget.versions(budgetId), null);
        await commit(fullAt, { ...sample(fullAt), note: 'x'.repeat(100) });
        console.log('Channel recovery, concurrency, restart and retention checks passed');
    } finally { cache.clear(); await fs.rm(folder, { recursive: true, force: true }); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
