const assert = require('node:assert/strict');
const {EventEmitter, once} = require('node:events');
const {PassThrough} = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const childProcess = require('node:child_process');

let captured;
const realSpawn = childProcess.spawn;
childProcess.spawn = (file, args) => {
    captured = args;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    return child;
};
const FFMPEG = require('../src/ffmpeg');
childProcess.spawn = realSpawn;

async function argumentsFor(overrides = {}, extra = {}) {
    const opts = {
        ffmpegPath: 'ffmpeg', enableFFMPEGTranscoding: true,
        normalizeAudio: true, normalizeAudioCodec: false, normalizeVideoCodec: false,
        normalizeResolution: false, targetResolution: '320x180', maxFPS: 60,
        audioVolumePercent: 100, audioChannels: 2, audioSampleRate: 48,
        audioEncoder: 'ac3', audioBitrate: 160, audioBufSize: 50,
        videoEncoder: 'mpeg2video', videoBitrate: 1000, videoBufSize: 2000,
        threads: 1, errorScreen: 'blank', errorAudio: 'silent', ...overrides,
    };
    const channel = {name: 'Synthetic audio validation', ...extra.channel};
    const renderer = new FFMPEG(opts, channel);
    renderer.setAudioOnly(extra.audioOnly === true);
    const log = console.log;
    console.log = () => {};
    try {
        if (extra.concat) {
            await renderer.spawnConcat('http://127.0.0.1/synthetic-playlist');
        } else {
            await renderer.spawnStream(extra.source || 'synthetic.wav', {
                videoWidth: 320, videoHeight: 180, videoFramerate: 24,
                videoCodec: 'mpeg2video', audioCodec: 'ac3', audioIndex: 'a',
                duration: 24000, ...extra.stats,
            }, extra.start, extra.duration, null, extra.type || 'program');
        }
        return captured;
    } finally {
        console.log = log;
    }
}

const value = (args, name) => args[args.indexOf(name) + 1];
const graph = args => args.includes('-filter_complex') ? value(args, '-filter_complex') : '';

async function unitTests() {
    const program = await argumentsFor();
    const filters = graph(program);
    assert.match(filters, /aformat=channel_layouts=2c.*loudnorm=.*acompressor=.*alimiter=.*apad=/);
    assert.equal(value(program, '-c:a'), 'ac3', 'Matching codecs must still encode normalized audio');
    assert.equal(value(program, '-ar'), '48k', 'loudnorm must not leak its internal 192 kHz output');
    assert.equal(value(program, '-ac'), '2');
    assert.equal(value(program, '-bufsize:a'), '50k', 'Use the audio buffer, not the video buffer');
    assert.equal(graph(await argumentsFor({}, {type: 'commercial'})), filters,
        'Filler must use exactly the same leveling as programs');
    for (const opts of [{normalizeAudio: false}, {enableFFMPEGTranscoding: false}]) {
        const args = await argumentsFor(opts);
        assert.doesNotMatch(graph(args), /loudnorm|acompressor|alimiter/);
        assert.equal(value(args, '-c:a'), 'copy', 'Disabled normalization must retain passthrough');
    }
    const radio = await argumentsFor({}, {audioOnly: true});
    assert.match(graph(radio), /loudnorm/);
    assert.doesNotMatch(graph(radio), /apad=/);
    assert.equal(value(radio, '-c:a'), 'ac3', 'Audio-only normalization must not be overwritten by codec matching');
    const hls = await argumentsFor({disableAudioPadding: true});
    assert.match(graph(hls), /loudnorm/);
    assert.doesNotMatch(graph(hls), /apad=/);
    const concat = await argumentsFor({}, {concat: true});
    assert.equal(value(concat, '-c'), 'copy');
    assert.doesNotMatch(graph(concat), /loudnorm|acompressor/, 'Do not normalize the concatenated stream twice');
    const container = process.env.DIZQUETV_CONTAINER;
    try {
        process.env.DIZQUETV_CONTAINER = '1';
        const start = await argumentsFor({tunerStart: true});
        assert.equal(value(start, '-readrate_initial_burst'), '3');
        assert(start.indexOf('-readrate_initial_burst') < start.indexOf('-i'));
        assert(!program.includes('-readrate_initial_burst'));
        assert(!(await argumentsFor({tunerStart: true, normalizeAudio: false})).includes('-readrate_initial_burst'));
        assert(!(await argumentsFor({tunerStart: true, ffmpegPath: 'custom-encoder'})).includes('-readrate_initial_burst'));
        const settings = {normalizeVideoCodec: true, videoEncoder: 'libx264'};
        const media = {stats: {videoCodec: 'h264'}, start: 18.5, source: 'https://example.test/library/parts/3/file'};
        assert.equal(value(await argumentsFor(settings, media), '-c:v'), 'copy');
        const initial = await argumentsFor({...settings, tunerStart: true}, media);
        assert.equal(value(initial, '-c:v'), 'libx264');
        assert.equal(value(initial, '-tune'), 'zerolatency');
        assert.equal(value(initial, '-reconnect_max_retries'), '2');
        assert(!start.includes('-reconnect'));
    } finally {
        if (container === undefined) delete process.env.DIZQUETV_CONTAINER;
        else process.env.DIZQUETV_CONTAINER = container;
    }
    const interval = { start: 1.125, duration: 0.875, stats: { exactBounds: true } };
    const bounded = await argumentsFor({ normalizeAudio: false }, interval);
    assert.equal(value(bounded, '-ss'), 1.125);
    assert.equal(value(bounded, '-t'), '0.875');
    assert.equal(value(bounded, '-c:v'), 'mpeg2video');
    assert.equal(value(bounded, '-c:a'), 'ac3');
    await assert.rejects(argumentsFor({ enableFFMPEGTranscoding: false }, interval), /require transcoding/);
    await assert.rejects(argumentsFor({}, { ...interval, start: undefined }), /input offset/);
    const trim = graph(await argumentsFor({audioVolumePercent: 50}));
    assert(trim.indexOf('loudnorm') < trim.indexOf('volume=0.5'));
    assert(trim.indexOf('volume=0.5') < trim.indexOf('alimiter'));
    assert.match(trim, /alimiter=[^;]*level=false/, 'Limiter makeup gain must not undo attenuation');
    assert.match(graph(await argumentsFor({audioVolumePercent: 0})), /volume=0\[/);
    const soundtrack = graph(await argumentsFor({}, {
        source: {errorTitle: 'offline'}, channel: {offlineSoundtrack: 'synthetic.wav'},
    }));
    assert.match(soundtrack, /aloop=.*loudnorm/);
    for (const errorTitle of ['offline', 'error']) {
        assert.doesNotMatch(graph(await argumentsFor({errorAudio: 'sine'}, {
            source: {errorTitle},
        })), /loudnorm|acompressor|alimiter/, 'Do not amplify silence, preludes or error tones');
    }
    const pictureAudio = graph(await argumentsFor({}, {
        stats: {audioOnly: true, placeholderImage: 'synthetic.png'},
    }));
    assert.match(pictureAudio, /loudnorm/);
    assert.doesNotMatch(pictureAudio, /volume=0.7/, 'Picture-backed audio must not become quieter than video');

    const settings = {normalizeAudio: true, normalizeResolution: true};
    let received;
    const module = {exports: {}};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/program-player.js'), 'utf8'), {
        module, console: {log() {}},
        require(name) {
            if (name === './local-filler-player') return class Local {};
            if (name === './offline-player' || name === './plex-player') {
                return class {constructor(context) {received = context;}};
            }
            if (name === './helperFuncs') return {getWatermark() {return null;}};
            return require(name);
        },
    });
    new module.exports({m3u8: true, ffmpegSettings: settings, lineupItem: {type: 'commercial'}, channel: {}});
    assert.equal(received.ffmpegSettings.normalizeAudio, true, 'HLS must not bypass loudness normalization');
    assert.equal(received.ffmpegSettings.disableAudioPadding, true);
    assert.equal(settings.normalizeResolution, true, 'HLS overrides must not mutate shared settings');
    const managedContext = {ffmpegSettings: {...settings}, lineupItem: {type: 'commercial', generatedClipId: 'fixture'}, channel: {}};
    assert.equal(new module.exports(managedContext).delegate.constructor.name, 'Local');
    let receivedPlexSettings, receivedStreamArgs, directPlay = true;
    const plexModule = {exports: {}};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/plex-player.js'), 'utf8'), {
        module: plexModule, console,
        require(name) {
            if (name === './plexTranscoder') return class {
                constructor(client, server, settings, channel, lineup) {
                    receivedPlexSettings = settings;
                    this.currTimeS = lineup.start / 1000;
                }
                async getStream() {return {directPlay, streamUrl: 'synthetic.wav', streamStats: {}};}
                startUpdatingPlex() {}
                stopUpdatingPlex() {}
            };
            if (name === './ffmpeg') return class extends EventEmitter {
                setAudioOnly() {}
                async spawnStream(...args) {receivedStreamArgs = args; return new PassThrough();}
                kill() {}
            };
            if (name === './constants') return {SLACK: 3000};
            if (name === './helperFuncs') return {};
            return require(name);
        },
    });
    const plexSettings = {audioBoost: '160'};
    const db = {
        'client-id': {find: () => [{clientId: 'synthetic'}]},
        'plex-servers': {find: () => [{uri: 'http://127.0.0.1'}]},
        'plex-settings': {find: () => [plexSettings]},
    };
    for (const [enabled, normalize] of [[true, true], [true, false], [false, true]]) {
        const player = new plexModule.exports({
            db,
            ffmpegSettings: {enableFFMPEGTranscoding: enabled, normalizeAudio: normalize},
            lineupItem: {type: 'commercial'}, channel: {},
        });
        const stream = await player.play(new PassThrough());
        assert(stream instanceof EventEmitter, 'Synthetic Plex playback failed');
        assert.equal(receivedPlexSettings.audioBoost, enabled && normalize ? '100' : '160');
        assert.equal(plexSettings.audioBoost, '160', 'Do not overwrite the saved Plex boost setting');
        player.cleanUp();
    }
    const timing = { type: 'program', start: 1125, streamDuration: 875, duration: 4000 };
    const makePlayer = (lineupItem, enableFFMPEGTranscoding) => new plexModule.exports({
        db, lineupItem, channel: {}, ffmpegSettings: { enableFFMPEGTranscoding },
    });
    const legacy = makePlayer(timing, true);
    await legacy.play(new PassThrough());
    assert.equal(receivedStreamArgs[3], undefined, 'Ordinary programming retains the legacy tail slack.');
    legacy.cleanUp();
    const exact = makePlayer({ ...timing, exactBounds: true }, true);
    await exact.play(new PassThrough());
    assert.equal(receivedStreamArgs[1].exactBounds, true);
    assert.deepEqual(receivedStreamArgs.slice(2, 4), [1.125, 0.875]);
    exact.cleanUp();
    await assert.rejects(makePlayer({ ...timing, exactBounds: true }, false).play(new PassThrough()), /require FFmpeg/);
    directPlay = false;
    const upstreamTranscode = makePlayer({ ...timing, exactBounds: true }, true);
    try {
        await assert.rejects(upstreamTranscode.play(new PassThrough()), /seekable Plex source/);
    } finally {
        upstreamTranscode.cleanUp();
    }
    console.log('FFmpeg audio normalization argument and routing checks passed.');
}

function ffmpeg(args) {
    const result = childProcess.spawnSync(process.env.FFMPEG_PATH || 'ffmpeg',
        ['-hide_banner', '-nostdin', '-y', ...args], {
            encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024,
        });
    assert.equal(result.status, 0, `FFmpeg audio fixture failed: ${result.error || result.stderr}`);
    return result.stderr;
}

function measure(file) {
    const text = ffmpeg(['-i', file, '-af', 'ebur128=peak=true', '-f', 'null', '-']);
    const summary = text.slice(text.lastIndexOf('Summary:'));
    return {
        integrated: Number(/I:\s+([-\d.]+)\s+LUFS/.exec(summary)[1]),
        range: Number(/LRA:\s+([-\d.]+)\s+LU/.exec(summary)[1]),
        peak: Number(/Peak:\s+([-\d.inf]+)\s+dBFS/.exec(summary)[1]),
    };
}

function probe(file) {
    const result = childProcess.spawnSync(process.env.FFPROBE_PATH || 'ffprobe',
        ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file],
        {encoding: 'utf8', timeout: 10000});
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
}

async function integrationTests() {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dizquetv-audio-'));
    const noise = 'anoisesrc=c=pink:r=48000:d=24:a=0.5:s=123';
    const fixtures = {
        quiet: `${noise},volume=-30dB`,
        normal: noise,
        filler: `${noise},volume=6dB`,
        stereo: `${noise},aformat=channel_layouts=stereo`,
        surround: 'aevalsrc=0|0|0.02*sin(2*PI*440*t)|0|0|0:s=48000:d=12:c=5.1',
        short: 'anoisesrc=c=pink:r=48000:d=1:a=0.5:s=123,volume=6dB',
        dynamic: 'anoisesrc=c=pink:r=48000:d=40:a=0.5:s=123,' +
            "volume='if(lt(mod(t,12),4),0.08,if(lt(mod(t,12),8),1.6,0.4))':eval=frame",
        silence: 'anullsrc=r=48000:cl=mono,atrim=duration=4',
    };
    const measurements = {};
    async function render(name, input, overrides = {}) {
        const file = path.join(scratch, `${name}.ts`);
        const args = await argumentsFor(overrides, {source: input, audioOnly: true});
        ffmpeg([...args.slice(0, -1).filter(arg => arg !== '-re'), file]);
        const audio = probe(file).streams.find(stream => stream.codec_type === 'audio');
        assert.equal(audio.sample_rate, '48000');
        assert.equal(audio.channels, 2);
        assert(Math.abs(Number(audio.duration) - Number(probe(input).format.duration)) < 0.15,
            'Loudness buffering must not truncate audio or extend the item');
        return measure(file);
    }
    try {
        for (const [name, source] of Object.entries(fixtures)) {
            const input = path.join(scratch, `${name}.wav`);
            ffmpeg(['-f', 'lavfi', '-i', source, '-c:a', 'pcm_f32le', input]);
            measurements[name] = await render(name, input);
            if (name !== 'silence') {
                assert(Math.abs(measurements[name].integrated + 16) <= 2,
                    `${name} missed balanced loudness: ${JSON.stringify(measurements[name])}`);
                assert(measurements[name].peak <= -1, `${name} exceeded encoded peak headroom`);
            }
            if (name === 'dynamic') {
                const before = measure(input);
                assert(measurements[name].range < before.range - 1, 'Dynamic passages were not controlled');
                assert(measurements[name].range > 5, 'Balanced processing must retain natural dynamics');
            }
        }
        const levels = ['quiet', 'normal', 'filler', 'stereo'].map(name => measurements[name].integrated);
        assert(Math.max(...levels) - Math.min(...levels) <= 0.7, 'Program/filler loudness still differs');
        assert(measurements.silence.peak < -90, 'Normalization amplified silence');
        const input = path.join(scratch, 'normal.wav');
        const attenuated = await render('attenuated', input, {audioVolumePercent: 50});
        assert(Math.abs(attenuated.integrated - measurements.normal.integrated + 6.02) < 0.4,
            'Volume trim was canceled by normalization or limiter makeup gain');
        const muted = await render('muted', input, {audioVolumePercent: 0});
        assert(muted.peak < -90, 'Volume zero must remain muted');
        const boosted = await render('boosted', input, {audioVolumePercent: 400});
        assert(boosted.peak <= -1, 'Explicit volume boost caused clipping after encoding');
        const videoInput = path.join(scratch, 'video-input.ts');
        const videoOutput = path.join(scratch, 'video-output.ts');
        ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24',
            '-f', 'lavfi', '-i', 'sine=frequency=997:sample_rate=48000',
            '-t', '4', '-threads', '1', '-c:v', 'mpeg2video', '-c:a', 'ac3', videoInput]);
        const videoArgs = await argumentsFor({}, {source: videoInput, stats: {duration: 4000}});
        ffmpeg([...videoArgs.slice(0, -1).filter(arg => arg !== '-re'), videoOutput]);
        const streams = probe(videoOutput).streams;
        const video = streams.find(stream => stream.codec_type === 'video');
        const audio = streams.find(stream => stream.codec_type === 'audio');
        assert(Math.abs(Number(audio.start_time) - Number(video.start_time)) < 0.1,
            'Normalization introduced an audio/video start offset');
        assert(Math.abs(Number(audio.duration) - Number(video.duration)) < 0.15,
            'Normalization changed the audio/video end alignment');
        console.log('FFmpeg measured AC-3 audio checks passed:', JSON.stringify(measurements));
    } finally {
        fs.rmSync(scratch, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
    }
}

async function main() {
    await unitTests();
    await generatedFillerTests();
    if (process.env.FFMPEG_AUDIO_INTEGRATION === '1') {
        await integrationTests();
        await generatedFillerTests(true);
    }
}

async function generatedFillerTests(realPlayback = false) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dizquetv-local-filler-'));
    const oldDatabase = process.env.DATABASE;
    process.env.DATABASE = root;
    const id = '45eaa858-62f5-4bdd-85bb-16c527c2546c';
    const folder = path.join(root, 'generated-filler');
    const clip = { title: 'Synthetic station ID', generatedClipId: id, duration: 4000 };
    const helper = require('../src/helperFuncs');
    const cache = require('../src/channel-cache');
    const channel = {number: 994, name: 'Synthetic filler', fillerRepeatCooldown: 30_000};
    const keys = new Map();
    const playTime = {update: (_, key, at) => keys.set(key, at), getProgramLastPlayTime: (_, key) => keys.get(key) || 0};
    const picker = [{id: 'generated', content: [clip], cooldown: 0, weight: 1}];
    const flex = {program: {isOffline: true, duration: 2500}, timeElapsed: 0};
    const opts = {
        ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg', enableFFMPEGTranscoding: true,
        noRealTime: true, normalizeAudio: true, normalizeAudioCodec: true,
        normalizeVideoCodec: true, normalizeResolution: false, targetResolution: '1280x720',
        maxFPS: 60, audioVolumePercent: 100, audioChannels: 2, audioSampleRate: 48,
        audioEncoder: 'ac3', audioBitrate: 160, audioBufSize: 50,
        videoEncoder: 'mpeg2video', videoBitrate: 2000, videoBufSize: 4000, threads: 2,
    };
    try {
        const [item] = helper.createLineup(playTime, flex, channel, picker, false);
        assert.equal(item.generatedClipId, id);
        const now = Date.now();
        cache.recordPlayback(playTime, channel.number, now, item);
        assert(cache.getProgramLastPlayTime(playTime, channel.number, clip) > 0);
        assert.equal(cache.getProgramLastPlayTime(playTime, channel.number, {...clip, generatedClipId: `${id}other`}), 0);
        assert.equal(cache.getCurrentLineupItem(channel.number, now, {exactBoundaries: true}).generatedClipId, id);
        const context = {lineupItem: {...item, start: 1125, streamDuration: 875, exactBounds: true, noRealTime: true},
            ffmpegSettings: opts, channel};
        if (!realPlayback) {
            const LocalFillerPlayer = require('../src/local-filler-player');
            await assert.rejects(new LocalFillerPlayer(context).play(new PassThrough()), /^Error: Generated filler clip is unavailable\.$/);
            await assert.rejects(new LocalFillerPlayer({...context, lineupItem: {...context.lineupItem, generatedClipId: 'not-an-id'}})
                .play(new PassThrough()), /Invalid generated filler clip ID/);
            return;
        }
        for (const relative of ['ffmpeg', 'local-filler-player', 'program-player']) {
            delete require.cache[require.resolve(`../src/${relative}`)];
        }
        const ProgramPlayer = require('../src/program-player');
        fs.mkdirSync(folder);
        const picture = 'color=red:s=1280x720:r=30:d=1[r];color=blue:s=1280x720:r=30:d=3[b];[r][b]concat=n=2:v=1:a=0';
        ffmpeg(['-f', 'lavfi', '-i', picture, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
            '-t', '4', '-threads', '2', '-c:v', 'libx264', '-g', '120', '-sc_threshold', '0',
            '-c:a', 'aac', path.join(folder, `${id}.mp4`)]);
        const player = new ProgramPlayer(context);
        const out = new PassThrough();
        const chunks = [];
        out.on('data', chunk => chunks.push(chunk));
        try {
            const stream = await player.play(out);
            assert.deepEqual(await once(stream, 'end', {signal: AbortSignal.timeout(15_000)}), [{successful: true}]);
        } finally {
            player.cleanUp();
        }
        const transport = path.join(root, 'stream.ts');
        fs.writeFileSync(transport, Buffer.concat(chunks));
        const info = probe(transport);
        assert.deepEqual(info.streams.map(s => s.codec_name), ['mpeg2video', 'ac3']);
        assert(Math.abs(Number(info.format.duration) - 0.875) < 0.08);
        const pixelFile = path.join(root, 'first-frame.rgb');
        ffmpeg(['-v', 'error', '-i', transport, '-vf', 'scale=1:1,format=rgb24', '-frames:v', '1',
            '-threads', '1', '-f', 'rawvideo', pixelFile]);
        const pixel = fs.readFileSync(pixelFile);
        assert(pixel.length === 3 && pixel[2] > 200 && pixel[0] < 30, 'Seek must begin in the blue segment beyond the first keyframe.');
        ffmpeg(['-v', 'error', '-i', transport, '-map', '0:v', '-map', '0:a', '-f', 'null', '-']);
        const file = path.join(folder, `${id}.mp4`);
        fs.writeFileSync(file, 'invalid media fixture');
        const broken = new ProgramPlayer(context);
        const discarded = new PassThrough();
        discarded.resume();
        try {
            const stream = await broken.play(discarded);
            assert.deepEqual(await once(stream, 'end', {signal: AbortSignal.timeout(15_000)}), [{successful: false}]);
        } finally {
            broken.cleanUp();
        }
        if (process.platform !== 'win32') {
            fs.unlinkSync(file);
            fs.symlinkSync(transport, file);
            const LocalFillerPlayer = require('../src/local-filler-player');
            await assert.rejects(new LocalFillerPlayer(context).play(new PassThrough()), /Generated filler clip is unavailable/);
        }
        console.log('Managed filler lineup, cached identity, shared transcoder and seek decode passed.');
    } finally {
        cache.clearPlayback(channel.number);
        if (oldDatabase === undefined) delete process.env.DATABASE;
        else process.env.DATABASE = oldDatabase;
        fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
    }
}

main().catch(error => {console.error(error); process.exitCode = 1;});
