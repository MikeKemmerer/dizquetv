// Standalone, opt-in integration test: node tests/docker-playback.js
// Builds locally; never publishes ports/images or reads an existing database.
const assert = require('assert');
const {spawnSync} = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dockerImageArchive = require('./docker-image-archive');

const root = path.resolve(__dirname, '..');
const owner = `dizquetv-validation-${crypto.randomUUID()}`;
const image = `${owner}:local`;
const buildImage = `${owner}-build:local`;
const label = `dizquetv.validation.owner=${owner}`;
const markers = [
    '.env',
    'private-backup-config/owner-settings.json',
    'ordinary-stray-file.txt',
];
const markerContents = [
    'SYNTHETIC_DOCKER_ENV_SENTINEL',
    'SYNTHETIC_DOCKER_BACKUP_SENTINEL',
    'SYNTHETIC_DOCKER_STRAY_SENTINEL',
];
let containerCreated = false;
let buildAttempted = false;
let buildImageCreated = false;
let context;
let failed = false;

function docker(args, timeout = 30000, check = true, input) {
    const result = spawnSync('docker', args, {
        cwd: root, encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024, input,
        killSignal: 'SIGKILL',
    });
    if (check && (result.error || result.status !== 0)) {
        throw new Error(`docker ${args.join(' ')}\n${result.error || ''}\n${result.stdout || ''}${result.stderr || ''}`);
    }
    return result;
}

function buildContext() {
    context = fs.mkdtempSync(path.join(os.tmpdir(), `${owner}-context-`));
    const files = spawnSync('git', ['ls-files', '-z'], {cwd: root, timeout: 10000});
    assert.strictEqual(files.status, 0, 'Unable to list tracked build inputs');
    const archive = spawnSync('tar', ['-cf', '-', '--null', '-T', '-'], {
        cwd: root, input: files.stdout, timeout: 30000, maxBuffer: 128 * 1024 * 1024,
    });
    assert.strictEqual(archive.status, 0, `Unable to archive tracked inputs: ${archive.stderr}`);
    const extracted = spawnSync('tar', ['-xf', '-', '-C', context], {
        input: archive.stdout, timeout: 30000, maxBuffer: 8 * 1024 * 1024,
    });
    assert.strictEqual(extracted.status, 0, `Unable to stage build context: ${extracted.stderr}`);
    fs.writeFileSync(path.join(context, '.env'), 'SYNTHETIC_DOCKER_ENV_SENTINEL');
    fs.mkdirSync(path.join(context, 'private-backup-config'), {recursive: true});
    fs.writeFileSync(path.join(context, markers[1]), 'SYNTHETIC_DOCKER_BACKUP_SENTINEL');
    fs.writeFileSync(path.join(context, markers[2]), 'SYNTHETIC_DOCKER_STRAY_SENTINEL');
    return context;
}

function exec(args, timeout = 30000) {
    return docker(['exec', owner, ...args], timeout).stdout.trim();
}

function node(code, ...args) {
    return exec(['/usr/local/bin/node', '-e', code, ...args]);
}

function api(route, method = 'GET', body) {
    return JSON.parse(node(`
        (async () => {
            const response = await fetch('http://127.0.0.1:8000' + process.argv[1], {
                method: process.argv[2], signal: AbortSignal.timeout(5000),
                headers: {'Content-Type': 'application/json'},
                body: process.argv[3] || undefined,
            });
            const text = await response.text();
            if (!response.ok) throw Error(response.status + ': ' + text);
            console.log(text);
        })().catch(error => { console.error(error); process.exitCode = 1; });
    `, route, method, body === undefined ? '' : JSON.stringify(body)));
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function ready() {
    let lastError;
    for (let attempt = 0; attempt < 30; attempt++) {
        try {
            assert.ok(api('/api/version'));
            return;
        } catch (error) {
            lastError = error;
            await sleep(500);
        }
    }
    throw new Error(`App did not become ready: ${lastError.message}`);
}

function ffmpeg(...args) {
    return exec(['ffmpeg', '-hide_banner', '-nostdin', '-v', 'error', '-y', ...args], 45000);
}

function probe(file) {
    const result = JSON.parse(exec(['ffprobe', '-v', 'error', '-show_streams',
        '-show_format', '-of', 'json', file]));
    assert.ok(result.streams.some(stream => stream.codec_type === 'video' && stream.width === 320 && stream.height === 180));
    assert.ok(result.streams.some(stream => stream.codec_type === 'audio'));
    assert.ok(Number(result.format.duration) >= 2, 'Expected at least two seconds of media');
    ffmpeg('-xerror', '-i', file, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-');
    return result;
}

async function noTranscoders() {
    for (let attempt = 0; attempt < 30; attempt++) {
        const processes = JSON.parse(node(`
            const fs = require('fs');
            console.log(JSON.stringify(fs.readdirSync('/proc').filter(p => /^\\d+$/.test(p))
                .flatMap(p => {
                    try {
                        const name = fs.readFileSync('/proc/' + p + '/comm', 'utf8').trim();
                        const status = fs.readFileSync('/proc/' + p + '/status', 'utf8');
                        return name === 'ffmpeg' && !/^State:\\s+Z/m.test(status) ? [p] : [];
                    } catch { return []; }
                })));
        `));
        if (processes.length === 0) return;
        await sleep(500);
    }
    throw new Error('App FFmpeg processes survived client disconnect for over 15 seconds');
}

async function main() {
    dockerImageArchive.runTests();
    const available = docker(['info', '--format', '{{.ServerVersion}}'], 15000, false);
    if (available.error || available.status !== 0) {
        console.log(`BLOCKED: Docker unavailable: ${available.error || available.stderr.trim()}`);
        process.exitCode = 2;
        return;
    }
    console.log(`Docker ${available.stdout.trim()}; owned resources: ${owner}`);
    console.log('GPU: UNSUPPORTED/NOT TESTED (CPU-only; no GPU devices requested).');
    try {
        buildAttempted = true;
        const buildContextPath = buildContext();
        for (const marker of markers) {
            assert.ok(fs.existsSync(path.join(buildContextPath, marker)), `Missing synthetic context fixture ${marker}`);
        }
        docker(['build', '--label', label, '-t', image, '-f', 'Dockerfile', buildContextPath], 600000);
        console.log('PASS: repository Dockerfile built locally (no push).');
        docker(['build', '--target', 'build', '--label', label, '-t', buildImage,
            '-f', 'Dockerfile', buildContextPath], 600000);
        buildImageCreated = true;
        const forbiddenInputs = markers.concat([
            'tests', 'docs', 'README.md', 'make_dist.sh', 'packaging-files.txt',
        ]);
        const buildCheck = `const fs=require('fs'); for (const p of ${JSON.stringify(forbiddenInputs)}) {
            if (fs.existsSync('/home/node/app/' + p)) throw Error('private build input copied: ' + p);
        }`;
        docker(['run', '--rm', '--label', label, '--network', 'none', buildImage,
            '/usr/local/bin/node', '-e', buildCheck], 30000);
        console.log('PASS: synthetic .env, backup/config directory and stray file are absent from build stage.');

        const imageArchive = path.join(context, 'image.tar');
        docker(['image', 'save', '-o', imageArchive, image], 120000);
        const inspectedLayerCount = dockerImageArchive.inspectImageArchive(imageArchive, layer => {
            if (layer.kind === 'attestation') {
                const payload = dockerImageArchive.archiveFile(imageArchive, layer.path);
                assert.ok(payload, `Missing attestation payload ${layer.path}`);
                assert.doesNotThrow(() => JSON.parse(payload.toString('utf8')),
                    `Invalid JSON attestation payload ${layer.path}`);
                dockerImageArchive.assertPayloadExcludes(payload, markers.concat(markerContents), layer.path);
                return;
            }
            const names = dockerImageArchive.listFilesystemLayerFiles(imageArchive, layer);
            for (const marker of markers) {
                assert.ok(!names.some(name => name === marker || name.endsWith(`/${marker}`)),
                    `Distributable layer ${layer.path} contains ${marker}`);
            }
        });
        assert.ok(inspectedLayerCount > 0, 'Expected distributable Docker image layers');
        console.log('PASS: synthetic private inputs are absent from every distributable image layer.');
        docker(['create', '--name', owner, '--label', label, '--network', 'none',
            '--cpus', '2', '--memory', '1g', '--pids-limit', '128',
            image, '--database', '/validation', '--port', '8000', '--unlock']);
        containerCreated = true;
        // All generated files live in this container's disposable writable layer.
        docker(['start', owner]);
        const running = docker(['inspect', '-f', '{{.State.Running}}', owner]).stdout.trim();
        if (running !== 'true') {
            throw new Error('App exited immediately after Docker startup');
        }
        await ready();
        node(`const fs=require('fs'); for (const p of ${JSON.stringify(forbiddenInputs)}) {
            if (fs.existsSync('/home/node/app/' + p)) throw Error('private runtime input copied: ' + p);
        }`);
        console.log('PASS: app readiness via /api/version, with no network or published ports.');

        node(`require('fs').mkdirSync('/validation/media', {recursive:true})`);
        ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24',
            '-f', 'lavfi', '-i', 'sine=frequency=997:sample_rate=48000',
            '-t', '4', '-threads', '1', '-c:v', 'mpeg2video', '-c:a', 'mp2',
            '-f', 'mpegts', '/validation/media/generated.ts');
        probe('/validation/media/generated.ts');
        ffmpeg('-f', 'lavfi', '-i', 'color=c=green:size=320x180',
            '-frames:v', '1', '-threads', '1', '/validation/media/screen.png');
        ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=997:sample_rate=48000',
            '-t', '4', '/validation/media/tone.wav');
        console.log('PASS: generated synthetic video/audio, ffprobe and full CPU decode.');
        docker(['exec', '-e', 'FFMPEG_AUDIO_INTEGRATION=1', owner, '/usr/local/bin/node', '-e', `
            const Module = require('module');
            const test = new Module('/home/node/app/tests/ffmpeg-audio.js', module);
            test.filename = '/home/node/app/tests/ffmpeg-audio.js';
            test.paths = Module._nodeModulePaths('/home/node/app/tests');
            test._compile(${JSON.stringify(fs.readFileSync(path.join(root, 'tests', 'ffmpeg-audio.js'), 'utf8'))},
                test.filename);
        `], 180000);
        console.log('PASS: actual app audio graphs level quiet/loud/filler/mono/stereo/surround sources, control dynamics, preserve silence/volume trim and avoid clipping.');

        const tlsKey = path.join(context, 'synthetic-tls.key');
        const tlsCert = path.join(context, 'synthetic-tls.crt');
        const certificate = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048',
            '-nodes', '-days', '1', '-keyout', tlsKey, '-out', tlsCert,
            '-subj', '/CN=Isolated synthetic validation',
            '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], {
            encoding: 'utf8', timeout: 15000,
        });
        assert.strictEqual(certificate.status, 0,
            `Unable to generate ephemeral HTTPS fixture: ${certificate.error || certificate.stderr}`);
        docker(['cp', tlsKey, `${owner}:/validation/media/https.key`]);
        docker(['cp', tlsCert, `${owner}:/validation/media/https.crt`]);
        docker(['exec', '-d', owner, '/usr/local/bin/node', '-e', `
            const fs = require('fs');
            require('https').createServer({
                key: fs.readFileSync('/validation/media/https.key'),
                cert: fs.readFileSync('/validation/media/https.crt'),
            }, (req, res) => {
                res.setHeader('Content-Type', 'video/mp2t');
                fs.createReadStream('/validation/media/generated.ts').pipe(res);
            }).listen(8443, '127.0.0.1');
        `]);
        node(`
            (async () => {
                const net = require('net');
                for (let attempt = 0; attempt < 50; attempt++) {
                    if (await new Promise(resolve => {
                        const socket = net.connect(8443, '127.0.0.1');
                        socket.on('connect', () => { socket.destroy(); resolve(true); });
                        socket.on('error', () => resolve(false));
                    })) return;
                    await new Promise(resolve => setTimeout(resolve, 100));
                }
                throw Error('Isolated HTTPS fixture did not start');
            })().catch(error => { console.error(error); process.exitCode = 1; });
        `);
        const httpsArgs = ['ffmpeg', '-hide_banner', '-nostdin', '-v', 'error',
            '-tls_verify', '1', '-i', 'https://127.0.0.1:8443/media.ts',
            '-t', '3', '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-'];
        const untrusted = docker(['exec', owner, ...httpsArgs], 15000, false);
        assert.notStrictEqual(untrusted.status, 0, 'Untrusted HTTPS media must be rejected');
        assert.match(untrusted.stderr, /certificate verify failed|self.signed certificate|unable to get local issuer/i);
        node(`
            const fs = require('fs');
            const file = process.env.SSL_CERT_FILE;
            const original = fs.readFileSync(file, 'utf8');
            if (!original.includes('-----BEGIN CERTIFICATE-----')) throw Error('Public CA bundle is missing');
            fs.writeFileSync('/validation/media/original-ca.crt', original);
            fs.appendFileSync(file, '\\n' + fs.readFileSync('/validation/media/https.crt', 'utf8'));
        `);
        exec(httpsArgs);
        node(`
            require('fs').copyFileSync('/validation/media/original-ca.crt', process.env.SSL_CERT_FILE);
        `);
        console.log('PASS: packaged public CA trust supports verified HTTPS media; untrusted certificates are rejected.');

        const settings = api('/api/ffmpeg-settings');
        api('/api/ffmpeg-settings', 'PUT', {
            ...settings, threads: 1, targetResolution: '320x180',
            videoEncoder: 'mpeg2video', audioEncoder: 'mp2', maxFPS: 24,
            logFfmpeg: true, disablePreludes: false,
            normalizeVideoCodec: true, normalizeAudioCodec: true,
            normalizeResolution: true, normalizeAudio: true,
        });
        api('/api/channel', 'POST', {
            number: 9999, name: 'Isolated synthetic validation',
            startTime: new Date(Date.now() - 1000).toISOString(),
            programs: [{isOffline: true, duration: 60000}],
            fallback: [], fillerCollections: [], offlineMode: 'pic',
            offlinePicture: '/validation/media/screen.png',
            offlineSoundtrack: '/validation/media/tone.wav',
            icon: '', overlayIcon: false, groupTitle: 'Synthetic test only',
        });
        for (const endpoint of ['stream', 'video']) {
            ffmpeg('-i', `http://127.0.0.1:8000/${endpoint}?channel=9999`,
                '-t', '3', '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy',
                '-f', 'mpegts', `/validation/media/${endpoint}.ts`);
            probe(`/validation/media/${endpoint}.ts`);
            await noTranscoders();
            console.log(`PASS: actual app /${endpoint} synthetic picture + tone playback, decode and disconnect cleanup.`);
            ffmpeg('-ss', '1', '-i', `/validation/media/${endpoint}.ts`, '-vf', 'crop=2:2,format=rgb24',
                '-frames:v', '1', '-f', 'rawvideo', `/validation/media/${endpoint}-pixel.rgb`);
            node(`
                const assert = require('assert');
                const pixel = require('fs').readFileSync('/validation/media/${endpoint}-pixel.rgb');
                assert.ok(pixel.length >= 3 && pixel[1] > 70 && pixel[1] > pixel[0] * 2 && pixel[1] > pixel[2] * 2,
                    'App /${endpoint} must advance to the generated green image, not loop its loading screen');
            `);
        }
        console.log('PASS: decoded direct and concatenated output advances to the generated green image.');
        const logs = docker(['logs', owner]).stdout;
        assert.ok(logs.includes('About to play loading stream'), 'Expected the concat loading prelude to be exercised');
        assert.ok(logs.includes('About to play offline stream'), 'Expected real app offline player');
        assert.ok(!/About to play error stream|Replacing failed stream|Fallback to error stream|FFMPEG ERROR/.test(logs),
            'Error fallback must not masquerade as successful media playback');
        docker(['restart', '--time', '5', owner], 20000);
        await ready();
        assert.strictEqual(api('/api/channel/9999').number, 9999);
        await noTranscoders();
        console.log('PASS: isolated database survives container restart; no lingering transcoders.');
    } catch (error) {
        failed = true;
        process.exitCode = 1;
        console.error(`FAIL/BLOCKED: ${error.message}`);
        if (containerCreated) {
            const logs = docker(['logs', '--tail', '100', owner], 15000, false);
            console.error(`${logs.stdout || ''}${logs.stderr || ''}`);
        }
    } finally {
        if (containerCreated) {
            const actual = docker(['inspect', '-f',
                '{{index .Config.Labels "dizquetv.validation.owner"}}', owner], 15000, false);
            if (actual.status !== 0 || actual.stdout.trim() !== owner) {
                console.error('CLEANUP FAILED: refusing to remove container without matching ownership label.');
                process.exitCode = 1;
            } else {
                docker(['rm', '-f', owner], 20000);
                const removed = docker(['inspect', owner], 15000, false);
                assert.notStrictEqual(removed.status, 0, 'Owned container must be absent');
                console.log('PASS: owned container and all generated media/database files removed.');
            }
        }
        if (buildAttempted) {
            const info = docker(['image', 'inspect', '-f',
                '{{index .Config.Labels "dizquetv.validation.owner"}}', image], 15000, false);
            if (info.status === 0 && info.stdout.trim() === owner) {
                docker(['image', 'rm', image], 20000);
                console.log('PASS: owned image removed (shared base images/build cache left untouched).');
            }
        }
        if (buildImageCreated) {
            const info = docker(['image', 'inspect', '-f',
                '{{index .Config.Labels "dizquetv.validation.owner"}}', buildImage], 15000, false);
            if (info.status === 0 && info.stdout.trim() === owner) {
                docker(['image', 'rm', buildImage], 20000);
                console.log('PASS: owned build-stage image removed.');
            }
        }
        if (context) fs.rmSync(context, {recursive: true, force: true});
    }
    if (!failed) console.log('DONE: CPU-only synthetic validation completed.');
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
