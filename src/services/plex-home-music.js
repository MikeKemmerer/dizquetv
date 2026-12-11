const axios = require('axios');
const { SaxesParser } = require('saxes');

const userId = value => typeof value === 'string' && /^\d{1,20}$/.test(value);
const plexTrue = value => value === '1' || value === 'true';
const unavailable = () => new RangeError('That Plex Home profile is unavailable or not authorized on this server.');
const optedIn = connection => {
    try {
        const servers = JSON.parse(process.env.DIZQUETV_PLEX_HOME_SERVERS || '[]');
        return new URL(connection.uri).protocol === 'https:' && Array.isArray(servers) && servers.includes(connection.name);
    } catch { return false; }
};

function readRows(xml, name, container = 'MediaContainer') {
    const rows = [];
    let depth = 0, root = false;
    const parser = new SaxesParser();
    parser.on('doctype', () => { throw unavailable(); });
    parser.on('error', () => { throw unavailable(); });
    parser.on('opentag', ({ name: tag, attributes }) => {
        const matches = tag.toLowerCase() === name.toLowerCase();
        if (++depth === 1) root = container ? tag === container : matches;
        if (depth === (container ? 2 : 1) && matches) {
            if (rows.length >= 100) throw unavailable();
            rows.push(attributes);
        }
    });
    parser.on('closetag', () => { depth--; });
    parser.write(xml).close();
    if (!root) throw unavailable();
    return rows;
}

async function plexCloud(path, accessToken) {
    try {
        const { data } = await axios.get(new URL(path, 'https://plex.tv').href, {
            headers: { Accept: 'application/xml', 'X-Plex-Token': accessToken },
            timeout: 5000, signal: AbortSignal.timeout(7000), maxContentLength: 256 * 1024,
            maxRedirects: 0, proxy: false, responseType: 'text',
        });
        return data;
    } catch { throw unavailable(); }
}

function plexHomeMusic({ connection, serverClient, cloud = plexCloud, enabled = optedIn, now = Date.now }) {
    const cache = new Map();
    const allowed = grant => grant && enabled(grant);

    async function discover(id) {
        const grant = connection(id);
        if (!allowed(grant)) throw unavailable();
        const previous = cache.get(id);
        if (previous?.access === grant._sourceAccessId && previous.expires > now()) return previous.pending;
        if (previous && !previous.running) cache.delete(id);
        for (const [key, entry] of cache) if (!entry.running && entry.expires <= now()) cache.delete(key);
        if (cache.has(id) || cache.size >= 16) throw unavailable();
        const entry = { access: grant._sourceAccessId, expires: Infinity, running: true };
        cache.set(id, entry);
        entry.pending = (async () => {
            const [server, account, roster] = await Promise.all([
                serverClient(id).get('/'), cloud('/api/v2/user', grant.accessToken), cloud('/api/users/', grant.accessToken),
            ]);
            const machine = server?.MediaContainer?.machineIdentifier;
            if (typeof machine !== 'string' || !/^[a-z0-9-]{1,128}$/i.test(machine)) throw unavailable();
            const [owner] = readRows(account, 'user', null);
            if (!userId(owner?.id) || !plexTrue(owner.homeAdmin)) throw unavailable();
            const users = readRows(roster, 'User').filter(user => plexTrue(user.home));
            const shares = readRows(await cloud(`/api/servers/${machine}/shared_servers`, grant.accessToken), 'SharedServer');
            const latest = connection(id, entry.access);
            if (!allowed(latest) || latest.uri !== grant.uri || latest.accessToken !== grant.accessToken) throw unavailable();
            const name = user => user.title || user.username || `Profile ${user.id}`;
            const profiles = new Map([[owner.id, { id: owner.id, name: name(owner), admin: true }]]);
            for (const user of users) {
                if (!userId(user.id)) continue;
                if (profiles.has(user.id)) throw unavailable();
                const matches = shares.filter(share => share.userID === user.id);
                const token = matches.length === 1 ? matches[0].accessToken : null;
                // This credential is delegated to the member for this server, not a Home sign-in.
                profiles.set(user.id, { id: user.id, name: name(user),
                    token: typeof token === 'string' &&
                        /^[a-z0-9_-]{1,256}$/i.test(token) && token !== grant.accessToken ? token : null });
            }
            return { machine, profiles };
        })().then(value => {
            entry.running = false;
            entry.expires = now() + 30000;
            return value;
        }, () => {
            cache.delete(id);
            throw unavailable();
        });
        return entry.pending;
    }

    return { enabled: allowed, discover, unavailable };
}

module.exports = { plexHomeMusic };
