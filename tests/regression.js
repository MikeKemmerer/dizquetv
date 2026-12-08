const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const diskdb = require('diskdb');

const safeUploadName = require('../src/services/safe-upload-name');
const api = require('../src/api');
const FFMPEGInfo = require('../src/ffmpeg-info');
const Plex = require('../src/plex');
const CacheImageService = require('../src/services/cache-image-service');

async function run() {
    assert.strictEqual(safeUploadName('channel-logo.png'), 'channel-logo.png');
    assert.strictEqual(safeUploadName('../outside.png'), null);
    assert.strictEqual(safeUploadName('..\\outside.png'), null);
    assert.strictEqual(safeUploadName(''), null);
    assert.strictEqual(safeUploadName('..'), null);

    const uploadRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dizquetv-upload-'));
    const uploadRouter = api.router({}, {}, {}, {}, {}, {}, {}, {}, {});
    const uploadLayer = uploadRouter.stack.find((layer) => (
        layer.route && layer.route.path === '/api/upload/image'
    ));
    const uploadRateLimit = uploadLayer.route.stack[0].handle;
    const uploadHandler = uploadLayer.route.stack[1].handle;
    process.env.DATABASE = uploadRoot;

    async function uploadNamedFile(name) {
        let response = {statusCode: 200};
        response.status = function status(code) {
            this.statusCode = code;
            return this;
        };
        response.send = function send(body) {
            this.body = body;
            return this;
        };
        const request = {
            protocol: 'http',
            get: () => 'localhost',
            files: {
                image: {
                    name,
                    mimetype: 'image/png',
                    size: 1,
                    mv: (destination) => new Promise((resolve) => {
                        setTimeout(() => {
                            fs.mkdirSync(path.dirname(destination), {recursive: true});
                            fs.writeFileSync(destination, 'x');
                            resolve();
                        }, 5);
                    })
                }
            }
        };
        await uploadHandler(request, response);
        return response;
    }

    try {
        const rejectedUpload = await uploadNamedFile('../outside.png');
        assert.strictEqual(rejectedUpload.statusCode, 400);
        assert.strictEqual(fs.existsSync(path.join(uploadRoot, 'outside.png')), false);
        const acceptedUpload = await uploadNamedFile('channel-logo.png');
        assert.strictEqual(acceptedUpload.statusCode, 200);
        assert.strictEqual(acceptedUpload.body.data.name, 'channel-logo.png');
        assert.strictEqual(
            fs.readFileSync(path.join(uploadRoot, 'images', 'uploads', 'channel-logo.png'), 'utf8'),
            'x'
        );

        for (let i = 0; i <= 30; i++) {
            const response = {
                headersSent: false,
                setHeader: () => {},
                status(code) {
                    this.statusCode = code;
                    return this;
                },
                send() {
                    return this;
                }
            };
            await new Promise((resolve) => {
                response.send = resolve;
                uploadRateLimit({ip: '198.51.100.10'}, response, resolve);
            });
            if (i === 30) {
                assert.strictEqual(response.statusCode, 429);
            }
        }
    } finally {
        if (fs.rmSync) {
            fs.rmSync(uploadRoot, {recursive: true, force: true});
        } else {
            fs.rmdirSync(uploadRoot, {recursive: true});
        }
    }

    const databaseRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dizquetv-db-'));
    try {
        diskdb.connect(databaseRoot, ['fixtures']);
        diskdb.fixtures.save({key: 'fixture', nested: {a: 1, b: 2}});
        diskdb.fixtures.update({key: 'fixture'}, {nested: {a: 3}});
        assert.deepStrictEqual(diskdb.fixtures.find()[0].nested, {a: 3});
    } finally {
        if (fs.rmSync) {
            fs.rmSync(databaseRoot, {recursive: true, force: true});
        } else {
            fs.rmdirSync(databaseRoot, {recursive: true});
        }
    }

    const seen = [];
    const server = http.createServer((req, res) => {
        seen.push({
            url: req.url,
            token: req.headers['x-plex-token'],
            method: req.method
        });
        if (req.url.startsWith('/image')) {
            res.writeHead(200, {'content-type': 'image/png'});
            res.end('synthetic image');
            return;
        }
        if (req.url.startsWith('/refresh')) {
            res.writeHead(200, {'content-type': 'text/plain'});
            res.end('ok');
            return;
        }
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({MediaContainer: {Metadata: []}}));
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dizquetv-cache-'));

    try {
        const fakeFfmpeg = path.join(cacheRoot, 'fake ffmpeg; version');
        fs.writeFileSync(fakeFfmpeg, '#!/bin/sh\nprintf "ffmpeg version 7.1 Copyright\\n"\n');
        fs.chmodSync(fakeFfmpeg, 0o755);
        const ffmpegInfo = new FFMPEGInfo({ffmpegPath: fakeFfmpeg});
        assert.strictEqual(await ffmpegInfo.getVersion(), '7.1');

        const plex = new Plex({uri: baseUrl, accessToken: 'synthetic-test-token'});
        const metadata = await plex.Get('/library/sections');
        assert.deepStrictEqual(metadata, {Metadata: []});
        assert.strictEqual(seen[0].token, 'synthetic-test-token');
        await plex.Put('/refresh', {channel: 4});
        assert.strictEqual(seen[1].method, 'PUT');
        assert.ok(seen[1].url.includes('channel=4'));
        assert.strictEqual(await plex.Post('/refresh'), 'ok');
        assert.strictEqual(seen[2].method, 'POST');

        const updates = [];
        const cacheImage = new CacheImageService({
            'cache-images': {update: (query, value) => updates.push({query, value})}
        }, {cachePath: cacheRoot});
        fs.mkdirSync(path.join(cacheRoot, 'images'));
        const dbFile = {url: 'synthetic-image-key', _id: 'synthetic-id'};
        const mimeType = await cacheImage.requestImageAndStore(`${baseUrl}/image`, dbFile);
        assert.strictEqual(mimeType, 'image/png');
        assert.strictEqual(
            fs.readFileSync(path.join(cacheRoot, 'images', dbFile.url), 'utf8'),
            'synthetic image'
        );
        assert.strictEqual(updates.length, 1);
        assert.strictEqual(seen[3].token, undefined);
    } finally {
        await new Promise((resolve) => server.close(resolve));
        if (fs.rmSync) {
            fs.rmSync(cacheRoot, {recursive: true, force: true});
        } else {
            fs.rmdirSync(cacheRoot, {recursive: true});
        }
    }

    console.log('Regression checks passed');
}

run().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
