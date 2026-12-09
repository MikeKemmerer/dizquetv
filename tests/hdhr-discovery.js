const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const express = require('express');
const HDHR = require('../src/hdhr');

const udn = 'uuid:2020-03-S3LA-BG3LIA:2';
const mediaServer = 'urn:schemas-upnp-org:device:MediaServer:1';

function headers(message) {
    const result = {};
    for (const line of message.split('\r\n').slice(1)) {
        const i = line.indexOf(':');
        if (i !== -1) result[line.slice(0, i).toUpperCase()] = line.slice(i + 1).trim();
    }
    return result;
}

async function discovery() {
    const originalPort = process.env.PORT;
    process.env.PORT = '8123';
    const channels = [{number: 7, name: 'Seven'}, {number: 8, name: 'Hidden', stealth: true}];
    const hdhr = HDHR({'hdhr-settings': {find: () => [{tunerCount: 4}]}}, {
        getAllChannels: async () => channels
    });
    if (originalPort === undefined) delete process.env.PORT;
    else process.env.PORT = originalPort;

    const server = hdhr.ssdp;
    assert.strictEqual(server._locationPort, '8123');
    assert.strictEqual(server._locationPath, '/device.xml');
    assert.strictEqual(server._udn, udn);
    assert.strictEqual(server._allowWildcards, true);
    assert.strictEqual(server._ssdpSig, 'PsuedoTV/0.1 UPnP/1.0');

    // Bind and sends are synthetic; use the installed library's real parsing and serialization.
    server._start = cb => cb();
    server._initAdLoop = () => {};
    await server.start();
    server._mxDelay = false;
    const sent = [];
    const socket = {send: (buffer, offset, length, port, host, cb) => {
        sent.push({message: buffer.subarray(offset, offset + length).toString(), port, host});
        cb();
    }};
    server.sockets = {'127.0.0.1': socket};
    server._listener = socket;
    server._netmasks = {'127.0.0.1': '255.0.0.0'};
    server._nics = {'127.0.0.1': 'loopback'};
    server._sendFailing = {};

    function search(st) {
        sent.length = 0;
        server._parseMessage(`M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: ${st}\r\n\r\n`, {address: '127.0.0.1', port: 43210});
        return sent.map(packet => {
            assert.strictEqual(packet.host, '127.0.0.1');
            assert.strictEqual(packet.port, 43210);
            assert.match(packet.message, /^HTTP\/1\.1 200 OK\r\n/);
            const result = headers(packet.message);
            assert.strictEqual(result.LOCATION, 'http://127.0.0.1:8123/device.xml');
            assert.strictEqual(result.SERVER, 'PsuedoTV/0.1 UPnP/1.0');
            return result;
        });
    }
    for (const st of ['upnp:rootdevice', mediaServer]) {
        const results = search(st);
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].ST, st);
        assert.strictEqual(results[0].USN, `${udn}::${st}`);
    }
    assert.deepStrictEqual(new Set(search('ssdp:all').map(h => h.ST)), new Set([udn, 'upnp:rootdevice', mediaServer]));
    assert.strictEqual(search('urn:schemas-upnp-org:device:MediaServer:*').length, 1);
    assert.strictEqual(search('urn:example:unknown').length, 0);

    sent.length = 0;
    await new Promise(resolve => server.advertise(true, resolve));
    assert.deepStrictEqual(new Set(sent.map(packet => headers(packet.message).NT)), new Set([udn, 'upnp:rootdevice', mediaServer]));
    for (const packet of sent) {
        const advertisement = headers(packet.message);
        assert.strictEqual(advertisement.NTS, 'ssdp:alive');
        assert.strictEqual(advertisement.LOCATION, 'http://127.0.0.1:8123/device.xml');
        assert.strictEqual(advertisement.SERVER, 'PsuedoTV/0.1 UPnP/1.0');
    }

    const app = express();
    app.use(hdhr.router);
    const listener = await new Promise(resolve => {
        const value = app.listen(0, '127.0.0.1', () => resolve(value));
    });
    const base = `http://127.0.0.1:${listener.address().port}`;
    async function get(url) {
        return new Promise((resolve, reject) => {
            http.get(base + url, response => {
                let body = '';
                response.setEncoding('utf8');
                response.on('data', chunk => body += chunk);
                response.on('end', () => resolve({status: response.statusCode, type: response.headers['content-type'], body}));
            }).on('error', reject);
        });
    }
    try {
        const xml = await get('/device.xml');
        assert.strictEqual(xml.status, 200);
        assert.match(xml.type, /^application\/xml/);
        assert(xml.body.includes(`<URLBase>${base}</URLBase>`));
        assert(xml.body.includes(`<UDN>${udn}</UDN>`));
        assert(xml.body.includes(`<deviceType>${mediaServer}</deviceType>`));
        const discover = await get('/discover.json');
        assert.match(discover.type, /^application\/json/);
        const device = JSON.parse(discover.body);
        assert.strictEqual(device.TunerCount, 4);
        assert.strictEqual(device.BaseURL, base);
        assert.strictEqual(device.LineupURL, `${base}/lineup.json`);
        assert.deepStrictEqual(JSON.parse((await get('/lineup_status.json')).body), {
            ScanInProgress: 0, ScanPossible: 1, Source: 'Cable', SourceList: ['Cable']
        });
        assert.deepStrictEqual(JSON.parse((await get('/lineup.json')).body), [
            {GuideNumber: '7', GuideName: 'Seven', URL: `${base}/video?channel=7`}
        ]);
        channels.length = 0;
        assert.deepStrictEqual(JSON.parse((await get('/lineup.json')).body), [
            {GuideNumber: '1', GuideName: 'dizqueTV', URL: `${base}/setup`}
        ]);
    } finally {
        await new Promise(resolve => listener.close(resolve));
    }
}

function loadIndex(autoDiscovery, ssdp) {
    const handlers = {};
    const errors = [];
    let listen;
    const app = {use() {}, get() {}, listen(port, callback) { listen = callback; }};
    const expressMock = Object.assign(() => app, {static: () => () => {}});
    const services = class {
        on() {}
        setup() {}
        push() {}
        routerInterceptor() { return () => {}; }
        apiRouters() { return () => {}; }
        async load() {}
        async getAllChannels() { return []; }
        prepareRefresh() {}
        refresh() {}
    };
    const db = {
        connect() {},
        'hdhr-settings': {find: () => [{autoDiscovery}]},
        'xmltv-settings': {find: () => [{refresh: 0, cache: 0}]}
    };
    const modules = {
        diskdb: db, fs: {existsSync: () => true}, path,
        express: expressMock, 'body-parser': {json: () => () => {}},
        'express-fileupload': () => () => {}, i18next: {t: x => x},
        'i18next-http-middleware/cjs': {handle: () => () => {}},
        './src/services/configure-server-i18n': () => {},
        './src/services/uploaded-image-static': Object.assign(() => () => {}, {cached: () => () => {}}),
        './src/api': {router: () => () => {}},
        './src/database-migration': {initDB() {}},
        './src/video': {router: () => () => {}, shutdown: async () => {}},
        './src/hdhr': () => ({router: () => {}, ssdp}),
        './src/xmltv': {shutdown: async () => {}},
        './src/constants': {VERSION_NAME: 'test'},
        'node-graceful-shutdown': {onShutdown: (name, deps, fn) => { handlers[name] = fn; }}
    };
    const context = {
        require: name => modules[name] || services,
        process: {version: process.version, argv: [], env: {PORT: '8123', DATABASE: '.'}},
        __dirname: path.resolve(__dirname, '..'),
        console: {log() {}, error: (...args) => errors.push(args)},
        setTimeout() {}, setInterval() {}, clearInterval() {}
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8'), context, {filename: 'index.js'});
    return {listen: () => listen(), shutdown: handlers.hdhr, errors};
}

function deferred() {
    let resolve, reject;
    const promise = new Promise((a, b) => { resolve = a; reject = b; });
    return {promise, resolve, reject};
}

async function lifecycle() {
    let starts = 0, stops = 0;
    const disabled = loadIndex(false, {start() { starts++; }, stop() { stops++; }});
    disabled.listen();
    await disabled.shutdown();
    assert.strictEqual(starts, 0);
    assert.strictEqual(stops, 0);

    const pending = deferred(), stopped = deferred();
    const enabled = loadIndex(true, {start() { starts++; return pending.promise; }, stop() { stops++; return stopped.promise; }});
    enabled.listen();
    await Promise.resolve();
    assert.strictEqual(starts, 1);
    let finished = false;
    const shutdown = enabled.shutdown().then(() => { finished = true; });
    await Promise.resolve();
    assert.strictEqual(stops, 0);
    pending.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(stops, 1);
    assert.strictEqual(finished, false);
    stopped.resolve();
    await shutdown;
    assert.strictEqual(finished, true);

    const legacy = loadIndex(true, {start() {}, stop() { stops++; }});
    legacy.listen();
    await legacy.shutdown();
    assert.strictEqual(stops, 2);

    const failure = new Error('bind failed');
    const failed = loadIndex(true, {start: () => Promise.reject(failure), stop() { throw new Error('unexpected stop'); }});
    failed.listen();
    await failed.shutdown();
    assert.strictEqual(failed.errors.length, 1);
    assert.strictEqual(failed.errors[0][1], failure);

    const thrown = loadIndex(true, {start() { throw failure; }, stop() { throw new Error('unexpected stop'); }});
    thrown.listen();
    await thrown.shutdown();
    assert.strictEqual(thrown.errors[0][1], failure);

    const early = loadIndex(true, {start() { throw new Error('started after shutdown'); }});
    await early.shutdown();
    early.listen();
    await Promise.resolve();
}

(async () => {
    await discovery();
    await lifecycle();
    console.log('HDHR discovery compatibility tests passed');
})().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
