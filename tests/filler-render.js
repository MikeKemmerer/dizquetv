const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { recipeFrom, mixAudio, renderFiller } = require('../src/services/filler-render');

async function main() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-filler-test-'));
    try {
        const one = randomUUID(), two = randomUUID();
        const inputs = new Map();
        for (const [id, value] of [[one, 6000], [two, 14000]]) {
            const raw = Buffer.alloc(48000 * 4);
            for (let i = 0; i < raw.length; i += 2) raw.writeInt16LE(value, i);
            const file = path.join(root, `${id}.pcm`);
            await fs.writeFile(file, raw);
            inputs.set(id, { file, kind: 'audio', duration: 1000 });
        }
        const original = {
            name: 'Filler', texts: ["100%: we're back", 'Second title'],
            look: 'gradient', position: 'center', motion: 'fade', duration: 2000, policy: null,
            tracks: [{ id: one, start: 200, end: 1000 }, { id: two, start: 0, end: 1000 }],
        };
        const resolve = id => inputs.get(id);
        assert.throws(() => recipeFrom(original, resolve), { code: 'FILLER_CHOOSE_SHORTFALL' });
        assert.throws(() => recipeFrom({ ...original, tracks: [{ id: 'foreign', start: 0, end: 600 }] }, resolve),
            { code: 'FILLER_INPUT_UNAVAILABLE' });
        assert.throws(() => recipeFrom({ ...original, tracks: [{ id: one, start: 580, end: 820 }] }, resolve),
            { code: 'FILLER_INVALID_TRIM' });
        const recipe = recipeFrom({ ...original, policy: 'silence' }, resolve);
        assert.equal(recipe.coverage, 1550);
        assert.deepEqual(recipe.segments.map(s => [s.at, s.fadeIn, s.fadeOut]), [[0, 0, 250], [550, 250, 0]]);
        const pcm = await mixAudio(recipe);
        const sample = ms => pcm.readInt16LE(ms * 48 * 4);
        assert.equal(sample(0), 0);
        assert.equal(sample(125), 3000);
        assert.equal(sample(675), 10000);
        assert.equal(sample(1100), 14000);
        assert.ok(Math.abs(sample(1425) - 7000) < 3);
        assert.equal(sample(1550), 0);
        const looping = recipeFrom({ ...original, policy: 'loop' }, resolve);
        assert.deepEqual(looping.segments.map(s => s.at), [0, 550, 1300, 1850]);
        const loopPcm = await mixAudio(looping);
        assert.ok(loopPcm.readInt16LE(1750 * 48 * 4) > 0);
        assert.equal(loopPcm.readInt16LE(loopPcm.length - 4), 0);

        if (process.env.FILLER_RENDER_INTEGRATION === '1') {
            const font = path.resolve(__dirname, '../resources/font.ttf');
            const args = { work: root, font };
            const file = await renderFiller(process.env.FFMPEG_PATH || '/usr/bin/ffmpeg', recipe, args);
            const probe = spawnSync(process.env.FFPROBE_PATH || 'ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', file]);
            assert.equal(probe.status, 0, probe.stderr?.toString());
            const [video, audio] = JSON.parse(probe.stdout).streams;
            assert.equal(video.codec_name, 'h264');
            assert.deepEqual([video.width, video.height, video.avg_frame_rate], [1280, 720, '30/1']);
            assert.equal(Number(video.duration), 2);
            assert.deepEqual([audio.codec_name, audio.channels], ['aac', 2]);
            const decode = timestamp => {
                const result = spawnSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-v', 'error', '-ss', timestamp, '-i', file,
                    '-frames:v', '1', '-vf', 'scale=320:180', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
                assert.equal(result.status, 0, result.stderr?.toString());
                assert.equal(result.stdout.length, 320 * 180 * 3);
                return result.stdout;
            };
            const first = decode('0.5'), later = decode('1.5');
            assert.notDeepEqual(first, later);
            assert.ok(first.some(value => value >= 200) && later.some(value => value >= 200));
            const cancel = new AbortController();
            cancel.abort();
            await assert.rejects(mixAudio(recipe, cancel.signal), { code: 'FILLER_CANCELED' });
        }
        console.log('Filler render tests passed.');
    } finally {
        await fs.rm(root, { force: true, recursive: true });
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
