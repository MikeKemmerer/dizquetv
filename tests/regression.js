const assert = require('assert');
const fs = require('fs');
const http = require('http');
const express = require('express');
const os = require('os');
const path = require('path');
const diskdb = require('diskdb');
const axios = require('axios');

const safeUploadName = require('../src/services/safe-upload-name');
const api = require('../src/api');
const FFMPEGInfo = require('../src/ffmpeg-info');
const Plex = require('../src/plex');
const PlexTranscoder = require('../src/plexTranscoder');
const CacheImageService = require('../src/services/cache-image-service');
const configureServerI18n = require('../src/services/configure-server-i18n');
const uploadedImageStatic = require('../src/services/uploaded-image-static');
const ChannelDB = require('../src/dao/channel-db');
const ChannelService = require('../src/services/channel-service');
const FillerDB = require('../src/dao/filler-db');
const CustomShowDB = require('../src/dao/custom-show-db');
const uuidv4 = require('../src/services/uuid');
const databaseMigration = require('../src/database-migration');
const helperFuncs = require('../src/helperFuncs');

async function run() {
    const streamedPrograms = [{title: 'First', duration: 1000}, {title: 'Second', duration: 2000}];
    const channelApp = express();
    channelApp.use(api.router({}, {
        getChannel: async (number) => number === 12 ? {programs: streamedPrograms} : null
    }, {}, {}, {}, {}, {}, {}, {}));
    const channelServer = await new Promise((resolve) => {
        const listener = channelApp.listen(0, '127.0.0.1', () => resolve(listener));
    });
    try {
        for (const [number, expectedStatus] of [[12, 200], [13, 404]]) {
            const result = await new Promise((resolve, reject) => {
                http.get(`http://127.0.0.1:${channelServer.address().port}/api/channel/programs/${number}`, (response) => {
                    let body = '';
                    response.setEncoding('utf8');
                    response.on('data', (chunk) => { body += chunk; });
                    response.on('end', () => resolve({status: response.statusCode, body}));
                }).on('error', reject);
            });
            assert.strictEqual(result.status, expectedStatus);
            if (expectedStatus === 200) {
                assert.deepStrictEqual(JSON.parse(result.body), streamedPrograms);
            }
        }
    } finally {
        await new Promise((resolve) => channelServer.close(resolve));
    }

    const identifiers = new Set(Array.from({length: 100}, () => uuidv4()));
    assert.strictEqual(identifiers.size, 100);
    for (const id of identifiers) {
        assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }

    const serverI18n = require('i18next').createInstance();
    await configureServerI18n(serverI18n);
    assert.strictEqual(serverI18n.t('event.server_started'), 'Server Started');

    const channelStart = 1700000000000;
    const futureProgram = helperFuncs.getCurrentProgramAndTimeElapsed(channelStart - 1500, {
        startTime: channelStart,
        duration: 2000,
        programs: [{duration: 1000}, {duration: 1000}]
    });
    assert.strictEqual(futureProgram.programIndex, -1);
    assert.strictEqual(futureProgram.program.duration, 1500);
    const activeProgram = helperFuncs.getCurrentProgramAndTimeElapsed(channelStart + 500, {
        startTime: channelStart,
        duration: 2000,
        programs: [{duration: 1000}, {duration: 1000}]
    });
    assert.strictEqual(activeProgram.programIndex, 0);
    assert.strictEqual(activeProgram.timeElapsed, 500);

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
    const uploadHandler = uploadLayer.route.stack[2].handle;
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
        assert.strictEqual(uploadLayer.route.stack.length, 3,
            'the upload rate limiter and bounded multipart parser must precede the save handler');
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

        const multipartApp = express();
        multipartApp.use(api.router({}, {}, {}, {}, {}, {}, {}, {}, {}));
        const multipartServer = await new Promise(resolve => {
            const listener = multipartApp.listen(0, '127.0.0.1', () => resolve(listener));
        });
        async function sendMultipart(parts) {
            const boundary = `synthetic-${uuidv4()}`;
            const bodyParts = [];
            for (const part of parts) {
                const disposition = part.filename
                    ? `form-data; name="${part.name}"; filename="${part.filename}"`
                    : `form-data; name="${part.name}"`;
                bodyParts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: ${disposition}\r\n`));
                if (part.filename) {
                    bodyParts.push(Buffer.from(`Content-Type: ${part.contentType || 'image/png'}\r\n`));
                }
                bodyParts.push(Buffer.from('\r\n'), part.data || Buffer.alloc(0), Buffer.from('\r\n'));
            }
            bodyParts.push(Buffer.from(`--${boundary}--\r\n`));
            const body = Buffer.concat(bodyParts);
            return await new Promise((resolve, reject) => {
                const request = http.request({
                    host: '127.0.0.1',
                    port: multipartServer.address().port,
                    path: '/api/upload/image',
                    method: 'POST',
                    headers: {
                        'Content-Type': `multipart/form-data; boundary=${boundary}`,
                        'Content-Length': body.length,
                    },
                    timeout: 15000,
                }, response => {
                    let text = '';
                    response.setEncoding('utf8');
                    response.on('data', chunk => { text += chunk; });
                    response.on('end', () => resolve({status: response.statusCode, body: text}));
                });
                request.on('timeout', () => request.destroy(new Error('multipart upload timed out')));
                request.on('error', reject);
                request.end(body);
            });
        }
        try {
            const saved = await sendMultipart([{
                name: 'image', filename: 'multipart-logo.png', data: Buffer.from('synthetic image')
            }]);
            assert.strictEqual(saved.status, 200);
            assert.strictEqual(
                fs.readFileSync(path.join(uploadRoot, 'images', 'uploads', 'multipart-logo.png'), 'utf8'),
                'synthetic image'
            );

            const duplicates = await sendMultipart([
                {name: 'image', filename: 'duplicate-one.png', data: Buffer.from('one')},
                {name: 'image', filename: 'duplicate-two.png', data: Buffer.from('two')},
            ]);
            assert.strictEqual(duplicates.status, 413);
            const extraField = await sendMultipart([
                {name: 'image', filename: 'field-logo.png', data: Buffer.from('image')},
                {name: 'comment', data: Buffer.from('extra')},
            ]);
            assert.strictEqual(extraField.status, 413);

            const tooLarge = await sendMultipart([{
                name: 'image',
                filename: 'oversized.png',
                data: Buffer.alloc(25 * 1024 * 1024 + 1, 120),
            }]);
            assert.strictEqual(tooLarge.status, 413);
            assert.strictEqual(fs.existsSync(path.join(uploadRoot, 'images', 'uploads', 'duplicate-one.png')), false);
            assert.strictEqual(fs.existsSync(path.join(uploadRoot, 'images', 'uploads', 'field-logo.png')), false);
            assert.strictEqual(fs.existsSync(path.join(uploadRoot, 'images', 'uploads', 'oversized.png')), false);
            for (let attempt = 0; attempt < 100; attempt++) {
                const temporary = fs.readdirSync(path.join(uploadRoot, 'images', 'uploads'))
                    .filter(name => name.startsWith('.upload-'));
                if (temporary.length === 0) break;
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            assert.deepStrictEqual(
                fs.readdirSync(path.join(uploadRoot, 'images', 'uploads')).filter(name => name.startsWith('.upload-')),
                [],
                'rejected multipart requests must not leave partial uploads'
            );
        } finally {
            await new Promise(resolve => multipartServer.close(resolve));
        }

        const uploadDirectory = path.join(uploadRoot, 'images', 'uploads');
        fs.writeFileSync(path.join(uploadDirectory, 'active.html'), '<script>throw 1</script>');
        fs.writeFileSync(path.join(uploadDirectory, 'active.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>throw 1</script></svg>');
        const uploadApp = express();
        uploadApp.use('/images', uploadedImageStatic(path.join(uploadRoot, 'images')));
        uploadApp.use('/cache/images', (req, res, next) => {
            res.set('Content-Type', req.path.endsWith('.png') ? 'image/png' : 'text/html');
            next();
        }, uploadedImageStatic.cached(uploadDirectory));
        const uploadServer = await new Promise((resolve) => {
            const listener = uploadApp.listen(0, '127.0.0.1', () => resolve(listener));
        });
        try {
            async function getUpload(name) {
                return await new Promise((resolve, reject) => {
                    http.get(`http://127.0.0.1:${uploadServer.address().port}/images/uploads/${name}`, (res) => {
                        res.resume();
                        res.on('end', () => resolve(res));
                    }).on('error', reject);
                });
            }
            const raster = await getUpload('channel-logo.png');
            assert.strictEqual(raster.statusCode, 200);
            assert.strictEqual(raster.headers['content-type'], 'image/png');
            assert.strictEqual(raster.headers['x-content-type-options'], 'nosniff');
            assert.ok(raster.headers['content-security-policy'].includes('sandbox'));
            assert.strictEqual(raster.headers['content-disposition'], undefined);
            for (const name of ['active.html', 'active.svg']) {
                const active = await getUpload(name);
                assert.strictEqual(active.statusCode, 200);
                assert.strictEqual(active.headers['content-type'], 'application/octet-stream');
                assert.strictEqual(active.headers['content-disposition'], 'attachment');
                assert.strictEqual(active.headers['x-content-type-options'], 'nosniff');
                assert.ok(active.headers['content-security-policy'].includes("script-src 'none'"));
            }
            for (const requestPath of ['/images/%75ploads/active.html', '/images//uploads/active.html', '/images/./uploads/active.html']) {
                const active = await new Promise((resolve, reject) => {
                    http.get({host: '127.0.0.1', port: uploadServer.address().port, path: requestPath}, (res) => {
                        res.resume();
                        res.on('end', () => resolve(res));
                    }).on('error', reject);
                });
                assert.strictEqual(active.statusCode, 200);
                assert.strictEqual(active.headers['content-disposition'], 'attachment');
                assert.strictEqual(active.headers['content-type'], 'application/octet-stream');
            }
            const cachedActive = await new Promise((resolve, reject) => {
                http.get(`http://127.0.0.1:${uploadServer.address().port}/cache/images/active.html`, (res) => {
                    res.resume();
                    res.on('end', () => resolve(res));
                }).on('error', reject);
            });
            assert.strictEqual(cachedActive.headers['content-type'], 'application/octet-stream');
            assert.strictEqual(cachedActive.headers['content-disposition'], 'attachment');
            assert.strictEqual(cachedActive.headers['x-content-type-options'], 'nosniff');
            const cachedRaster = await new Promise((resolve, reject) => {
                http.get(`http://127.0.0.1:${uploadServer.address().port}/cache/images/channel-logo.png`, (res) => {
                    res.resume();
                    res.on('end', () => resolve(res));
                }).on('error', reject);
            });
            assert.strictEqual(cachedRaster.headers['content-type'], 'image/png');
            assert.strictEqual(cachedRaster.headers['content-disposition'], undefined);
        } finally {
            await new Promise((resolve) => uploadServer.close(resolve));
        }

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

    const channelRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dizquetv-channel-'));
    try {
        const channelDirectory = path.join(channelRoot, 'channels');
        fs.mkdirSync(channelDirectory);
        const channelDB = new ChannelDB(channelDirectory);
        const channelService = new ChannelService(channelDB);
        const channel = {
            number: 12,
            name: 'Synthetic channel',
            startTime: 1700000000000,
            fillerCollections: [],
            fallback: [],
            programs: [
                {key: 'first', duration: 1000, startTime: 1700000000000},
                {key: 'second', duration: 2000, startTime: 1700000001000}
            ]
        };
        await channelService.saveChannel(12, channel);
        const savedChannel = await channelDB.getChannel(12);
        assert.strictEqual(savedChannel.startTime, 1700000000000);
        assert.deepStrictEqual(savedChannel.programs.map((program) => program.key), ['first', 'second']);
        assert.deepStrictEqual(savedChannel.programs.map((program) => program.startTime), [1700000000000, 1700000001000]);
        assert.strictEqual(savedChannel.duration, 3000);
    } finally {
        if (fs.rmSync) {
            fs.rmSync(channelRoot, {recursive: true, force: true});
        } else {
            fs.rmdirSync(channelRoot, {recursive: true});
        }
    }

    const fillerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dizquetv-filler-'));
    try {
        const fillerId = 'synthetic-filler';
        const currentChannel = {
            number: 12,
            name: 'Synthetic channel',
            fillerCollections: [{id: fillerId}]
        };
        const channelUpdates = [];
        const channelService = {
            getAllChannelNumbers: async () => [12],
            getChannel: async () => currentChannel,
            saveChannel: async (number, channel) => channelUpdates.push({number, channel})
        };
        const fillerDB = new FillerDB(fillerRoot, channelService);
        const createdFillerId = await fillerDB.createFiller({name: 'Synthetic filler'});
        assert.strictEqual((await fillerDB.getFiller(createdFillerId)).name, 'Synthetic filler');
        const customShowDB = new CustomShowDB(fillerRoot);
        const createdShowId = await customShowDB.createShow({name: 'Synthetic show'});
        assert.strictEqual((await customShowDB.getShow(createdShowId)).name, 'Synthetic show');
        assert.notStrictEqual(createdFillerId, createdShowId);
        fs.writeFileSync(path.join(fillerRoot, `${fillerId}.json`), '{}');
        await fillerDB.deleteFiller(fillerId);
        assert.strictEqual(channelUpdates.length, 1);
        assert.deepStrictEqual(channelUpdates[0].channel.fillerCollections, []);
        assert.strictEqual(fs.existsSync(path.join(fillerRoot, `${fillerId}.json`)), false);
    } finally {
        if (fs.rmSync) {
            fs.rmSync(fillerRoot, {recursive: true, force: true});
        } else {
            fs.rmdirSync(fillerRoot, {recursive: true});
        }
    }

    const migrationRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dizquetv-migration-'));
    try {
        const migrationChannels = path.join(migrationRoot, 'channels');
        fs.mkdirSync(migrationChannels);
        const fixture = {
            number: 12,
            name: 'Synthetic 1.5.5 channel',
            startTime: 1700000000000,
            duration: 3000,
            fillerCollections: [],
            programs: [
                {key: 'first', duration: 1000, startTime: 1700000000000},
                {key: 'second', duration: 2000, startTime: 1700000001000}
            ]
        };
        fs.writeFileSync(path.join(migrationChannels, '12.json'), JSON.stringify(fixture));
        const migrationDB = diskdb.connect(migrationRoot, ['db-version']);
        migrationDB['db-version'].save({version: 805});
        databaseMigration.initDB(migrationDB, new ChannelDB(migrationChannels), path.resolve(__dirname, '..'));
        const afterMigration = JSON.parse(fs.readFileSync(path.join(migrationChannels, '12.json'), 'utf8'));
        assert.deepStrictEqual(afterMigration, fixture);
        assert.strictEqual(migrationDB['db-version'].find()[0].version, 805);
    } finally {
        if (fs.rmSync) {
            fs.rmSync(migrationRoot, {recursive: true, force: true});
        } else {
            fs.rmdirSync(migrationRoot, {recursive: true});
        }
    }

    const seen = [];
    let interruptedImageRequests = 0;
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
        if (req.url.startsWith('/interrupted-image')) {
            interruptedImageRequests++;
            res.writeHead(200, {'content-type': 'image/png'});
            if (interruptedImageRequests === 1) {
                res.write('partial image');
                setImmediate(() => res.destroy());
            } else {
                res.end('recovered image');
            }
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
        const signIn = new Plex({uri: baseUrl});
        let signInRequest;
        signIn.doRequest = async (request) => {
            signInRequest = request;
            return {
                statusCode: 201,
                body: JSON.stringify({user: {authToken: 'synthetic-sign-in-token'}})
            };
        };
        assert.deepStrictEqual(await signIn.SignIn('synthetic-user', 'synthetic-password'), {
            accessToken: 'synthetic-sign-in-token'
        });
        assert.deepStrictEqual(signInRequest.form, {
            'user[login]': 'synthetic-user',
            'user[password]': 'synthetic-password'
        });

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

        const interruptedFile = {url: 'synthetic-interrupted-image', _id: 'synthetic-interrupted-id'};
        await assert.rejects(cacheImage.requestImageAndStore(`${baseUrl}/interrupted-image`, interruptedFile));
        const interruptedPath = path.join(cacheRoot, 'images', interruptedFile.url);
        assert.strictEqual(fs.existsSync(interruptedPath), false, 'failed downloads must not publish partial cache files');
        assert.deepStrictEqual(
            fs.readdirSync(path.join(cacheRoot, 'images')).filter(name => name.includes(interruptedFile.url)),
            [],
            'failed downloads must remove their unique temporary files'
        );
        assert.strictEqual(await cacheImage.requestImageAndStore(`${baseUrl}/interrupted-image`, interruptedFile), 'image/png');
        assert.strictEqual(fs.readFileSync(interruptedPath, 'utf8'), 'recovered image');
        assert.strictEqual(updates.length, 2, 'cache metadata is updated only after a successful retry');

        const originalAxiosRequest = axios.request;
        const originalConsoleError = console.error;
        const plexErrors = [];
        axios.request = async () => {
            const error = new Error('synthetic transport failure');
            error.config = {headers: {'X-Plex-Token': 'synthetic-plex-secret'}};
            throw error;
        };
        console.error = (...args) => plexErrors.push(args);
        try {
            const failingPlex = new Plex({uri: baseUrl, accessToken: 'synthetic-plex-secret'});
            assert.strictEqual(await failingPlex.checkServerStatus(), -1);
            assert.ok(!JSON.stringify(plexErrors).includes('synthetic-plex-secret'),
                'Plex status logs must not include request credentials');
            await assert.rejects(failingPlex.Get('/'), /Plex request failed/);
        } finally {
            axios.request = originalAxiosRequest;
            console.error = originalConsoleError;
        }

        const originalAxiosPost = axios.post;
        const transcoderLogs = [];
        axios.post = () => Promise.reject(Object.assign(new Error('synthetic request rejected'), {
            config: {headers: {'X-Plex-Token': 'synthetic-playback-secret'}}
        }));
        try {
            const transcoder = new PlexTranscoder(
                'synthetic-client',
                {uri: baseUrl, accessToken: 'synthetic-playback-secret'},
                {updatePlayStatus: true, debugLogging: true},
                {number: 12},
                {key: '/library/metadata/1', start: 1000, duration: 60000}
            );
            transcoder.log = message => transcoderLogs.push(String(message));
            transcoder.getStatusUrl = () => `http://synthetic.invalid?X-Plex-Token=synthetic-playback-secret`;
            assert.strictEqual(await transcoder.updatePlex(), false);
            assert.strictEqual(transcoder.currTimeMs, 31000);
            assert.ok(!transcoderLogs.join('\n').includes('synthetic-playback-secret'),
                'failed playback reporting must not log the credential-bearing status URL');
        } finally {
            axios.post = originalAxiosPost;
        }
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
