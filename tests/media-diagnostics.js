const assert = require('node:assert/strict');
const createMediaDiagnostics = require('../src/services/media-diagnostics');

async function main() {
    const calls = [];
    const connection = { _id: 'record', _sourceAccessId: 'grant', uri: 'http://127.0.0.1:1234', accessToken: 'example-token' };
    const media = (ratingKey, more = {}) => ({ ratingKey, serverKey: 'Plex', type: 'movie', title: 'Test movie', duration: 10000, ...more });
    const programs = [
        media(1), media(1, { duration: 12000 }), media(2), media(3),
        media(4, { _sourceRef: { connectionId: 'record', accessId: 'revoked' } }),
        { type: 'redirect', channel: 8 }, { type: 'redirect', channel: 9 }, { type: 'redirect', channel: 11 },
        { isOffline: true, duration: 500 }, { generatedClipId: 'test', duration: 500 },
        media(5), media(6), media(7),
    ];
    const channels = new Map([
        [7, { programs }], [8, { programs: [{ type: 'redirect', channel: 7 }] }],
        [11, { programs: [{ type: 'movie' }] }],
    ]);
    const inspect = createMediaDiagnostics({
        channelService: { getChannel: async id => channels.get(id) },
        resolveConnection: id => id === 'record' ? connection : null,
        findByName: name => name === 'Plex' ? connection : null,
        request: async config => {
            calls.push(config);
            assert.equal(config.headers['X-Plex-Token'], connection.accessToken);
            assert.equal(config.maxRedirects, 0);
            const key = Number(new URL(config.url).pathname.split('/').at(-1));
            if (key === 2) return { status: 404 };
            if (key === 3) return { status: 302, headers: { location: 'https://example.invalid/' } };
            if (key === 5) throw Error('provider connection secret');
            const part = key === 1 ? { accessible: true, exists: true,
                Stream: [{ streamType: 3, languageCode: 'eng', forced: true }, { streamType: 3, languageCode: 'en-US' }] } :
                { Stream: [{ streamType: 3, languageCode: 'eng', forced: 'true' }] };
            return { status: 200, data: { MediaContainer: { Metadata: [{ ratingKey: key, duration: 11000, Media: [{ Part: [part] }] }] } } };
        },
    });
    const pending = inspect(7, 0);
    assert.equal((await inspect(7, 0)).status, 429);
    const first = (await pending).body;
    assert.equal(first.next, 12);
    assert.deepEqual(first.results.map(item => item.media), [
        'accessible', 'accessible', 'missing', 'provider-redirect', 'connection-unavailable',
        'redirect-cycle', 'redirect-missing', 'redirect-target-exists', 'flex', 'generated-clip',
        'provider-unavailable', 'metadata-only',
    ]);
    assert.equal(first.results[0].englishFullSubtitles, true);
    assert.equal(first.results[1].durationDifference, -1000);
    assert.equal(first.results[11].englishFullSubtitles, false);
    assert.equal(calls.length, 5);
    assert.equal(JSON.stringify(first).includes(connection.accessToken), false);
    assert.equal(JSON.stringify(first).includes('provider connection secret'), false);
    assert.equal((await inspect(7, 12)).body.results[0].position, 13);
    assert.equal((await inspect(12, 0)).status, 404);
    console.log('Media diagnostics checks passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
