const { plexMusic } = require('./filler-generator-api');

const numeric = value => typeof value === 'string' && /^\d{1,20}$/.test(value);
const partPath = value => typeof value === 'string' && /^\/library\/parts\/[a-z0-9_./~-]{1,1024}$/i.test(value) &&
    !value.split('/').some(piece => piece === '..' || piece === '.');
const artPath = value => typeof value === 'string' && /^\/library\/metadata\/\d{1,20}\/thumb(?:\/\d{1,20})?$/.test(value);
const label = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 100) : '';

function generatedMusic(db) {
    function connection(id, access) {
        const grant = db.getSourceConnection(id);
        if (!grant?._sourceAccessId || access && grant._sourceAccessId !== access) {
            throw new RangeError('That linked Plex profile is no longer authorized.');
        }
        return grant;
    }

    return {
        connections: () => db.getMusicConnections().map(item => ({ id: item.id, name: label(item.name) })),
        async playlists(id) {
            connection(id);
            const plex = plexMusic(db, id);
            const response = await plex.get('/playlists?playlistType=audio&X-Plex-Container-Size=100');
            return (response?.MediaContainer?.Metadata || []).slice(0, 100)
                .filter(item => item?.playlistType === 'audio' && numeric(String(item.ratingKey)))
                .map(item => ({ id: String(item.ratingKey), name: label(item.title) }));
        },
        async bind(id, playlist) {
            if (typeof id !== 'string' || !/^[a-z0-9-]{1,80}$/i.test(id) || !numeric(playlist)) {
                throw new RangeError('Choose an audio playlist from a linked Plex profile.');
            }
            const access = connection(id)._sourceAccessId;
            const bound = { id, playlist, access };
            const tracks = await this.tracks(bound);
            if (!tracks.length) throw new RangeError('That Plex playlist has no supported audio tracks.');
            return bound;
        },
        check(bound) {
            connection(bound.id, bound.access);
        },
        async tracks(bound, signal) {
            this.check(bound);
            const plex = plexMusic(db, bound.id);
            const response = await plex.get(`/playlists/${bound.playlist}/items?X-Plex-Container-Size=200`, signal ? { signal } : {});
            this.check(bound);
            const list = response?.MediaContainer?.Metadata;
            if (!Array.isArray(list)) return [];
            return list.slice(0, 200).flatMap(item => {
                const part = item?.Media?.[0]?.Part?.[0];
                if (item?.type !== 'track' || !partPath(part?.key) || !Number.isSafeInteger(item.duration) ||
                    item.duration < 1000 || item.duration > 3600000 || !Number.isSafeInteger(part.size) ||
                    part.size <= 0 || part.size > 64 * 1024 * 1024) return [];
                const art = [item.parentThumb, item.thumb, item.grandparentThumb].find(artPath);
                return [{ path: part.key, bytes: part.size, duration: item.duration, title: label(item.title),
                    artist: label(item.grandparentTitle), art }];
            });
        },
        async open(bound, track, signal) {
            this.check(bound);
            return plexMusic(db, bound.id).get(track.path, { responseType: 'stream', decompress: false, signal });
        },
        async artwork(bound, track, signal) {
            if (!artPath(track.art)) return null;
            this.check(bound);
            return plexMusic(db, bound.id).get(track.art, { responseType: 'arraybuffer', maxContentLength: 2 * 1024 * 1024, signal });
        },
    };
}

module.exports = { generatedMusic };
