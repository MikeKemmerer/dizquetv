const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const express = require('express');
const FillerDB = require('../src/dao/filler-db');
const { FillerGenerator } = require('../src/services/filler-generator');
const router = require('../src/services/filler-generator-api');

const recipe = {
    name: 'Evening ID', texts: ['Back at 100%'], duration: 2000, look: 'pattern',
    motion: 'cut', position: 'lower', policy: null, tracks: [],
};
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(generator, id, state) {
    for (let count = 0; count < 300; count++) {
        const job = (await generator.list()).find(item => item.id === id);
        if (job?.state === state) return job;
        if (job?.state === 'failed') throw new Error(job.error);
        await pause(25);
    }
    throw new Error(`Job did not reach ${state}`);
}

async function main() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-fillers-'));
    const fillerFolder = path.join(root, 'filler');
    await fs.mkdir(fillerFolder);
    const fillerDB = new FillerDB(fillerFolder, {});
    const sources = ['Original Plex clip', 'Second Plex clip'].map((title, i) => ({
        title, serverKey: 'Plex', plexFile: `/parts/${i}`, duration: 4000,
    }));
    const id = await fillerDB.createFiller({ name: 'Test list', content: sources });
    const saved = await fillerDB.getFiller(id);
    const actual = process.env.FILLER_RENDER_INTEGRATION === '1';
    const generator = new FillerGenerator({
        root, font: path.resolve(__dirname, '../resources/font.ttf'),
        binary: () => process.env.FFMPEG_PATH || 'ffmpeg',
        ...(actual ? {} : { render: async (binary, config, { work, signal }) => {
            if (config.name === 'Blocked') {
                if (!signal.aborted) await once(signal, 'abort');
                throw Object.assign(new Error('FILLER_CANCELED'), { code: 'FILLER_CANCELED' });
            }
            const file = path.join(work, 'clip.mp4');
            await fs.writeFile(file, config.name);
            return file;
        } }),
    });
    const app = express();
    let grant;
    let tone;
    let revokeOnDownload = false;
    const part = { key: '/library/parts/tone.wav' };
    const track = { type: 'track', ratingKey: '13', title: 'Test tone', grandparentTitle: 'Synthetic artist',
        duration: 1000, Media: [{ Part: [part] }] };
    app.use('/library', (req, res) => {
        if (req.get('X-Plex-Token') !== 'synthetic-plex-token') return res.sendStatus(401);
        const reply = data => res.json({ MediaContainer: data });
        if (req.path === '/sections') return reply({ Directory: [{ type: 'artist', key: '6' }] });
        if (req.path === '/sections/6/all' && req.query.title === 'tone' && req.query.type === '10') {
            return reply({ Metadata: [track] });
        }
        if (req.path === '/metadata/13') return reply({ Metadata: [track] });
        if (req.path === '/metadata/14') return reply({ Metadata: [{ ...track, ratingKey: '14', Media: [{ Part: [part, part] }] }] });
        if (req.path === '/parts/tone.wav') {
            if (revokeOnDownload) grant = { ...grant, _sourceAccessId: 'revoked' };
            return res.type('audio/wav').send(tone);
        }
        res.sendStatus(404);
    });
    app.use('/api/filler-generator', router({ generator, fillerDB,
        plexServerDB: { getMusicConnections: () => [{ id: 'one', name: 'Saved Plex', token: 'private' }],
            getSourceConnection: id => id === 'one' ? grant : undefined } }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const endpoint = `http://127.0.0.1:${server.address().port}/api/filler-generator`;
    grant = { uri: new URL(endpoint).origin, accessToken: 'synthetic-plex-token', _sourceAccessId: 'one' };
    const http = (route, options) => fetch(endpoint + route, options);
    const submit = (route, body) => http(route, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    try {
        assert.deepEqual(await (await http('/plex')).json(), [{ id: 'one', name: 'Saved Plex' }]);
        const search = await http('/plex/one/search?title=tone');
        assert.equal(search.status, 200);
        assert.deepEqual(await search.json(), [{ id: '13', title: 'Test tone', artist: 'Synthetic artist', duration: 1000 }]);
        assert.equal((await http('/plex/not-linked/search?title=tone')).status, 404);
        assert.equal((await http('/plex/one/14', { method: 'POST' })).status, 422);
        const job = randomUUID();
        const draft = { ...recipe };
        if (actual) {
            const wav = Buffer.alloc(44 + 48000 * 4);
            wav.write('RIFF');
            wav.writeUInt32LE(wav.length - 8, 4);
            wav.write('WAVEfmt ', 8);
            wav.writeUInt32LE(16, 16);
            wav.writeUInt16LE(1, 20);
            wav.writeUInt16LE(2, 22);
            wav.writeUInt32LE(48000, 24);
            wav.writeUInt32LE(192000, 28);
            wav.writeUInt16LE(4, 32);
            wav.writeUInt16LE(16, 34);
            wav.write('data', 36);
            wav.writeUInt32LE(wav.length - 44, 40);
            for (let offset = 44; offset < wav.length; offset += 2) wav.writeInt16LE(9000, offset);
            tone = wav;
            const imported = await http('/plex/one/13', { method: 'POST' });
            assert.equal(imported.status, 201);
            assert.equal((await imported.json()).duration, 1000);
            revokeOnDownload = true;
            assert.equal((await http('/plex/one/13', { method: 'POST' })).status, 409);

            const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=', 'base64');
            const background = await http('/inputs/image', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png });
            assert.equal(background.status, 201);
            draft.imageId = (await background.json()).id;
            draft.look = 'image';
            const pixels = Buffer.from(await (await http(`/inputs/${draft.imageId}`)).arrayBuffer());
            const ppmHeader = Buffer.from('P6\n1280 720\n255\n');
            assert.deepEqual(pixels.subarray(0, ppmHeader.length), ppmHeader);
            assert.equal(pixels.length, ppmHeader.length + 1280 * 720 * 3);
            const upload = await http('/inputs/audio', { method: 'POST',
                headers: { 'Content-Type': 'audio/wav', 'X-Filler-Name': encodeURIComponent('Test tone') }, body: wav });
            assert.equal(upload.status, 201);
            const input = await upload.json();
            assert.equal(input.duration, 1000);
            assert.equal(input.peaks.length, 120);
            assert.equal(input.peaks[0], 100);
            const sample = await http(`/inputs/${input.id}`, { headers: { Range: 'bytes=0-43' } });
            assert.equal(sample.status, 206);
            assert.equal(await sample.arrayBuffer().then(buffer => buffer.byteLength), 44);
            draft.tracks = [{ id: input.id, start: 200, end: 1000 }];
            assert.equal((await submit('/preview', draft)).status, 400);
            draft.policy = 'silence';
            const preview = await submit('/preview', draft);
            assert.equal(preview.status, 200);
            const mixed = Buffer.from(await preview.arrayBuffer());
            assert.equal(mixed.length, 44 + 192000 * 2);
            assert.equal(mixed.readInt16LE(44), 0);
            assert.equal(mixed.readInt16LE(44 + 192 * 400), 9000);
            assert.equal(mixed.readInt16LE(44 + 192 * 850), 0);
        }
        assert.equal((await submit(`/jobs/${job}`, draft)).status, 202);
        const duplicate = await submit(`/jobs/${job}`, { ...draft, name: 'Not the saved recipe' });
        assert.equal((await duplicate.json()).name, recipe.name);
        await waitFor(generator, job, 'ready');
        if (actual && process.env.FILLER_CLIP_FIXTURE_PATH) {
            const { file } = await generator.asset(job);
            await fs.copyFile(file, process.env.FILLER_CLIP_FIXTURE_PATH, fs.constants.COPYFILE_EXCL);
        }
        const asset = await http(`/clips/${job}`, { headers: { Range: 'bytes=0-7' } });
        assert.equal(asset.status, 206);
        assert.equal(asset.headers.get('content-type'), 'video/mp4');
        assert.equal(await asset.arrayBuffer().then(buffer => buffer.byteLength), 8);
        const attach = () => http(`/clips/${job}/lists/${id}`, { method: 'PUT' });
        assert.equal((await attach()).status, 204);
        assert.equal((await attach()).status, 204);
        const updated = await fillerDB.getFiller(id);
        assert.deepEqual(updated.content.slice(0, 2), sources);
        assert.equal(updated.content.length, 3);
        assert.equal(updated.content[2].generatedClipId, job);
        assert.equal(await fillerDB.saveFiller(id, saved, FillerDB.revision(saved)), false);
        assert.equal(await fillerDB.saveFiller(id, { ...updated, content: sources }, FillerDB.revision(updated)), true);
        assert.equal((await generator.asset(job)).record.id, job);
        if (!actual) {
            const block = randomUUID();
            await generator.create(block, { ...recipe, name: 'Blocked' });
            await waitFor(generator, block, 'rendering');
            const waiting = Array.from({ length: 4 }, randomUUID);
            for (const queued of waiting) await generator.create(queued, recipe);
            await assert.rejects(generator.create(randomUUID(), recipe), { code: 'FILLER_QUEUE_BUSY' });
            await generator.cancel(waiting[0]);
            await generator.cancel(block);
            await waitFor(generator, block, 'canceled');
            await waitFor(generator, waiting[1], 'ready');
            await waitFor(generator, waiting[3], 'ready');
            assert.equal((await generator.list()).find(record => record.id === waiting[0]).state, 'canceled');
        }
        await generator.stop();
        const interrupted = randomUUID();
        await fs.writeFile(path.join(generator.assets, `${interrupted}.json`), JSON.stringify({ id: interrupted, state: 'rendering' }));
        const restart = new FillerGenerator({ root });
        assert.equal((await restart.list()).find(item => item.id === interrupted).error, 'FILLER_INTERRUPTED');
        assert.equal((await restart.asset(job)).record.name, recipe.name);
        console.log('Filler generator queue, HTTP, attachment and restart checks passed.');
    } finally {
        await generator.stop();
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
        await fs.rm(root, { force: true, recursive: true });
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
