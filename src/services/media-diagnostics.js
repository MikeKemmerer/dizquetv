const axios = require('axios');

const PAGE = 12;

function isEnglishFull(stream) {
    return stream?.streamType === 3 && ![true, 1, '1', 'true'].includes(stream.forced) &&
        /^(en|eng)([-_].+)?$/i.test(stream.languageCode || stream.languageTag || '');
}

function createMediaDiagnostics({ channelService, resolveConnection, findByName, request = axios.request }) {
    let active = false;
    return async function diagnostics(number, offset) {
        if (active) return { status: 429, body: { error: 'MEDIA_CHECK_BUSY' } };
        active = true;
        try {
            const channel = await channelService.getChannel(number);
            if (!channel) return { status: 404, body: { error: 'MEDIA_CHANNEL_MISSING' } };
            const programs = channel.programs || [];
            const signal = AbortSignal.timeout(20000);
            const parts = programs.slice(offset, offset + PAGE);
            const unique = new Map(), redirects = new Map();
            async function inspectPlex(program) {
                const ref = program._sourceRef;
                const selected = ref ? resolveConnection(ref.connectionId) : findByName(program.serverKey);
                if (!selected?.accessToken || (ref && selected._sourceAccessId !== ref.accessId)) return { media: 'connection-unavailable' };
                const ratingKey = String(program.ratingKey || '');
                if (!/^\d{1,20}$/.test(ratingKey)) return { media: 'unsupported' };
                let origin;
                try { origin = new URL(selected.uri); } catch { return { media: 'connection-unavailable' }; }
                if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password ||
                    origin.pathname !== '/' || origin.search || origin.hash) return { media: 'connection-unavailable' };
                const cacheKey = `${selected._id}:${ratingKey}`;
                if (!unique.has(cacheKey)) unique.set(cacheKey, (async () => {
                    let response;
                    try {
                        response = await request({
                            method: 'GET', url: new URL(`/library/metadata/${ratingKey}?checkFiles=1`, origin.origin).href,
                            headers: { Accept: 'application/json', 'X-Plex-Token': selected.accessToken },
                            signal, timeout: 5000, responseType: 'json', maxRedirects: 0,
                            maxContentLength: 1024 * 1024, proxy: false, validateStatus: () => true,
                        });
                    } catch { return { media: 'provider-unavailable' }; }
                    const latest = ref ? resolveConnection(ref.connectionId) : findByName(program.serverKey);
                    if (!latest || latest._id !== selected._id || latest._sourceAccessId !== selected._sourceAccessId ||
                        latest.uri !== selected.uri || latest.accessToken !== selected.accessToken) return { media: 'connection-unavailable' };
                    if (response.status === 404) return { media: 'missing' };
                    if (response.status === 401 || response.status === 403) return { media: 'connection-unavailable' };
                    if (response.status >= 300 && response.status < 400) return { media: 'provider-redirect' };
                    if (response.status !== 200) return { media: 'provider-unavailable' };
                    const item = response.data?.MediaContainer?.Metadata?.[0];
                    if (String(item?.ratingKey) !== ratingKey) return { media: 'provider-unavailable' };
                    const parts = (Array.isArray(item.Media) ? item.Media.slice(0, 8) : []).flatMap(media =>
                        Array.isArray(media?.Part) ? media.Part.slice(0, 8) : []).filter(Boolean);
                    const absent = value => [false, 0, '0', 'false'].includes(value);
                    const present = value => [true, 1, '1', 'true'].includes(value);
                    const missing = parts.length && parts.every(part => absent(part.exists) || absent(part.accessible));
                    const checked = parts.some(part => present(part.exists) && present(part.accessible));
                    const english = parts.some(part => Array.isArray(part.Stream) && part.Stream.some(isEnglishFull));
                    return { media: missing ? 'missing' : checked ? 'accessible' : 'metadata-only',
                        reportedDuration: Number.isSafeInteger(item.duration) ? item.duration : null,
                        englishFullSubtitles: parts.some(part => Array.isArray(part.Stream)) ? english : null };
                })());
                return unique.get(cacheKey);
            }
            async function inspectRedirect(program) {
                const visited = new Set([number]);
                let target = program.channel;
                for (let depth = 0; depth < 8; depth++) {
                    if (!Number.isSafeInteger(target) || target <= 0) return { media: 'redirect-missing' };
                    if (visited.has(target)) return { media: 'redirect-cycle' };
                    visited.add(target);
                    if (!redirects.has(target)) redirects.set(target, channelService.getChannel(target));
                    const next = await redirects.get(target);
                    if (!next) return { media: 'redirect-missing' };
                    if (next.programs?.length !== 1 || next.programs[0].type !== 'redirect') return { media: 'redirect-target-exists' };
                    target = next.programs[0].channel;
                }
                return { media: 'redirect-depth-limit' };
            }
            const results = [];
            for (let index = 0; index < parts.length; index += 3) {
                const batch = await Promise.all(parts.slice(index, index + 3).map(async (program, delta) => {
                    const result = program.type === 'redirect' ? await inspectRedirect(program) :
                        program.isOffline ? { media: 'flex' } :
                        program.generatedClipId ? { media: 'generated-clip' } : await inspectPlex(program);
                    return { position: offset + index + delta + 1,
                        title: typeof program.title === 'string' ? program.title.slice(0, 100) : '',
                        duration: program.duration, ...result,
                        ...(result.reportedDuration != null ? { durationDifference: result.reportedDuration - program.duration } : {}) };
                }));
                results.push(...batch);
            }
            return { status: 200, body: { total: programs.length, offset,
                next: offset + PAGE < programs.length ? offset + PAGE : null, results,
                subtitleAcquisition: 'disabled-unverified-provider' } };
        } finally {
            active = false;
        }
    };
}

module.exports = createMediaDiagnostics;
