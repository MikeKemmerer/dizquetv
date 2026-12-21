#!/usr/bin/env node
const dgram = require('node:dgram');
const http = require('node:http');
const net = require('node:net');
const { randomBytes } = require('node:crypto');
const os = require('node:os');
const { pipeline } = require('node:stream');
const { crc32 } = require('node:zlib');
const { mediaServer, xml } = require('./hdhr-media-server.cjs');

const deviceId = 0x1ffd0007;
const tuner = 1;
const multiType = 0x2d;
const wildcard = 0xffffffff;

// Discovery and control use the same TLV framing, with a little-endian CRC.
function fields(packet, type) {
    const end = packet.length - 4;
    if (packet.length < 8 || packet.length > 1460 || packet.readUInt16BE() !== type ||
        packet.readUInt16BE(2) !== end - 4 || crc32(packet.subarray(0, end)) !== packet.readUInt32LE(end)) return;
    const result = [];
    for (let i = 4; i < end;) {
        if (end - i < 2) return;
        const tag = packet[i++];
        let length = packet[i++];
        if (length & 0x80) {
            if (i === end) return;
            length = (length & 0x7f) | (packet[i++] << 7);
        }
        if (i + length > end) return;
        result.push([tag, packet.subarray(i, i + length)]);
        i += length;
    }
    return result;
}

function requestedType(packet) {
    let match;
    for (const [tag, value] of fields(packet, 2) || []) {
        if (tag === 2 && (value.length !== 4 || ![deviceId, wildcard].includes(value.readUInt32BE()))) return;
        if (tag === 1 || tag === multiType) {
            if (!value.length || value.length % 4 || (tag === 1 && value.length !== 4)) return;
            for (let j = 0; j < value.length; j += 4) {
                if ([tuner, wildcard].includes(value.readUInt32BE(j))) match = tag;
            }
        }
    }
    return match;
}

function frame(type, entries) {
    const body = Buffer.concat(entries.flatMap(([tag, data]) => {
        const n = data.length;
        return [Buffer.from(n < 128 ? [tag, n] : [tag, 0x80 | (n & 0x7f), n >> 7]), data];
    }));
    const packet = Buffer.alloc(body.length + 8);
    packet.writeUInt16BE(type);
    packet.writeUInt16BE(body.length, 2);
    body.copy(packet, 4);
    packet.writeUInt32LE(crc32(packet.subarray(0, -4)), packet.length - 4);
    return packet;
}

function reply(device) {
    const id = Buffer.alloc(4);
    id.writeUInt32BE(deviceId);
    return frame(3, [
        [1, Buffer.from([0, 0, 0, tuner])], [2, id],
        [0x2a, Buffer.from(device.BaseURL)], [0x10, Buffer.from([device.TunerCount])],
        [0x27, Buffer.from(device.LineupURL)],
    ]);
}

const channelMap = 'us-cable';
const cableModes = ['auto', 'auto6c', 'qam', 'qam256', 'qam64'];

function cableChannel(channels, number) {
    // Config GUI's US cable stepper starts at 2. Never shadow a real channel 101.
    return channels.find(c => c.GuideNumber === number) ||
        (number === '101' && channels.find(c => c.GuideNumber === '1'));
}

// Config GUI receives the transport stream itself and hands it to VLC over loopback.
async function relayTransport(input, session) {
    const size = 7 * 188;
    const { header, destination } = session;
    let tail = Buffer.alloc(0);
    for await (const chunk of input) {
        const data = tail.length ? Buffer.concat([tail, chunk]) : chunk;
        let offset = 0;
        while (offset + size <= data.length) {
            if (session.input !== input) return;
            const payload = data.subarray(offset, offset + size);
            if (payload[0] !== 0x47) throw new Error('Not a transport stream');
            if (header) {
                header.writeUInt16BE((header.readUInt16BE(2) + 1) & 0xffff, 2);
                header.writeUInt32BE(Math.floor(performance.now() * 90) >>> 0, 4);
            }
            await new Promise((resolve, reject) => destination.send(header ? [header, payload] : payload,
                error => error ? reject(error) : resolve()));
            session.bytes += size;
            offset += size;
        }
        tail = data.subarray(offset);
    }
}

async function controlReply(packet, device, getStatus, scanning, select) {
    const request = fields(packet, 4);
    if (!request) return;
    const text = value => Buffer.from(`${value}\0`);
    const error = message => frame(5, [[5, text(message)]]);
    if (request.length < 1 || request.length > 2 || request[0][0] !== 3 ||
        (request.length === 2 && request[1][0] !== 4)) return error('invalid request');
    const name = request[0][1];
    if (name.length > 100 || name.indexOf(0) !== name.length - 1 || !name.length) return error('invalid name');
    const key = name.toString('utf8', 0, name.length - 1);
    const index = Number(/^\/tuner(\d+)\//.exec(key)?.[1] || 0);
    if (request.length === 2) {
        const data = request[1][1];
        if (!data.length || data.length > 64 || data.indexOf(0) !== data.length - 1) return error('invalid value');
        const value = data.toString('utf8', 0, data.length - 1);
        const prefix = `/tuner${index}/`;
        if (index >= device.TunerCount || !key.startsWith(prefix)) return error('read-only virtual tuner');
        const failure = await select(index, key.slice(prefix.length), value);
        if (failure) return error(failure);
    }
    const status = getStatus(index);
    if (!status) return error('unknown getset variable');
    const channel = status.VctNumber || 'none';
    const rate = status.NetworkRate || 0;
    const physical = status.physical || (channel === 'none' ? 'none' : `auto:${channel}`);
    // Cable scans advance on "none" and stop at a mapped virtual program. There are no RF measurements.
    const lock = status.VctNumber ? (physical.startsWith('qam64:') ? 'qam64' : 'qam256') : 'none';
    const signal = `ch=${physical} lock=${lock} ss=0 snq=0 seq=0`;
    const network = `bps=${rate} pps=${Math.round(rate / (188 * 8))}`;
    const prefix = `/${status.Resource}/`;
    const values = {
        '/lineup/scan': scanning ? 'state=scan' : 'state=none progress=100% found=0',
        '/sys/model': device.FirmwareName, '/sys/hwmodel': device.ModelNumber,
        '/sys/version': device.FirmwareVersion, '/sys/friendlyname': device.FriendlyName,
        '/sys/features': `channelmap: ${channelMap}\nmodulation: qam256 qam64\nauto-modulation: auto auto6c qam\n`,
        [`${prefix}channelmap`]: channelMap, [`${prefix}channel`]: physical,
        [`${prefix}vchannel`]: channel, [`${prefix}program`]: status.VctNumber ? '1' : '0', [`${prefix}filter`]: '',
        [`${prefix}target`]: status.TargetIP ? `${status.TargetProtocol || 'http'}://${status.TargetIP}:${status.TargetPort}` : 'none',
        [`${prefix}lockkey`]: 'none', [`${prefix}streaminfo`]: status.VctNumber ? `1: ${channel} ${status.VctName.slice(0, 200)}\n` : 'none\n',
        [`${prefix}status`]: `${signal} ${network}`,
        [`${prefix}debug`]: `tun: ${signal}\nnet: ${network}\n`,
    };
    if (key === 'help') return frame(5, [[3, name], [4, text(Object.keys(values).join('\n') + '\n')]]);
    if (!Object.hasOwn(values, key)) return error('unknown getset variable');
    return frame(5, [[3, name], [4, text(values[key])]]);
}

function devicePage(route, device, statuses, channels) {
    let title = 'dizqueTV virtual tuner';
    let content = `<p>${device.DeviceID} &middot; ${device.TunerCount} tuner slots</p><nav><ul>
        <li><a href="/lineup.html">Channel lineup</a></li>
        <li><a href="/tuners.html">Tuner status</a></li>
        <li><a href="/system.html">System information</a></li></ul></nav>`;
    if (route === '/lineup.html') {
        title = 'Channel lineup';
        content = channels.length ? `<ul>${channels.map(c =>
            `<li><a href="${c.URL}">${c.GuideNumber} ${xml(c.GuideName)}</a></li>`).join('')}</ul>` :
            '<p>No visible channels. Add a channel in dizqueTV.</p>';
    } else if (route === '/tuners.html') {
        title = 'Tuner status';
        content = `<ul>${statuses.map((status, index) => `<li>Tuner ${index}: ${status.VctNumber ?
            `${status.VctNumber} ${xml(status.VctName)} (${status.NetworkRate} bps)` : 'Idle'}</li>`).join('')}</ul>
            <a href="/tuners.html">Refresh status</a>`;
    } else if (route === '/system.html') {
        title = 'System information';
        content = `<p>Model: ${device.ModelNumber}</p><p>Device ID: ${device.DeviceID}</p>
            <p>Bridge version: ${device.FirmwareVersion}</p><p>HTTP streaming only. No antenna or RF controls.</p>`;
    }
    return `<!doctype html><html lang="en"><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>${title} | dizqueTV</title>
        <style>body{font:1rem/1.5 "Segoe UI",sans-serif;margin:1rem;overflow-wrap:anywhere}
        main{display:block;max-width:36rem;margin:auto}h1{font-size:1.5rem;margin:0}
        @media(min-width:28rem){body{margin:2rem 3rem}}
        ul{padding-left:1.5rem}a{display:inline-block;padding:.5rem 0}@media(pointer:coarse){a{padding:.75rem 0}}</style>
        </head><body><main><h1>${title}</h1>${content}
        ${route === '/' ? '' : '<p><a href="/">Device home</a></p>'}</main></body></html>`;
}

function bridge(address, upstreamPort, port = 80, count = 1) {
    const nic = Object.values(os.networkInterfaces()).flat().find(item => item.family === 'IPv4' && item.address === address);
    const validPort = n => Number.isInteger(n) && n > 0 && n <= 65535;
    if (!nic || !/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|127\.)/.test(address) ||
        !validPort(upstreamPort) || !validPort(port) || upstreamPort === port || [5004, 65001].includes(upstreamPort) ||
        port === 65001 || !Number.isInteger(count) || count < 1 || count > 32) {
        throw new Error('Usage: node hdhr-bridge.cjs <local private IPv4> <local dizqueTV port> [HTTP port]');
    }
    const ipv4 = ip => ip.split('.').reduce((n, part) => (n << 8) | Number(part), 0);
    const mask = ipv4(nic.netmask);
    const network = ipv4(address) & mask;
    const local = ip => (ipv4(ip) & mask) === network && ipv4(ip) !== network && ipv4(ip) !== (network | ~mask);
    const base = `http://${address}${port === 80 ? '' : `:${port}`}`;
    const upstream = `http://127.0.0.1:${upstreamPort}`;
    const device = {
        FriendlyName: 'dizqueTV', ModelNumber: 'dizqueTV-Virtual', FirmwareName: 'dizquetv_virtual_atsc',
        FirmwareVersion: '20261220', DeviceID: deviceId.toString(16).toUpperCase(),
        TunerCount: count, BaseURL: base, LineupURL: `${base}/lineup.json`,
    };
    // A multi-type query can request both DVR and tuner. This device is only a tuner.
    const response = reply(device);
    const udp = dgram.createSocket('udp4');
    let lastReply = 0;
    udp.on('message', (packet, peer) => {
        if (!local(peer.address) || Date.now() - lastReply < 50) return;
        if (!requestedType(packet)) return;
        lastReply = Date.now();
        udp.send(response, peer.port, peer.address, error => {
            if (error) console.error('Discovery reply failed:', error.code);
        });
    });

    async function lineup(cancel) {
        const timeout = AbortSignal.timeout(5000);
        const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
        const result = await fetch(`${upstream}/lineup.json`, { redirect: 'error', signal });
        if (!result.ok) throw new Error('Lineup unavailable');
        const channels = await result.json();
        return channels.filter(item => typeof item.GuideNumber === 'string' && /^\d{1,10}$/.test(item.GuideNumber) &&
            item.URL === `${upstream}/video?channel=${item.GuideNumber}`).map(item => {
            const { GuideNumber } = item;
            const GuideName = String(item.GuideName || GuideNumber).replace(/[\x00-\x1f\x7f]/g, ' ');
            const channel = { GuideNumber, GuideName };
            for (const key of ['VideoCodec', 'AudioCodec', 'HD', 'Favorite']) {
                if (item[key] === 1 || (typeof item[key] === 'string' && /^[A-Z0-9.-]{1,16}$/.test(item[key]))) channel[key] = item[key];
            }
            return { ...channel, URL: `http://${address}:5004/auto/v${GuideNumber}` };
        }).sort((a, b) => Number(a.GuideNumber) - Number(b.GuideNumber));
    }
    let scan;
    const slots = Array(count).fill(null);
    // Config GUI can select a program without occupying a streaming slot or touching the saved channel.
    const selections = Array(count).fill(null);
    let stopping = false;
    function startSource(session, channel, selection) {
        // Keep the destination, RTP sequence and previous stream until the replacement produces data.
        session.pending?.destroy();
        const source = session.pending = http.get(`${upstream}/video?channel=${channel.GuideNumber}`, input => {
            if (session.pending !== source || input.statusCode !== 200) {
                input.destroy();
                return failed();
            }
            input.once('readable', () => {
                if (session.pending !== source || !input.readableLength) return failed();
                const previous = session.source;
                session.pending = null;
                session.source = source;
                session.input = input;
                session.channel = channel;
                session.started = Date.now();
                session.bytes = 0;
                selections[session.index] = selection;
                previous?.destroy();
                relayTransport(input, session).then(failed, failed);
            });
            input.once('error', failed);
            input.once('end', () => { if (session.pending === source) failed(); });
        });
        function failed() {
            if (session.source === source) session.close();
            else if (session.pending === source) {
                session.pending = null;
                if (!session.source) session.close();
            }
        }
        source.setTimeout(70000, () => source.destroy(new Error('Stream stalled')));
        source.on('error', failed);
    }
    async function target(index, value, peer) {
        const active = slots[index];
        if (active && (!active.protocol || active.client.remoteAddress !== peer)) return 'tuner in use';
        if (value === 'none') {
            active?.close();
            return;
        }
        const match = /^(udp|rtp):\/\/([0-9.]+):(\d{1,5})$/.exec(value);
        if (!match || match[2] !== peer) return 'invalid target';
        const port = Number(match[3]);
        if (port < 1024 || port > 65535) return 'invalid target';
        const selected = selections[index];
        if (!selected?.VctNumber || selected.peer !== peer) return 'select a channel first';
        if (active?.protocol === match[1] && active.client.remotePort === port) return;
        const channel = (await lineup()).find(item => item.GuideNumber === selected.VctNumber);
        if (!channel || stopping || slots[index] !== active || selections[index] !== selected) return 'channel unavailable';
        active?.close();
        const destination = dgram.createSocket('udp4');
        const header = match[1] === 'rtp' ? randomBytes(12) : null;
        if (header) header.writeUInt16BE(0x8021); // RTP v2, static payload type 33 (MPEG-TS)
        const session = slots[index] = {
            index, channel, destination, header, client: { remoteAddress: peer, remotePort: port }, protocol: match[1],
            bytes: 0, started: Date.now(),
            close() {
                if (slots[index] !== session) return;
                slots[index] = null;
                clearTimeout(session.timer);
                session.pending?.destroy();
                session.source?.destroy();
                destination.close();
            },
        };
        destination.on('error', session.close);
        session.timer = setTimeout(session.close, 60000);
        destination.connect(port, peer, () => {
            if (slots[index] !== session) return;
            startSource(session, channel, selected);
        });
    }
    async function select(peer, index, property, value) {
        if (property === 'target') {
            try { return await target(index, value, peer); } catch { return 'target unavailable'; }
        }
        if (property === 'channelmap') return value === channelMap ? null : 'unsupported channel map';
        const active = slots[index];
        if (active && (!active.protocol || active.client.remoteAddress !== peer)) return 'tuner in use';
        if (property === 'program') return selections[index]?.VctNumber && value === '1' ? null : 'unknown program';
        if (property !== 'channel' && property !== 'vchannel') return 'read-only virtual tuner';
        if (value === 'none' || value === '0') {
            active?.close();
            selections[index] = null;
            return;
        }
        const match = /^(?:([a-z0-9]+):)?(\d{1,10})$/.exec(value);
        if (!match || (match[1] && (property === 'vchannel' || !cableModes.includes(match[1])))) return 'invalid channel';
        const prior = selections[index];
        let channels;
        try { channels = await lineup(); } catch { return 'lineup unavailable'; }
        if (stopping || slots[index] !== active || selections[index] !== prior) return 'tuner in use';
        const channel = property === 'channel' ? cableChannel(channels, match[2]) :
            channels.find(item => item.GuideNumber === match[2]);
        const physical = `${match[1] || 'auto'}:${match[2]}`;
        if (!channel) {
            if (property !== 'channel' || Number(match[2]) < 2 || Number(match[2]) > 158 || active) return 'unknown channel';
            selections[index] = { peer, physical };
            return;
        }
        const selected = { peer, physical, VctNumber: channel.GuideNumber, VctName: channel.GuideName };
        if (!active) selections[index] = selected;
        else if (active.channel.GuideNumber !== channel.GuideNumber) startSource(active, channel, selected);
        else {
            active.pending?.destroy();
            active.pending = null;
            selections[index] = selected;
        }
    }
    function tunerStatus(index) {
        if (index >= count) return;
        const status = { Resource: `tuner${index}` };
        const active = slots[index];
        if (!active) return status;
        const { channel, client, started, bytes } = active;
        return { ...status, VctNumber: channel.GuideNumber, VctName: channel.GuideName,
            TargetIP: client.remoteAddress, TargetPort: client.remotePort, TargetProtocol: active.protocol,
            NetworkRate: Math.round(bytes * 8000 / Math.max(1, Date.now() - started)) };
    }
    const statuses = () => Array.from(slots.keys(), tunerStatus);
    function controlStatus(peer, index) {
        if (slots[index]?.client.remoteAddress === peer) slots[index].timer?.refresh();
        const status = tunerStatus(index);
        return selections[index] ? { ...status, ...selections[index] } : status;
    }
    const media = mediaServer(device, address, lineup, statuses);
    const clients = new Set();
    const control = net.createServer({ allowHalfOpen: true }, socket => {
        if (!local(socket.remoteAddress)) return socket.destroy();
        clients.add(socket);
        socket.on('close', () => clients.delete(socket));
        socket.on('error', () => socket.destroy());
        socket.setTimeout(30000, () => socket.destroy());
        let pending = Buffer.alloc(0);
        async function serve() {
            for await (const chunk of socket) {
                pending = Buffer.concat([pending, chunk]);
                while (pending.length >= 4) {
                    const size = 8 + pending.readUInt16BE(2);
                    if (size > 1460 || pending.readUInt16BE() !== 4) return socket.destroy();
                    if (pending.length < size) break;
                    const response = await controlReply(pending.subarray(0, size), device,
                        controlStatus.bind(null, socket.remoteAddress), !!scan, select.bind(null, socket.remoteAddress));
                    if (!response || socket.destroyed || socket.writableLength > 32768) return socket.destroy();
                    socket.write(response);
                    pending = pending.subarray(size);
                }
            }
            socket.end();
        }
        serve().catch(() => socket.destroy());
    });
    control.maxConnections = 16;
    async function handle(req, res) {
        if (!local(req.socket.remoteAddress)) return res.writeHead(403).end();
        const origin = req.headers.origin;
        if (origin && !['http://hdhomerun-app', 'https://hdhomerun-app', base].includes(origin)) {
            console.log('Unsupported viewer origin');
            return res.writeHead(403).end();
        }
        if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'close');
        const route = req.url.split('?', 1)[0];
        const tune = /^\/(?:auto|tuner(\d+))\/(?:v(\d+)|ch(\d+)(?:-1)?)$/.exec(route);
        if (req.socket.localPort === 5004 && port !== 5004 && !tune) return res.writeHead(404).end();
        if (route.startsWith('/dms/')) return media.handle(req, res, route);
        const refresh = route === '/lineup.post';
        const page = ['/', '/lineup.html', '/tuners.html', '/system.html'].includes(route);
        if (!page && !tune && !refresh && !['/discover.json', '/lineup.json', '/lineup.xml', '/lineup.m3u', '/lineup_status.json', '/status.json'].includes(route)) {
            return res.writeHead(404).end();
        }
        if (req.method === 'OPTIONS') return res.writeHead(204, { 'Access-Control-Allow-Methods': refresh ? 'POST' : 'GET, HEAD' }).end();
        if (refresh ? req.method !== 'POST' : !['GET', 'HEAD'].includes(req.method)) return res.writeHead(405).end();
        console.log(origin ? 'app' : 'local', req.method, route);
        try {
            if (page) {
                const channels = route === '/lineup.html' ? await lineup() : [];
                const body = Buffer.from(devicePage(route, device, statuses(), channels));
                return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length,
                    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'" }).end(body);
            }
            if (refresh) {
                const action = new URLSearchParams(req.url.split('?')[1]).get('scan');
                if (action === 'abort') {
                    scan?.abort();
                    return res.writeHead(200).end();
                }
                if (action !== 'start') return res.writeHead(400).end();
                // A virtual scan just reads the current lineup. Never forward a mutation to dizqueTV.
                if (!scan) {
                    scan = new AbortController();
                    try { await lineup(scan.signal); } finally { scan = null; }
                }
                return res.writeHead(200).end();
            }
            if (route === '/lineup.xml' || route === '/lineup.m3u') {
                const channels = await lineup();
                if (route === '/lineup.xml') {
                    const entries = channels.map(c => '<Program>' + Object.entries(c).map(([key, value]) =>
                        `<${key}>${xml(value)}</${key}>`).join('') + '</Program>');
                    res.setHeader('Content-Type', 'text/xml; charset=utf-8');
                    return res.end(`<Lineup>${entries.join('')}</Lineup>`);
                }
                res.setHeader('Content-Type', 'text/plain; charset=utf-8');
                return res.end('#EXTM3U\n' + channels.map(({ GuideNumber: n, GuideName: name, URL }) =>
                    `#EXTINF:-1 channel-id="${n}" channel-number="${n}" tvg-name="${name.replaceAll('"', "'")}",${name}\n${URL}\n`).join(''));
            }
            if (!tune) {
                const data = route === '/discover.json' ? device : route === '/lineup.json' ? await lineup() :
                    route === '/status.json' ? statuses() :
                    { ScanInProgress: scan ? 1 : 0, ScanPossible: 1, Source: 'Cable', SourceList: ['Cable'] };
                const body = Buffer.from(JSON.stringify(data));
                return res.writeHead(200, { 'Content-Type': 'application/json; charset="utf-8"', 'Content-Length': body.length }).end(body);
            }
            // Only relay a currently visible channel, never a caller-provided path or URL.
            const channels = await lineup();
            const channel = tune[3] ? cableChannel(channels, tune[3]) : channels.find(item => item.GuideNumber === tune[2]);
            if (!channel) return res.writeHead(404).end();
            if (res.destroyed) return;
            const index = tune[1] === undefined ? slots.indexOf(null) : Number(tune[1]);
            if (index >= count) return res.writeHead(404).end();
            if (req.method === 'HEAD') return res.writeHead(200, { 'Content-Type': 'video/mp2t' }).end();
            if (index < 0 || slots[index]) return res.writeHead(503, {
                'X-HDHomeRun-Error': index < 0 ? '805 All Tuners In Use' : '804 Tuner In Use',
            }).end();
            const duration = new URLSearchParams(req.url.split('?')[1]).get('duration');
            if (duration !== null && (!/^\d{1,7}$/.test(duration) || Number(duration) < 1 || Number(duration) > 2147483)) {
                return res.writeHead(400).end();
            }
            let timer;
            selections[index] = null;
            const source = http.get(`${upstream}/video?channel=${channel.GuideNumber}`, input => {
                if (input.statusCode !== 200) {
                    input.destroy();
                    return res.writeHead(503).end();
                }
                // Finite requests need a terminating chunk to distinguish completion from a dropped connection.
                res.useChunkedEncodingByDefault = duration !== null;
                res.writeHead(200, { 'Content-Type': 'video/mp2t' });
                if (duration) timer = setTimeout(() => res.end(), Number(duration) * 1000);
                input.on('data', chunk => { session.bytes += chunk.length; });
                pipeline(input, res, () => source.destroy());
            });
            const session = slots[index] = { source, channel, client: req.socket, bytes: 0, started: Date.now() };
            source.setTimeout(70000, () => source.destroy(new Error('Stream stalled')));
            source.once('error', () => {
                if (!res.headersSent) res.writeHead(503).end();
                else res.destroy();
            });
            res.once('close', () => {
                clearTimeout(timer);
                source.destroy();
                slots[index] = null;
            });
        } catch {
            res.writeHead(503).end();
        }
    }
    const server = http.createServer(handle);
    const stream = port === 5004 ? server : http.createServer(handle);
    function stop() {
        stopping = true;
        scan?.abort();
        for (const slot of slots) {
            if (slot?.protocol) slot.close();
            else slot?.source.destroy();
        }
        control.close();
        for (const socket of clients) socket.destroy();
        try { udp.close(); } catch {}
        for (const listener of new Set([server, stream])) {
            listener.close();
            listener.closeAllConnections();
        }
        return media.stop();
    }
    return { server, stream, udp, control, media, stop };
}

module.exports = { bridge, requestedType };
async function main() {
    const [address, upstream, port = '80'] = process.argv.slice(2);
    if (!/^\d{1,5}$/.test(upstream)) throw new Error('Missing local dizqueTV port');
    const result = await fetch(`http://127.0.0.1:${upstream}/discover.json`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!result.ok) throw new Error('Could not load dizqueTV tuner settings');
    const settings = await result.json();
    const { server, stream, udp, control, media, stop } = bridge(address, Number(upstream), Number(port), Number(settings.TunerCount));
    function fail(error) {
        console.error('HDHomeRun bridge:', error.code);
        process.exitCode = 1;
        stop();
    }
    server.on('error', fail);
    if (stream !== server) stream.on('error', fail);
    control.on('error', fail);
    udp.on('error', fail);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    function advertise() {
        control.listen(65001, address, () => udp.bind(65001, '0.0.0.0', () => {
            media.start().then(() => console.log('dizqueTV tuner ready'), fail);
        }));
    }
    server.listen(Number(port), address, () => {
        if (stream === server) advertise();
        else stream.listen(5004, address, advertise);
    });
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
