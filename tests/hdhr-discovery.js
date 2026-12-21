const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('node:net');
const dgram = require('node:dgram');
const { once } = require('node:events');
const path = require('path');
const vm = require('vm');
const express = require('express');
const HDHR = require('../src/hdhr');
const { bridge, requestedType } = require('../tools/hdhr-bridge.cjs');
const { crc32 } = require('node:zlib');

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

function controlRequest(key, value) {
    const name = Buffer.from(key + '\0');
    const body = Buffer.concat([Buffer.from([3, name.length]), name,
        value === undefined ? Buffer.alloc(0) : Buffer.concat([Buffer.from([4, value.length + 1]), Buffer.from(value + '\0')])]);
    const packet = Buffer.concat([Buffer.from([0, 4, 0, body.length]), body, Buffer.alloc(4)]);
    packet.writeUInt32LE(crc32(packet.subarray(0, -4)), packet.length - 4);
    return packet;
}

async function checkControl(control, requests) {
    const socket = net.connect(control.address().port, '127.0.0.1');
    socket.setTimeout(3000, () => socket.destroy(new Error('Control timeout')));
    const replies = [];
    try {
        await once(socket, 'connect');
        const payload = Buffer.concat(requests);
        socket.write(payload.subarray(0, 3));
        socket.end(payload.subarray(3));
        const chunks = [];
        for await (const chunk of socket) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        for (let i = 0; i < bytes.length;) {
            assert.strictEqual(bytes.readUInt16BE(i), 5);
            const end = i + 4 + bytes.readUInt16BE(i + 2);
            assert.strictEqual(bytes.readUInt32LE(end), crc32(bytes.subarray(i, end)));
            replies.push(bytes.subarray(i + 4, end));
            i = end + 4;
        }
        return replies;
    } finally { socket.destroy(); }
}

async function virtualTuner() {
    const request = Buffer.from('0002000a2d08000000010000000500000000', 'hex');
    const checksum = () => request.writeUInt32LE(crc32(request.subarray(0, -4)), request.length - 4);
    checksum();
    assert.strictEqual(requestedType(request), 0x2d);
    request[9] = 5;
    checksum();
    assert.strictEqual(requestedType(request), undefined, 'Storage requests must not find a tuner');
    request[9] = 1;
    assert.strictEqual(requestedType(request), undefined, 'Invalid CRC must be ignored');

    let tunes = 0, reads = 0, finish, transport, rejectReplacement;
    const additional = [];
    const source = http.createServer((req, res) => {
        assert.strictEqual(req.method, 'GET');
        if (req.url === '/lineup.json') reads++;
        if (req.url === '/lineup.json') return res.end(JSON.stringify([
            { GuideNumber: '3', GuideName: 'Fixture <A>', URL: `http://${req.headers.host}/video?channel=3` },
            { GuideNumber: '4', GuideName: 'Not a live channel', URL: `http://${req.headers.host}/setup` },
            ...additional.map(n => ({ GuideNumber: n, GuideName: `Test ${n}`, URL: `http://${req.headers.host}/video?channel=${n}` })),
        ]));
        if (req.url === '/video?channel=7') {
            res.once('finish', rejectReplacement);
            return res.writeHead(503).end();
        }
        assert(['/video?channel=3', '/video?channel=6'].includes(req.url));
        tunes++;
        if (transport) {
            res.write(transport.subarray(0, 413));
            res.write(transport.subarray(413));
        } else res.write('fixture stream');
        finish = () => res.end();
    });
    await new Promise(resolve => source.listen(0, '127.0.0.1', resolve));
    const service = bridge('127.0.0.1', source.address().port, 80, 2);
    try {
        await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
        await new Promise(resolve => service.control.listen(0, '127.0.0.1', resolve));
        checksum();
        const discoveryClient = dgram.createSocket('udp4');
        try {
            service.udp.bind(0, '127.0.0.1');
            await once(service.udp, 'listening');
            discoveryClient.send(request, service.udp.address().port, '127.0.0.1');
            const [answer] = await once(discoveryClient, 'message', { signal: AbortSignal.timeout(2000) });
            assert.strictEqual(answer.readUInt16BE(), 3);
            assert.strictEqual(answer.subarray(4, 10).toString('hex'), '010400000001',
                'A combined tuner/storage query must still receive a single tuner type');
        } finally { discoveryClient.close(); }
        const url = `http://127.0.0.1:${service.server.address().port}`;
        const control = (...requests) => checkControl(service.control, requests);
        const [model, write, status, unknown, help] = await control(controlRequest('/sys/model'),
            controlRequest('/sys/restart', 'self'), controlRequest('/tuner0/status'),
            controlRequest('/tuner2/status'), controlRequest('help'));
        assert(model.includes(Buffer.from('dizquetv_virtual_atsc\0')));
        assert.strictEqual(write[0], 5);
        assert(status.includes(Buffer.from('ch=none lock=none')));
        assert.strictEqual(unknown[0], 5);
        assert(help.includes(Buffer.from('/tuner0/status')));
        const corrupt = controlRequest('/sys/version');
        corrupt[corrupt.length - 1] ^= 1;
        assert.deepStrictEqual(await control(corrupt), []);
        const headers = { Origin: 'http://hdhomerun-app' };
        for (const route of ['/discover.json', '/lineup.json']) {
            const response = await fetch(url + route, { headers });
            assert.strictEqual(response.headers.get('access-control-allow-origin'), headers.Origin);
            const data = await response.json();
            if (route === '/lineup.json') assert.deepStrictEqual(data, [
                { GuideNumber: '3', GuideName: 'Fixture <A>', URL: 'http://127.0.0.1:5004/auto/v3' },
            ]);
        }
        assert.strictEqual((await fetch(url + '/lineup.json', { headers: { Origin: 'https://example.com' } })).status, 403);
        assert.strictEqual((await fetch(url + '/lineup.post?scan=start', { method: 'POST', headers })).status, 200);
        assert.strictEqual(reads, 2, 'A virtual scan must refresh the lineup with a read only');
        const [features, map, invalidMap, selected, info, other, missing, cleared] = await control(
            controlRequest('/sys/features'), controlRequest('/tuner0/channelmap', 'us-cable'),
            controlRequest('/tuner0/channelmap', 'us-bcast'), controlRequest('/tuner0/channel', 'qam256:3'),
            controlRequest('/tuner0/streaminfo'), controlRequest('/tuner1/channel'),
            controlRequest('/tuner0/vchannel', '4'), controlRequest('/tuner0/channel', 'none'));
        assert(features.includes(Buffer.from('channelmap: us-cable\n')));
        assert(map.includes(Buffer.from('us-cable\0')));
        assert.strictEqual(invalidMap[0], 5);
        assert(selected.includes(Buffer.from('qam256:3\0')));
        assert(info.includes(Buffer.from('1: 3 Fixture <A>')));
        assert(other.includes(Buffer.from('none\0')));
        assert.strictEqual(missing[0], 5);
        assert(cleared.includes(Buffer.from('none\0')));
        const [gap, searching, noProgram, next, found] = await control(
            controlRequest('/tuner0/channel', 'auto:4'), controlRequest('/tuner0/status'),
            controlRequest('/tuner0/streaminfo'), controlRequest('/tuner0/channel', 'auto:3'),
            controlRequest('/tuner0/status'));
        assert(gap.includes(Buffer.from('auto:4\0')));
        assert(searching.includes(Buffer.from('ch=auto:4 lock=none')));
        assert(noProgram.includes(Buffer.from('none\n\0')));
        assert(next.includes(Buffer.from('auto:3\0')));
        assert(found.includes(Buffer.from('ch=auto:3 lock=qam256')));
        assert.match(await (await fetch(url)).text(), /href="\/tuners.html"/);
        assert.match(await (await fetch(url + '/lineup.html')).text(), /Fixture &lt;A&gt;/);
        assert.match(await (await fetch(url + '/lineup.xml')).text(), /<GuideName>Fixture &lt;A&gt;<\/GuideName>/);
        assert.match(await (await fetch(url + '/lineup.m3u')).text(), /channel-number="3".*\nhttp:\/\/127\.0\.0\.1:5004\/auto\/v3/);
        const description = await (await fetch(url + '/dms/device.xml')).text();
        assert.match(description, /urn:schemas-upnp-org:device:MediaServer:1/);
        assert.match(description, /<controlURL>\/dms\/ContentDirectory<\/controlURL>/);
        const type = 'urn:schemas-upnp-org:service:ContentDirectory:1';
        const browse = (id, start) => fetch(url + '/dms/ContentDirectory', {
            method: 'POST', headers: { 'Content-Type': 'text/xml', SOAPAction: `"${type}#Browse"` },
            body: `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:Browse xmlns:u="${type}">
                <ObjectID>${id}</ObjectID><BrowseFlag>BrowseDirectChildren</BrowseFlag><Filter>*</Filter>
                <StartingIndex>${start}</StartingIndex><RequestedCount>1</RequestedCount><SortCriteria/>
                </u:Browse></s:Body></s:Envelope>`,
        }).then(r => r.text());
        assert.match(await browse('0', 0), /All channels/);
        const page = await browse('channels', 0);
        assert.match(page, /Fixture &amp;lt;A&amp;gt;/);
        assert.match(page, /127.0.0.1:5004\/auto\/v3/);
        assert.doesNotMatch(page, /Not a live channel/);
        assert.match(await browse('channels', 1), /<NumberReturned>0<\/NumberReturned><TotalMatches>1/);
        assert.match(await browse('missing', 0), /<errorCode>701/);
        additional.push('1');
        const [alias, actual, absent] = await control(controlRequest('/tuner0/channel', 'auto:101'),
            controlRequest('/tuner0/vchannel'), controlRequest('/tuner0/vchannel', '101'));
        assert(alias.includes(Buffer.from('auto:101\0')));
        assert(actual.includes(Buffer.from('\x04\x021\0')));
        assert.strictEqual(absent[0], 5);
        assert.strictEqual((await fetch(url + '/auto/ch101', { method: 'HEAD' })).status, 200);
        assert.strictEqual((await fetch(url + '/auto/v101', { method: 'HEAD' })).status, 404);
        additional.push('101');
        const [, original] = await control(controlRequest('/tuner0/channel', 'auto:101'), controlRequest('/tuner0/vchannel'));
        assert(original.includes(Buffer.from('101\0')));
        assert.strictEqual((await (await fetch(url + '/lineup_status.json', { headers })).json()).ScanInProgress, 0);
        assert.strictEqual((await fetch(url + '/auto/v4')).status, 404);
        assert.strictEqual((await fetch(url + '/api/version')).status, 404);
        assert.strictEqual((await fetch(url + '/auto/v3', { method: 'HEAD' })).status, 200);
        assert.strictEqual(tunes, 0);
        const result = await fetch(url + '/auto/v3?ignored=1', { headers });
        const [vchannel] = await control(controlRequest('/tuner0/vchannel'));
        assert(vchannel.includes(Buffer.from('\x04\x023\0')));
        assert.strictEqual((await (await fetch(url + '/status.json')).json())[0].VctNumber, '3');
        assert.strictEqual((await fetch(url + '/tuner0/v3')).status, 503);
        assert.strictEqual((await fetch(url + '/tuner2/v3')).status, 404);
        const firstFinish = finish;
        const second = await fetch(url + '/tuner1/ch3-1');
        assert.strictEqual((await fetch(url + '/auto/v3')).status, 503);
        const [refused, busy] = await control(controlRequest('/tuner1/channel', 'none'), controlRequest('/tuner1/status'));
        assert.strictEqual(refused[0], 5);
        assert(busy.includes(Buffer.from('ch=auto:3')));
        firstFinish();
        finish();
        assert.strictEqual(await result.text(), 'fixture stream');
        assert.strictEqual(await second.text(), 'fixture stream');
        assert.deepStrictEqual(await (await fetch(url + '/status.json')).json(), [{ Resource: 'tuner0' }, { Resource: 'tuner1' }]);
        assert.strictEqual(tunes, 2);
        assert.strictEqual((await fetch(url + '/auto/v3?duration=-1')).status, 400);
        const finite = await fetch(url + '/auto/v3?duration=1', { signal: AbortSignal.timeout(4000) });
        assert.strictEqual(finite.headers.get('transfer-encoding'), 'chunked');
        assert.strictEqual(await finite.text(), 'fixture stream');
        const receiver = dgram.createSocket('udp4');
        try {
            receiver.bind(0, '127.0.0.1');
            await once(receiver, 'listening');
            const port = receiver.address().port;
            const [selection, foreign, privileged] = await control(controlRequest('/tuner0/channel', 'auto:3'),
                controlRequest('/tuner0/target', `udp://127.0.0.2:${port}`), controlRequest('/tuner0/target', 'udp://127.0.0.1:53'));
            assert(selection.includes(Buffer.from('auto:3\0')));
            assert.strictEqual(foreign[0], 5);
            assert.strictEqual(privileged[0], 5);
            transport = Buffer.alloc(7 * 188, 0);
            for (let offset = 0; offset < transport.length; offset += 188) transport[offset] = 0x47;
            additional.push('6', '7');
            for (const protocol of ['rtp', 'udp']) {
                const message = once(receiver, 'message', { signal: AbortSignal.timeout(3000) });
                const dest = `${protocol}://127.0.0.1:${port}`;
                const [target] = await control(controlRequest('/tuner0/target', dest));
                assert(target.includes(Buffer.from(dest)));
                const [packet, peer] = await message;
                if (protocol === 'rtp') assert.strictEqual(packet.readUInt16BE(0), 0x8021);
                assert.deepStrictEqual(packet.subarray(protocol === 'rtp' ? 12 : 0), transport);
                if (protocol === 'rtp') {
                    const oldFinish = finish;
                    const retune = once(receiver, 'message', { signal: AbortSignal.timeout(3000) });
                    transport[1] = 6;
                    await control(controlRequest('/tuner0/channel', 'auto:6'));
                    const [newPacket, newPeer] = await retune;
                    assert.strictEqual(peer.port, newPeer.port);
                    assert.strictEqual(newPacket.readUInt32BE(8), packet.readUInt32BE(8));
                    assert.strictEqual(newPacket.readUInt16BE(2), (packet.readUInt16BE(2) + 1) & 0xffff);
                    assert.deepStrictEqual(newPacket.subarray(12), transport);
                    assert.notStrictEqual(oldFinish, finish);
                    const [invalid] = await control(controlRequest('/tuner0/vchannel', '4'));
                    assert.strictEqual(invalid[0], 5);
                    const rejected = new Promise(resolve => { rejectReplacement = resolve; });
                    await control(controlRequest('/tuner0/channel', 'auto:7'));
                    await Promise.race([rejected, new Promise((_, reject) =>
                        setTimeout(() => reject(new Error('Missing replacement tune')), 3000).unref())]);
                    assert.strictEqual((await (await fetch(url + '/status.json')).json())[0].VctNumber, '6');
                    const [stillPlaying] = await control(controlRequest('/tuner0/status'));
                    assert(stillPlaying.includes(Buffer.from('ch=auto:6 lock=qam256')));
                }
                const [released] = await control(controlRequest('/tuner0/target', 'none'));
                assert(released.includes(Buffer.from('none\0')));
            }
        } finally { receiver.close(); }
    } finally {
        await service.stop();
        source.close();
        source.closeAllConnections();
    }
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

function loadIndex(autoDiscovery, ssdp, source = {}) {
    const handlers = {};
    const dependencies = {};
    const errors = [];
    const exits = [], middleware = [], mediaStops = [];
    let listen, runtime, runtimeInputs, apiArgs, programming, programmingArgs, videoArgs;
    let fillerGenerator, fillerRouteInputs, browserPlayerInputs;
    const app = {use(...args) { middleware.push(...args); }, get() {}, listen(port, callback) { listen = callback; }};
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
        './src/api': {router: (...args) => { apiArgs = args; return () => {}; }},
        './src/dao/plex-server-db': class { getSourceConnection(id) { return { _id: id }; } },
        './src/services/source-runtime': {SourceRuntime: class {
            constructor(inputs) {
                runtimeInputs = inputs;
                runtime = this;
                this.followedSources = {};
                this.generations = {};
                this.accepting = true;
                this.started = false;
                this.starts = 0;
            }
            async start() { this.starts++; if (source.start) await source.start(); this.started = true; }
            async stop() { this.accepting = false; if (source.stop) await source.stop(); this.started = false; }
        }},
        './src/services/programming-service': class {
            constructor(...args) { programming = this; programmingArgs = args; }
        },
        './src/database-migration': {initDB() {}},
        './src/services/hard-break-schedule': { HardBreakSchedule: class {} },
        './src/services/generated-channel': { GeneratedChannels: class {
            constructor() { this.active = new Map(); }
            shutdown() {}
        } },
        './src/services/weather-forecast': { weatherForecast: () => ({}), weatherLocations: () => async () => [] },
        './src/services/generated-music': { generatedMusic: () => ({}) },
        './src/services/filler-generator': {FillerGenerator: class {
            constructor() { fillerGenerator = this; }
            async stop() { mediaStops.push('filler'); }
        }},
        './src/services/filler-generator-api': inputs => { fillerRouteInputs = inputs; return () => {}; },
        './src/services/browser-tv': {browserTv: inputs => {
            browserPlayerInputs = inputs;
            return { router: () => {}, stop: () => mediaStops.push('browser') };
        }},
        './src/video': {router: (...args) => { videoArgs = args; return () => {}; },
            shutdown: async () => { mediaStops.push('video'); }},
        './src/hdhr': () => ({router: () => {}, ssdp}),
        './src/xmltv': {shutdown: async () => {}},
        './src/constants': {VERSION_NAME: 'test'},
        'node-graceful-shutdown': {onShutdown: (name, deps, fn) => { handlers[name] = fn; dependencies[name] = deps; }}
    };
    const context = {
        require: name => modules[name] || services,
        process: {version: process.version, argv: [], env: {PORT: '8123', DATABASE: '.'}, exit: code => exits.push(code)},
        __dirname: path.resolve(__dirname, '..'),
        console: {log() {}, error: (...args) => errors.push(args)},
        setTimeout() {}, setInterval() {}, clearInterval() {}
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8'), context, {filename: 'index.js'});
    return {listen: () => listen(), shutdown: handlers.hdhr, errors, exits,
        runtime, runtimeInputs, apiArgs, programming, programmingArgs, videoArgs, handlers, dependencies,
        fillerGenerator, fillerRouteInputs, browserPlayerInputs, mediaStops, middleware,
        admission: middleware.find(value => typeof value === 'function' && value.length === 3)};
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

async function sourceLifecycle() {
    const started = deferred(), stopped = deferred();
    const app = loadIndex(false, {}, { start: () => started.promise, stop: () => stopped.promise });
    assert.strictEqual(app.runtime.starts, 0, 'Construction started source discovery');
    assert.strictEqual(app.apiArgs[1], app.runtimeInputs.channelService);
    assert.strictEqual(app.apiArgs[9].followedSources, app.runtime.followedSources);
    assert.strictEqual(app.apiArgs[9].generations, app.runtime.generations);
    assert.strictEqual(app.programmingArgs[0], app.runtimeInputs.onDemandService);
    assert.strictEqual(app.programmingArgs[1], app.runtime.generations);
    assert.strictEqual(app.videoArgs[3], app.programming);
    assert.strictEqual(app.apiArgs[9].plexServerDB.getSourceConnection('saved-profile')._id, 'saved-profile');
    assert.strictEqual(app.runtimeInputs.resolveConnection('saved-profile')._id, 'saved-profile');
    assert.strictEqual(app.fillerRouteInputs.generator, app.fillerGenerator);
    assert.strictEqual(app.fillerRouteInputs.plexServerDB, app.apiArgs[9].plexServerDB);
    assert.strictEqual(app.browserPlayerInputs.port(), 8123);
    assert.ok(app.middleware.includes('/api/filler-generator'));
    assert.ok(app.middleware.includes('/api/browser-tv'));
    await app.handlers['filler-generator']();
    await app.handlers.video();
    assert.deepStrictEqual(app.mediaStops, ['filler', 'browser', 'video']);
    const response = { headers: {}, status(code) { this.code = code; return this; },
        set(value) { Object.assign(this.headers, value); return this; }, json(value) { this.value = value; } };
    let admitted = 0;
    app.admission({}, response, () => admitted++);
    assert.strictEqual(response.code, 503);
    assert.strictEqual(response.value.error, 'SOURCE_RUNTIME_NOT_READY');
    assert.strictEqual(response.headers['Cache-Control'], 'no-store');
    assert.strictEqual(response.headers['Retry-After'], '5');
    app.listen();
    assert.strictEqual(app.runtime.starts, 1);
    started.resolve();
    await new Promise(resolve => setImmediate(resolve));
    app.admission({}, response, () => admitted++);
    assert.strictEqual(admitted, 1);
    let finished = false;
    const closing = app.handlers['source-runtime']().then(() => { finished = true; });
    app.admission({}, response, () => admitted++);
    assert.strictEqual(admitted, 1);
    assert.strictEqual(response.value.error, 'SOURCE_RUNTIME_STOPPING');
    await Promise.resolve();
    assert.strictEqual(finished, false);
    stopped.resolve();
    await closing;
    assert.deepStrictEqual(Array.from(app.dependencies['active-channels']), ['source-runtime']);
    assert.deepStrictEqual(Array.from(app.dependencies['xmltv-writer']), ['source-runtime', 'active-channels']);
    app.listen();
    assert.strictEqual(app.runtime.starts, 1, 'Late HTTP readiness restarted a stopped runtime');

    const drain = deferred();
    const failure = new Error('Synthetic recovery failure');
    const failed = loadIndex(false, {}, { start: () => Promise.reject(failure), stop: () => drain.promise });
    failed.listen();
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(failed.errors[0][1], failure);
    assert.deepStrictEqual(failed.exits, [], 'Startup exited before source work drained');
    drain.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepStrictEqual(failed.exits, [1]);
}

(async () => {
    await discovery();
    await virtualTuner();
    await lifecycle();
    await sourceLifecycle();
    console.log('HDHR discovery compatibility and application source lifecycle tests passed');
})().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
