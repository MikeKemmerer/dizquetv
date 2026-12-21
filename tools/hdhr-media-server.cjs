const os = require('node:os');
const { crc32 } = require('node:zlib');
const { Server } = require('node-ssdp');
const { SaxesParser } = require('saxes');

const mediaType = 'urn:schemas-upnp-org:device:MediaServer:1';
const serviceType = name => `urn:schemas-upnp-org:service:${name}:1`;
const soap = 'http://schemas.xmlsoap.org/soap/envelope/';
const protocol = 'http-get:*:video/mpeg:*';
const services = {
    ContentDirectory: {
        Browse: ['ObjectID BrowseFlag Filter StartingIndex RequestedCount SortCriteria', 'Result NumberReturned TotalMatches UpdateID'],
        GetSearchCapabilities: ['', 'SearchCaps'],
        GetSortCapabilities: ['', 'SortCaps'],
        GetSystemUpdateID: ['', 'Id'],
    },
    ConnectionManager: {
        GetProtocolInfo: ['', 'Source Sink'],
        GetCurrentConnectionIDs: ['', 'ConnectionIDs'],
        GetCurrentConnectionInfo: ['ConnectionID', 'RcsID AVTransportID ProtocolInfo PeerConnectionManager PeerConnectionID Direction Status'],
    },
};

function xml(value) {
    return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

function description(name) {
    const variables = new Set();
    const actions = Object.entries(services[name]).map(([action, args]) => {
        const list = args.map((names, i) => names ? names.split(' ').map(arg => {
            variables.add(arg);
            return `<argument><name>${arg}</name><direction>${i ? 'out' : 'in'}</direction>` +
                `<relatedStateVariable>A_ARG_TYPE_${arg}</relatedStateVariable></argument>`;
        }).join('') : '').join('');
        return `<action><name>${action}</name><argumentList>${list}</argumentList></action>`;
    });
    const types = [...variables].map(arg => {
        const type = ['ConnectionID', 'RcsID', 'AVTransportID', 'PeerConnectionID'].includes(arg) ? 'i4' :
            ['StartingIndex', 'RequestedCount', 'NumberReturned', 'TotalMatches', 'UpdateID', 'Id'].includes(arg) ? 'ui4' : 'string';
        return `<stateVariable sendEvents="no"><name>A_ARG_TYPE_${arg}</name><dataType>${type}</dataType></stateVariable>`;
    });
    return `<scpd xmlns="urn:schemas-upnp-org:service-1-0"><specVersion><major>1</major><minor>0</minor></specVersion>` +
        `<actionList>${actions.join('')}</actionList><serviceStateTable>${types.join('')}</serviceStateTable></scpd>`;
}

function parseAction(body, service) {
    const parser = new SaxesParser({ xmlns: true });
    const args = Object.create(null);
    let depth = 0, action, key;
    const invalid = () => { throw new Error('Invalid SOAP request'); };
    parser.on('doctype', invalid);
    parser.on('opentag', ({ local, uri }) => {
        depth++;
        if (depth === 1 && (uri !== soap || local !== 'Envelope')) invalid();
        if (depth === 2 && (uri !== soap || local !== 'Body')) invalid();
        if (depth === 3) {
            if (action || uri !== serviceType(service) || !Object.hasOwn(services[service], local)) invalid();
            action = local;
        }
        if (depth === 4) {
            if (Object.hasOwn(args, local)) invalid();
            key = local;
            args[key] = '';
        }
        if (depth > 4) invalid();
    });
    parser.on('text', text => { if (depth === 4) args[key] += text; });
    parser.on('closetag', () => depth--);
    parser.write(body).close();
    if (!action) invalid();
    return { action, args };
}

function browse(channels, args, update) {
    const { ObjectID: id, BrowseFlag: flag, StartingIndex: offset = '0', RequestedCount: count = '0' } = args;
    if (!['BrowseMetadata', 'BrowseDirectChildren'].includes(flag) ||
        !/^\d{1,10}$/.test(offset) || !/^\d{1,10}$/.test(count)) return 402;
    if (args.SortCriteria) return 709;
    const container = (id, parent, title, size) =>
        `<container id="${id}" parentID="${parent}" restricted="1" childCount="${size}">` +
        `<dc:title>${title}</dc:title><upnp:class>object.container</upnp:class></container>`;
    const item = c => `<item id="v${c.GuideNumber}" parentID="channels" restricted="1">` +
        `<dc:title>${c.GuideNumber} ${xml(c.GuideName)}</dc:title><upnp:class>object.item.videoItem.videoBroadcast</upnp:class>` +
        `<upnp:channelNr>${c.GuideNumber}</upnp:channelNr><res protocolInfo="${protocol}">${xml(c.URL)}</res></item>`;
    const folder = container('channels', '0', 'All channels', channels.length);
    let entries;
    if (flag === 'BrowseMetadata') {
        if (id === '0') entries = [container('0', '-1', 'dizqueTV', 1)];
        else if (id === 'channels') entries = [folder];
        else {
            const channel = channels.find(c => `v${c.GuideNumber}` === id);
            if (!channel) return 701;
            entries = [item(channel)];
        }
    } else if (id === '0') entries = [folder];
    else if (id === 'channels') entries = channels.map(item);
    else return 701;
    const page = entries.slice(Number(offset), Number(offset) + Math.min(Number(count) || 256, 256));
    const result = '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" ' +
        'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
        page.join('') + '</DIDL-Lite>';
    return { Result: result, NumberReturned: page.length, TotalMatches: entries.length, UpdateID: update };
}

function mediaServer(device, address, lineup, statuses) {
    const udn = `uuid:3f4360de-25aa-44b6-8442-0000${device.DeviceID.toLowerCase()}`;
    const iface = Object.entries(os.networkInterfaces()).find(([, ips]) => ips.some(ip => ip.address === address))[0];
    const ssdp = new Server({ udn, interfaces: [iface], ignoreOtherSubnets: true, ssdpTtl: 1,
        location: `${device.BaseURL}/dms/device.xml`, ssdpSig: 'dizqueTV/1.0 UPnP/1.0' });
    const types = ['upnp:rootdevice', mediaType, ...Object.keys(services).map(serviceType)];
    for (const type of types) ssdp.addUSN(type);
    const list = Object.keys(services).map(name => `<service><serviceType>${serviceType(name)}</serviceType>` +
        `<serviceId>urn:upnp-org:serviceId:${name}</serviceId><SCPDURL>/dms/${name}.xml</SCPDURL>` +
        `<controlURL>/dms/${name}</controlURL><eventSubURL/></service>`).join('');
    const root = `<root xmlns="urn:schemas-upnp-org:device-1-0"><specVersion><major>1</major><minor>0</minor></specVersion>` +
        `<device><deviceType>${mediaType}</deviceType><friendlyName>dizqueTV</friendlyName><manufacturer>dizqueTV</manufacturer>` +
        `<modelName>${device.ModelNumber}</modelName><serialNumber>${device.DeviceID}</serialNumber><UDN>${udn}</UDN>` +
        `<serviceList>${list}</serviceList><presentationURL>/</presentationURL></device></root>`;
    async function run(action, args) {
        switch (action) {
        case 'GetProtocolInfo': return { Source: protocol, Sink: '' };
        case 'GetCurrentConnectionIDs': return { ConnectionIDs: statuses().flatMap((s, i) => s.VctNumber ? [i] : []).join(',') };
        case 'GetCurrentConnectionInfo':
            if (!statuses()[args.ConnectionID]?.VctNumber) return 706;
            return { RcsID: -1, AVTransportID: -1, ProtocolInfo: protocol, PeerConnectionManager: '',
                PeerConnectionID: -1, Direction: 'Output', Status: 'OK' };
        case 'GetSearchCapabilities': return { SearchCaps: '' };
        case 'GetSortCapabilities': return { SortCaps: '' };
        default: {
            const channels = await lineup();
            const update = crc32(JSON.stringify(channels));
            return action === 'Browse' ? browse(channels, args, update) : { Id: update };
        }
        }
    }
    async function handle(req, res, route) {
        const send = (code, body) => {
            const data = Buffer.from(`<?xml version="1.0" encoding="utf-8"?>${body}`);
            res.writeHead(code, { 'Content-Type': 'text/xml; charset=utf-8', 'Content-Length': data.length }).end(data);
        };
        const envelope = body => `<s:Envelope xmlns:s="${soap}" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>${body}</s:Body></s:Envelope>`;
        const fault = code => send(500, envelope('<s:Fault><faultcode>s:Client</faultcode><faultstring>UPnPError</faultstring>' +
            `<detail><UPnPError xmlns="urn:schemas-upnp-org:control-1-0"><errorCode>${code}</errorCode>` +
            '<errorDescription>Request failed</errorDescription></UPnPError></detail></s:Fault>'));
        const name = route.slice(5).replace(/\.xml$/, '');
        if (req.method === 'GET' || req.method === 'HEAD') {
            if (route === '/dms/device.xml') return send(200, root);
            if (route.endsWith('.xml') && Object.hasOwn(services, name)) return send(200, description(name));
        }
        if (req.method !== 'POST' || !Object.hasOwn(services, name) || route.endsWith('.xml')) return res.writeHead(404).end();
        if (!/^text\/xml\b/i.test(req.headers['content-type'] || '')) return res.writeHead(415).end();
        let parsed;
        try {
            let size = 0;
            const chunks = [];
            for await (const chunk of req) {
                size += chunk.length;
                if (size > 16384) return res.writeHead(413).end();
                chunks.push(chunk);
            }
            parsed = parseAction(Buffer.concat(chunks).toString(), name);
        } catch { return fault(402); }
        const { action, args } = parsed;
        const query = `${serviceType(name)}#${action}`;
        if (![query, `"${query}"`].includes(req.headers.soapaction)) return fault(401);
        let result;
        try { result = await run(action, args); } catch { return fault(501); }
        if (typeof result === 'number') return fault(result);
        const content = Object.entries(result).map(([key, value]) => `<${key}>${xml(value)}</${key}>`).join('');
        send(200, envelope(`<u:${action}Response xmlns:u="${serviceType(name)}">${content}</u:${action}Response>`));
    }
    return { handle, start: () => ssdp.start(), stop: () => ssdp.stop() };
}

module.exports = { mediaServer, xml };
