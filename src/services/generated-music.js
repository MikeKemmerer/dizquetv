const { plexMusic } = require('./filler-generator-api');
const { plexHomeMusic } = require('./plex-home-music');
const { generatedMusicCache } = require('./generated-music-cache');

const numeric = value => typeof value === 'string' && /^\d{1,20}$/.test(value);
const partPath = value => typeof value === 'string' && /^\/library\/parts\/[a-z0-9_./~-]{1,1024}$/i.test(value) &&
    !value.split('/').some(piece => piece === '..' || piece === '.');
const artPath = value => typeof value === 'string' && /^\/library\/metadata\/\d{1,20}\/thumb(?:\/\d{1,20})?$/.test(value);
const label = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 100) : '';

function generatedMusic(db, { cloud, enabled, now, cacheDir,
    serverClient = (id, token, deadline) => plexMusic(db, id, deadline, token) } = {}) {
    const cache = cacheDir && generatedMusicCache(cacheDir);
    function connection(id, access) {
        if (typeof id !== 'string' || !/^[a-z0-9-]{1,80}$/i.test(id)) throw new RangeError('Choose a Plex server connection.');
        const grant = db.getSourceConnection(id);
        if (!grant?._sourceAccessId || access && grant._sourceAccessId !== access) {
            throw new RangeError('That Plex server connection is no longer authorized.');
        }
        return grant;
    }
    const home = plexHomeMusic({ connection, serverClient, cloud, enabled, now });
    async function scoped(id, profile, access, expectedMachine, deadline) {
        if (!numeric(profile)) throw home.unavailable();
        const initial = connection(id, access);
        const { profiles, machine } = await home.discover(id);
        const latest = connection(id, initial._sourceAccessId);
        if (!home.enabled(latest) || latest.uri !== initial.uri || latest.accessToken !== initial.accessToken) throw home.unavailable();
        const user = profiles.get(profile);
        if (!user?.token || expectedMachine && expectedMachine !== machine) throw home.unavailable();
        return { plex: serverClient(id, user.token, deadline), machine, token: user.token };
    }

    async function authorized(bound, deadline) {
        const grant = connection(bound.id, bound.access);
        const access = bound.profile === undefined ? { plex: serverClient(bound.id, undefined, deadline) } :
            await scoped(bound.id, bound.profile, grant._sourceAccessId, bound.machine, deadline);
        return { ...access, grant: grant._sourceAccessId };
    }

    async function soundtrack(bound, track, signal, warm) {
        // FFmpeg can backpressure a cold download for the entire playing track.
        const { plex, grant, machine, token } = await authorized(bound, track.duration + 20000);
        const load = () => plex.get(track.path, {
            responseType: 'stream', decompress: false, signal,
            maxContentLength: Math.min(track.bytes + 65536, 64 * 1024 * 1024),
        });
        if (!cache) return load();
        return cache[warm ? 'prefetch' : 'open']([bound.id, grant, bound.profile, machine, token, track.path, track.bytes,
            track.duration, track.updatedAt], track.bytes, load, signal);
    }

    return {
        connections: () => db.getMusicConnections().map(item => ({ id: item.id, name: label(item.name),
            ...(home.enabled(item) ? { homeProfiles: true } : {}) })),
        async profiles(id) {
            const { profiles } = await home.discover(id);
            return [...profiles.values()].map(({ id, name, admin, token }) => ({
                id: admin ? 'connected' : id, name: label(name), unavailable: !admin && !token,
            }));
        },
        async playlists(id, profile) {
            connection(id);
            const plex = profile === undefined || profile === 'connected' ? serverClient(id) : (await scoped(id, profile)).plex;
            const response = await plex.get('/playlists?playlistType=audio&X-Plex-Container-Size=100');
            return (response?.MediaContainer?.Metadata || []).slice(0, 100)
                .filter(item => item?.playlistType === 'audio' && numeric(String(item.ratingKey)))
                .map(item => ({ id: String(item.ratingKey), name: label(item.title) }));
        },
        async bind(id, playlist, profile) {
            if (typeof id !== 'string' || !/^[a-z0-9-]{1,80}$/i.test(id) || !numeric(playlist)) {
                throw new RangeError('Choose an audio playlist from a connected Plex server.');
            }
            const access = connection(id)._sourceAccessId;
            const bound = { id, playlist, access };
            if (profile !== undefined && profile !== 'connected') {
                bound.profile = profile;
                bound.machine = (await scoped(id, profile, access)).machine;
            }
            const tracks = await this.tracks(bound);
            if (!tracks.length) throw new RangeError('That Plex playlist has no supported audio tracks.');
            return bound;
        },
        check(bound) {
            connection(bound.id, bound.access);
            if (bound.profile !== undefined) return scoped(bound.id, bound.profile, bound.access, bound.machine);
        },
        async tracks(bound, signal) {
            const { plex } = await authorized(bound);
            const response = await plex.get(`/playlists/${bound.playlist}/items?X-Plex-Container-Size=200`, signal ? { signal } : {});
            await this.check(bound);
            const list = response?.MediaContainer?.Metadata;
            if (!Array.isArray(list)) return [];
            return list.slice(0, 200).flatMap(item => {
                const part = item?.Media?.[0]?.Part?.[0];
                if (item?.type !== 'track' || !partPath(part?.key) || !Number.isSafeInteger(item.duration) ||
                    item.duration < 1000 || item.duration > 3600000 || !Number.isSafeInteger(part.size) ||
                    part.size <= 0 || part.size > 64 * 1024 * 1024) return [];
                const art = [item.parentThumb, item.thumb, item.grandparentThumb].find(artPath);
                return [{ path: part.key, bytes: part.size, duration: item.duration,
                    updatedAt: Number.isSafeInteger(item.updatedAt) ? item.updatedAt : null, title: label(item.title),
                    artist: label(item.originalTitle) || label(item.grandparentTitle), album: label(item.parentTitle),
                    year: [item.parentYear, item.year].find(year => Number.isInteger(year) && year >= 1000 && year <= 9999),
                    art }];
            });
        },
        open: (bound, track, signal) => soundtrack(bound, track, signal, false),
        prefetch: (bound, track, signal) => cache && soundtrack(bound, track, signal, true),
        async artwork(bound, track, signal) {
            if (!artPath(track.art)) return null;
            const { plex } = await authorized(bound);
            return plex.get(track.art, { responseType: 'arraybuffer', maxContentLength: 2 * 1024 * 1024, signal });
        },
    };
}

module.exports = { generatedMusic };
