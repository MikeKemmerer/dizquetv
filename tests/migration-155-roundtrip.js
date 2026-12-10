const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const express = require('express');
const diskdb = require('diskdb');

const migration = require('../src/database-migration');
const api = require('../src/api');
const ChannelDB = require('../src/dao/channel-db');
const FillerDB = require('../src/dao/filler-db');
const ChannelService = require('../src/services/channel-service');
const OnDemandService = require('../src/services/on-demand-service');
const FfmpegSettingsService = require('../src/services/ffmpeg-settings-service');
const channelCache = require('../src/channel-cache');

const startTime = '2023-11-14T22:13:20.000Z';
const fixture = {
    number: 12,
    name: 'Synthetic channel',
    groupTitle: 'Synthetic',
    startTime,
    duration: 90000,
    programs: [
        { type: 'episode', title: 'Second episode', duration: 60000, serverKey: 'synthetic-server', key: '/library/2', extraProgramSetting: { keep: true } },
        { type: 'movie', title: 'First movie', duration: 30000, serverKey: 'synthetic-server', key: '/library/1' },
    ],
    fallback: [{ type: 'movie', title: 'Fallback', duration: 10000 }],
    fillerCollections: [{ id: 'synthetic-filler', weight: 42, cooldown: 120000 }],
    onDemand: { isOnDemand: true, paused: true, modulo: 60000, firstProgramModulo: 20000, playedOffset: 5000, extraOnDemandSetting: 'keep' },
    unknownChannelSetting: { nested: ['preserve', 7] },
};
const filler = {
    name: 'Synthetic filler',
    content: [{ type: 'movie', title: 'Filler B', duration: 2000 }, { type: 'movie', title: 'Filler A', duration: 1000 }],
    unknownFillerSetting: { keep: true },
};
const ffmpeg = { ffmpegPath: process.execPath, ffmpegPathLockDate: 123, maxFPS: 60, unknownSetting: { keep: ['yes'] } };

function writeJson(file, value) {
    fs.writeFileSync(file, JSON.stringify(value));
}

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function withDatabase(label, version, channel, run) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `dizquetv-synthetic-155-${label}-`));
    const oldDatabase = process.env.DATABASE;
    try {
        process.env.DATABASE = root;
        fs.mkdirSync(path.join(root, 'channels'));
        fs.mkdirSync(path.join(root, 'filler'));
        writeJson(path.join(root, 'channels', '12.json'), channel);
        writeJson(path.join(root, 'filler', 'synthetic-filler.json'), filler);
        const db = diskdb.connect(root, ['db-version', 'ffmpeg-settings', 'xmltv-settings']);
        db['db-version'].save({ version });
        db['ffmpeg-settings'].save(structuredClone(ffmpeg));
        db['xmltv-settings'].save({ cache: 12, refresh: 0, file: 'synthetic.xml', unknownXmlSetting: 'keep' });
        channelCache.clear();
        await run({ root, db, channelDB: new ChannelDB(path.join(root, 'channels')) });
    } finally {
        channelCache.clear();
        if (oldDatabase === undefined) delete process.env.DATABASE;
        else process.env.DATABASE = oldDatabase;
        fs.rmSync(root, { recursive: true, force: true });
    }
}

test('1.5.5 database version 805 migration is lossless and idempotent', async () => {
    await withDatabase('current', 805, fixture, async ({ root, db, channelDB }) => {
        const before = {
            channel: readJson(path.join(root, 'channels', '12.json')),
            filler: readJson(path.join(root, 'filler', 'synthetic-filler.json')),
            ffmpeg: db['ffmpeg-settings'].find()[0],
            xmltv: db['xmltv-settings'].find()[0],
        };
        migration.initDB(db, channelDB, path.resolve(__dirname, '..'));
        migration.initDB(db, channelDB, path.resolve(__dirname, '..'));
        assert.equal(db['db-version'].find()[0].version, 805);
        assert.deepEqual(readJson(path.join(root, 'channels', '12.json')), before.channel);
        assert.deepEqual(readJson(path.join(root, 'filler', 'synthetic-filler.json')), before.filler);
        assert.deepEqual(db['ffmpeg-settings'].find()[0], before.ffmpeg);
        assert.deepEqual(db['xmltv-settings'].find()[0], before.xmltv);
    });
});

test('pre-1.5.5 version 802 migrates fractional durations without losing other data', async () => {
    const oldChannel = structuredClone(fixture);
    oldChannel.programs[0].duration = 60000.25;
    oldChannel.duration = 90000.25;
    await withDatabase('upgrade', 802, oldChannel, async ({ root, db, channelDB }) => {
        const beforeFfmpeg = db['ffmpeg-settings'].find()[0];
        const beforeXmltv = db['xmltv-settings'].find()[0];
        migration.initDB(db, channelDB, path.resolve(__dirname, '..'));
        const expected = structuredClone(oldChannel);
        expected.programs[0].duration = 60001;
        expected.duration = 90001;
        assert.equal(db['db-version'].find()[0].version, 805);
        assert.deepEqual(readJson(path.join(root, 'channels', '12.json')), expected);
        assert.deepEqual(readJson(path.join(root, 'filler', 'synthetic-filler.json')), filler);
        assert.deepEqual(db['ffmpeg-settings'].find()[0], beforeFfmpeg);
        assert.deepEqual(db['xmltv-settings'].find()[0], beforeXmltv);
        migration.initDB(db, channelDB, path.resolve(__dirname, '..'));
        assert.deepEqual(readJson(path.join(root, 'channels', '12.json')), expected);
    });
});

test('upgraded channel, filler and ffmpeg settings round trip over local HTTP', async () => {
    await withDatabase('api', 802, fixture, async ({ root, db, channelDB }) => {
        migration.initDB(db, channelDB, path.resolve(__dirname, '..'));
        assert.equal(db['db-version'].find()[0].version, 805);
        const channelService = new ChannelService(channelDB);
        new OnDemandService(channelService);
        const fillerDB = new FillerDB(path.join(root, 'filler'), channelService);
        const ffmpegService = new FfmpegSettingsService(db, false);
        const app = express();
        app.use(express.json());
        app.use(api.router(db, channelService, fillerDB, {}, {}, {}, {}, { push() {} }, ffmpegService));
        const server = await new Promise((resolve) => {
            const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
        });
        const base = `http://127.0.0.1:${server.address().port}`;
        async function request(method, url, body, status = 200) {
            const response = await fetch(base + url, {
                method,
                headers: body === undefined ? undefined : { 'content-type': 'application/json' },
                body: body === undefined ? undefined : JSON.stringify(body),
            });
            assert.equal(response.status, status, `${method} ${url}`);
            return status === 204 ? undefined : response.json();
        }
        try {
            assert.deepEqual(await request('GET', '/api/channel/12'), fixture);
            assert.deepEqual(await request('GET', '/api/channel/programs/12'), fixture.programs);
            const saved = { ...fixture, name: 'Synthetic updated' };
            assert.deepEqual(await request('PUT', '/api/channel', saved), { number: 12 });
            const persisted = await request('GET', '/api/channel/12');
            const { _channelId, _revision, ...savedContent } = persisted;
            assert.match(_channelId, /^[a-f0-9]{64}$/);
            assert.match(_revision, /^[a-f0-9-]{36}$/);
            assert.deepEqual(savedContent, saved);
            const editor = await request('GET', '/api/channel-editor/12');
            assert.equal(editor.id, _channelId);
            assert.equal(editor.revision, _revision);
            assert.deepEqual(editor.channel, persisted);
            assert.deepEqual(await request('GET', '/api/channel/programs/12'), saved.programs);
            assert.deepEqual(readJson(path.join(root, 'channels', '12.json')), persisted);

            const loadedFiller = await request('GET', '/api/filler/synthetic-filler');
            assert.deepEqual(loadedFiller, { ...filler, id: 'synthetic-filler' });
            await request('POST', '/api/filler/synthetic-filler', loadedFiller, 204);
            assert.deepEqual(await request('GET', '/api/filler/synthetic-filler'), loadedFiller);
            assert.deepEqual(readJson(path.join(root, 'filler', 'synthetic-filler.json')), filler);

            const loadedSettings = await request('GET', '/api/ffmpeg-settings');
            assert.deepEqual(loadedSettings.unknownSetting, ffmpeg.unknownSetting);
            const updatedSettings = await request('PUT', '/api/ffmpeg-settings', loadedSettings);
            assert.deepEqual(updatedSettings.unknownSetting, ffmpeg.unknownSetting);
            assert.deepEqual(await request('GET', '/api/ffmpeg-settings'), updatedSettings);
            assert.deepEqual(readJson(path.join(root, 'ffmpeg-settings.json'))[0].unknownSetting, ffmpeg.unknownSetting);

            channelCache.clear();
            assert.deepEqual(await request('GET', '/api/channel/12'), persisted);
        } finally {
            await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        }
    });
});
