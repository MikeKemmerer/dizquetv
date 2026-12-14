const axios = require('axios');

const LIMITS = Object.freeze({ pageSize: 200, pages: 1000, items: 50000, bytes: 16 * 1024 * 1024, timeout: 60000 });
const TYPES = { movie: 1, episode: 4, track: 10, video: null };

function failure(code) {
    const error = new Error(code);
    error.code = code;
    return error;
}

function identifier(value) {
    return (typeof value === 'string' || typeof value === 'number') && /^\d{1,20}$/.test(String(value));
}

function text(value, maximum = 1024) {
    if (typeof value !== 'string' || value.length > maximum || /[\u0000-\u001f]/.test(value)) {
        throw failure('SOURCE_INVALID_RESPONSE');
    }
    return value;
}

class PlexSourceDiscovery {
    constructor({ request = config => axios.request(config), limits = {} } = {}) {
        this.request = request;
        this.limits = { ...LIMITS, ...limits };
    }

    async resolve(item, source, connection, { signal = AbortSignal.timeout(60000), budget = { bytes: 0 } } = {}) {
        let origin;
        try { origin = new URL(connection.uri); } catch { throw failure('SOURCE_CONNECTION_CHANGED'); }
        if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password ||
            origin.search || origin.hash || origin.pathname !== '/' ||
            typeof connection.accessToken !== 'string' || !connection.accessToken ||
            typeof connection.name !== 'string' || !connection.name || connection.name.length > 256 ||
            !identifier(item.ratingKey)) throw failure('SOURCE_CONNECTION_CHANGED');
        const get = async endpoint => {
            let response;
            try {
                response = await this.request({
                    method: 'GET', url: new URL(endpoint, origin.origin).href,
                    headers: { Accept: 'application/json', 'X-Plex-Token': connection.accessToken },
                    timeout: 10000, signal, maxRedirects: 0, maxContentLength: 1024 * 1024,
                    responseType: 'json', validateStatus: () => true,
                });
            } catch { throw failure('SOURCE_UNAVAILABLE'); }
            if ([401, 403].includes(response.status)) throw failure('SOURCE_AUTHORIZATION');
            if (response.status !== 200 || signal.aborted) throw failure('SOURCE_UNAVAILABLE');
            const bytes = Buffer.byteLength(JSON.stringify(response.data) || '');
            budget.bytes += bytes;
            if (bytes > 1024 * 1024 || budget.bytes > this.limits.bytes) throw failure('SOURCE_SCAN_LIMIT');
            const result = response.data && response.data.MediaContainer;
            if (!result || typeof result !== 'object') throw failure('SOURCE_INVALID_RESPONSE');
            return result;
        };
        const identity = await get('/');
        if (!source.machineIdentifier || identity.machineIdentifier !== source.machineIdentifier) throw failure('SOURCE_CONNECTION_CHANGED');
        const response = await get(`/library/metadata/${item.ratingKey}`);
        const meta = Array.isArray(response.Metadata) && response.Metadata.length === 1 && response.Metadata[0];
        if (!meta || String(meta.ratingKey) !== String(item.ratingKey) || meta.type !== item.type ||
            meta.duration !== item.duration) throw failure('SOURCE_METADATA_CHANGED');
        const parts = meta.Media && meta.Media[0] && meta.Media[0].Part;
        if (!Array.isArray(parts) || parts.length !== 1) throw failure('SOURCE_UNSUPPORTED_MEDIA');
        const part = parts[0];
        if (!part || typeof part.key !== 'string' || part.key.length > 4096 ||
            !/^\/library\/parts\/[a-z0-9_./%~-]+$/i.test(part.key) ||
            (part.file !== undefined && (typeof part.file !== 'string' || part.file.length > 4096))) throw failure('SOURCE_INVALID_RESPONSE');
        const program = {
            title: item.title, type: item.type, duration: item.duration, ratingKey: String(item.ratingKey),
            key: `/library/metadata/${item.ratingKey}`, serverKey: connection.name,
            _plexConnectionId: source.connectionId, plexFile: part.key,
        };
        for (const key of ['showTitle', 'season', 'episode']) if (item[key] !== undefined) program[key] = item[key];
        if (part.file !== undefined) program.file = part.file;
        if (typeof meta.summary === 'string' && meta.summary.length <= 10000) program.summary = meta.summary;
        if (typeof meta.contentRating === 'string' && meta.contentRating.length <= 100) program.rating = meta.contentRating;
        if (Number.isSafeInteger(meta.year)) program.year = meta.year;
        if (typeof meta.originallyAvailableAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(meta.originallyAvailableAt)) program.date = meta.originallyAvailableAt;
        return program;
    }

    async scan(source, connection) {
        let origin;
        try { origin = new URL(connection.uri); } catch { throw failure('SOURCE_CONNECTION_CHANGED'); }
        if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password ||
            origin.search || origin.hash || (origin.pathname !== '/' && origin.pathname !== '')) {
            throw failure('SOURCE_CONNECTION_CHANGED');
        }
        if (typeof connection.accessToken !== 'string' || !connection.accessToken) throw failure('SOURCE_AUTHORIZATION');
        if (!identifier(source.key) || !Object.hasOwn(TYPES, source.mediaType) ||
            !['show', 'playlist', 'collection', 'library'].includes(source.kind)) throw failure('SOURCE_INVALID_CONFIG');
        const signal = AbortSignal.timeout(this.limits.timeout);
        let pages = 0, bytes = 0, visitedItems = 0;
        const result = [];
        const get = async (endpoint, params = {}) => {
            if (++pages > this.limits.pages || signal.aborted) throw failure('SOURCE_SCAN_LIMIT');
            let response;
            try {
                response = await this.request({
                    method: 'GET', url: new URL(endpoint, origin.origin).href, params,
                    headers: { Accept: 'application/json', 'X-Plex-Token': connection.accessToken },
                    timeout: Math.min(10000, this.limits.timeout), signal, maxRedirects: 0,
                    maxContentLength: this.limits.bytes, responseType: 'json', validateStatus: () => true,
                });
            } catch { throw failure(signal.aborted ? 'SOURCE_SCAN_LIMIT' : 'SOURCE_UNAVAILABLE'); }
            if ([401, 403].includes(response.status)) throw failure('SOURCE_AUTHORIZATION');
            if (response.status !== 200) throw failure('SOURCE_UNAVAILABLE');
            if (signal.aborted) throw failure('SOURCE_SCAN_LIMIT');
            bytes += Buffer.byteLength(JSON.stringify(response.data) || '');
            if (bytes > this.limits.bytes) throw failure('SOURCE_SCAN_LIMIT');
            const container = response.data && response.data.MediaContainer;
            if (!container || typeof container !== 'object') throw failure('SOURCE_INVALID_RESPONSE');
            return container;
        };
        const identity = await get('/');
        const machineIdentifier = text(identity.machineIdentifier, 256);
        if (!machineIdentifier) throw failure('SOURCE_INVALID_RESPONSE');
        if (source.machineIdentifier && source.machineIdentifier !== machineIdentifier) throw failure('SOURCE_CONNECTION_CHANGED');
        const walk = async (endpoint, params = {}) => {
            let offset = 0, total;
            do {
                const page = await get(endpoint, { ...params, 'X-Plex-Container-Start': offset,
                    'X-Plex-Container-Size': this.limits.pageSize });
                if (!Number.isSafeInteger(page.totalSize) || page.totalSize < 0 ||
                    !Number.isSafeInteger(page.offset) || page.offset !== offset) throw failure('SOURCE_INCOMPLETE_SCAN');
                if (total === undefined) total = page.totalSize;
                if (page.totalSize !== total) throw failure('SOURCE_INCOMPLETE_SCAN');
                const entries = page.Metadata === undefined && total === 0 ? [] : page.Metadata;
                if (!Array.isArray(entries) || page.size !== entries.length || offset + entries.length > total ||
                    entries.length > this.limits.pageSize || (!entries.length && offset < total)) {
                    throw failure('SOURCE_INCOMPLETE_SCAN');
                }
                visitedItems += entries.length;
                if (total > this.limits.items || visitedItems > this.limits.items) throw failure('SOURCE_SCAN_LIMIT');
                for (const meta of entries) {
                    if (!meta || !identifier(meta.ratingKey)) throw failure('SOURCE_INVALID_RESPONSE');
                    if (source.kind === 'collection' && meta.type === 'show' && source.mediaType === 'episode') {
                        await walk(`/library/metadata/${meta.ratingKey}/allLeaves`);
                        continue;
                    }
                    if (meta.type !== source.mediaType &&
                        !(source.mediaType === 'video' && ['movie', 'episode'].includes(meta.type))) throw failure('SOURCE_INVALID_RESPONSE');
                    // Like Add once, leave items without a playable duration eligible for a later scan.
                    if (meta.duration === undefined || meta.duration === 0) continue;
                    if (!Number.isSafeInteger(meta.duration) || meta.duration <= 0) throw failure('SOURCE_INVALID_RESPONSE');
                    if (meta.type === 'episode' && (!Number.isSafeInteger(meta.parentIndex) || meta.parentIndex < 0 ||
                        !Number.isSafeInteger(meta.index) || meta.index < 0)) throw failure('SOURCE_INVALID_RESPONSE');
                    if (source.excludeSpecials && meta.type === 'episode' && meta.parentIndex === 0) continue;
                    if (source.kind === 'playlist' && !identifier(meta.playlistItemID)) throw failure('SOURCE_INVALID_RESPONSE');
                    const item = {
                        ratingKey: String(meta.ratingKey), key: `/library/metadata/${meta.ratingKey}`,
                        title: text(meta.title), type: meta.type, duration: meta.duration,
                    };
                    if (meta.type === 'episode') {
                        item.season = meta.parentIndex;
                        item.episode = meta.index;
                        item.showTitle = text(meta.grandparentTitle || '');
                    }
                    if (source.kind === 'playlist') item.playlistItemId = String(meta.playlistItemID);
                    result.push(item);
                }
                offset += entries.length;
            } while (offset < total);
        };
        const routes = {
            show: `/library/metadata/${source.key}/allLeaves`,
            playlist: `/playlists/${source.key}/items`,
            collection: `/library/collections/${source.key}/children`,
            library: `/library/sections/${source.key}/all`,
        };
        await walk(routes[source.kind], source.kind === 'library' ? { type: TYPES[source.mediaType] } : {});
        if (source.order === 'episode') result.sort((a, b) =>
            (a.season - b.season) || (a.episode - b.episode) || a.ratingKey.localeCompare(b.ratingKey));
        return { machineIdentifier, items: result };
    }
}

module.exports = { PlexSourceDiscovery, LIMITS, failure, identifier };
