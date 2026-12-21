'use strict';

// Run with node tests/packaging.js; PACKAGING_TEST_ALL=1 also builds all targets.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dizquetv-packaging-test-'));
const fixture = path.join(work, 'source');
const extraction = path.join(work, 'extracted');
const home = path.join(work, 'home');
const cwd = path.join(work, 'working directory');
const mode = process.env.PACKAGING_TEST_ALL === '1' ? 'all' : 'linux';

function command(file, args, options = {}) {
    return execFileSync(file, args, { encoding: 'utf8', ...options });
}

function seedData(dir) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'hdhr-settings.json'), JSON.stringify([{ tunerCount: 2, autoDiscovery: false }]));
}

function request(port, route) {
    return new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path: route, timeout: 1000 }, res => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => body += chunk);
            res.on('end', () => resolve({ status: res.statusCode, body }));
        });
        req.on('timeout', () => req.destroy(new Error('request timeout')));
        req.on('error', reject);
    });
}

async function unusedPort() {
    const server = net.createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    return port;
}

async function start(args, extraEnv) {
    const port = await unusedPort();
    let output = '';
    const child = spawn(path.join(extraction, 'dizquetv'), ['--port', String(port), ...args], {
        cwd,
        env: { ...process.env, HOME: home, DATABASE: '', NODE_PATH: '', NODE_OPTIONS: `--require=${JSON.stringify(path.join(work, 'check-resolution.js'))}`, ...extraEnv },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', chunk => output += chunk);
    child.stderr.on('data', chunk => output += chunk);
    try {
        for (let i = 0; i < 100; i++) {
            if (child.exitCode !== null) throw new Error(`Server exited: ${output}`);
            try {
                const page = await request(port, '/');
                if (page.status === 200 && (await request(port, '/api/channels')).status === 200) {
                    return { child, port, output: () => output };
                }
            } catch (_) { /* wait for startup */ }
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        throw new Error(`Server did not start: ${output}`);
    } catch (error) {
        child.kill('SIGKILL');
        throw error;
    }
}

async function stop(child) {
    if (child.exitCode !== null) return;
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(timer);
}

async function main() {
    try {
        for (const dir of [fixture, extraction, home, cwd]) fs.mkdirSync(dir);
        const files = fs.readFileSync(path.join(root, 'packaging-files.txt'), 'utf8').trim().split('\n');
        const tracked = command('git', ['ls-files', '--', 'LICENSE', 'index.js', 'package.json', 'package-lock.json', 'src', 'locales',
            'resources', 'tools/hdhr-bridge.cjs', 'tools/hdhr-media-server.cjs', 'tools/weatherstar-capture.cjs', 'web'], { cwd: root })
            .trim().split('\n').filter(file => !file.endsWith('.test.js')).sort();
        assert.deepStrictEqual([...files].sort(), tracked, 'Review and update packaging-files.txt for changed tracked application files');
        for (const file of [...files, 'make_dist.sh', 'packaging-files.txt']) {
            const dest = path.join(fixture, file);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(path.join(root, file), dest);
        }
        fs.symlinkSync(path.join(root, 'node_modules'), path.join(fixture, 'node_modules'), 'dir');
        fs.mkdirSync(path.join(fixture, '.dizquetv'));
        fs.mkdirSync(path.join(fixture, 'production'));
        fs.writeFileSync(path.join(fixture, '.dizquetv', 'secret.json'), 'private database');
        fs.writeFileSync(path.join(fixture, 'production', 'secret.json'), 'private production');
        fs.writeFileSync(path.join(fixture, '.env'), 'private environment');
        fs.writeFileSync(path.join(fixture, 'web', 'public', 'secret.json'), 'private asset');
        const temp = path.join(work, 'temp');
        fs.mkdirSync(temp);
        const buildEnv = { ...process.env, HOME: home, TMPDIR: temp, NODE_OPTIONS: '', NODE_PATH: '', npm_config_cache: path.join(work, 'npm-cache') };
        const invalid = spawnSync('sh', ['make_dist.sh', 'not-a-target'], { cwd: fixture, encoding: 'utf8', env: buildEnv });
        assert.strictEqual(invalid.status, 2);
        const result = spawnSync('sh', ['make_dist.sh', mode], {
            cwd: fixture, encoding: 'utf8', timeout: 600000,
            env: buildEnv,
        });
        assert.strictEqual(result.status, 0, `Packaging failed:\n${result.stdout}\n${result.stderr}`);

        const targets = mode === 'all' ? ['linux-x64', 'macos-x64', 'win-x64', 'win-x86'] : ['linux-x64'];
        for (const target of targets) {
            const archive = `dizquetv-${target}.${target.startsWith('win-') ? 'zip' : 'tar.gz'}`;
            const file = path.join(fixture, 'dist', archive);
            const checksum = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
            assert.strictEqual(fs.readFileSync(`${file}.sha256`, 'utf8'), `${checksum}  ${archive}\n`);
            const listing = target.startsWith('win-')
                ? command('unzip', ['-Z1', file])
                : command('tar', ['-tzf', file]);
            for (const required of ['index.js', 'node_modules/express/', 'web/public/bundle.js', 'resources/font.ttf',
                'locales/server/en.json', 'tools/hdhr-bridge.cjs', 'tools/hdhr-media-server.cjs',
                'tools/weatherstar-capture.cjs', 'LICENSE', 'NODE-LICENSE']) {
                assert(listing.includes(required), `${archive} missing ${required}`);
            }
            for (const forbidden of ['secret.json', '.dizquetv', '.env', 'production/']) {
                assert(!listing.includes(forbidden), `${archive} contains ${forbidden}`);
            }
            if (target.startsWith('win-')) {
                assert(listing.includes('node.exe'));
                const launcher = command('unzip', ['-p', file, 'dizquetv.cmd']);
                assert(launcher.includes('"%~dp0node.exe" "%~dp0index.js" %*'));
            } else assert(listing.includes('./node'));
        }
        const mockBin = path.join(work, 'mock-bin');
        fs.mkdirSync(mockBin);
        fs.writeFileSync(path.join(mockBin, 'curl'), '#!/bin/sh\nwhile [ "$#" -gt 1 ]; do shift; done\nprintf corrupted > "$1"\n', { mode: 0o755 });
        const archive = path.join(fixture, 'dist', 'dizquetv-linux-x64.tar.gz');
        const original = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
        const corrupted = spawnSync('sh', ['make_dist.sh', 'linux'], {
            cwd: fixture, encoding: 'utf8', timeout: 600000,
            env: { ...buildEnv, PATH: `${mockBin}${path.delimiter}${process.env.PATH}` },
        });
        assert.notStrictEqual(corrupted.status, 0, 'Corrupted runtime must fail verification');
        assert.match(`${corrupted.stdout}\n${corrupted.stderr}`, /FAILED|checksum/i);
        assert.strictEqual(crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex'), original);
        command('tar', ['-xzf', path.join(fixture, 'dist', 'dizquetv-linux-x64.tar.gz'), '-C', extraction]);
        assert.strictEqual(command(path.join(extraction, 'node'), ['--version']).trim(), 'v22.23.5');
        fs.writeFileSync(path.join(work, 'check-resolution.js'), `
const Module = require('module');
const http = require('http');
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function(port, ...args) {
  return listen.call(this, port, '127.0.0.1', ...args);
};
const original = Module._resolveFilename;
Module._resolveFilename = function(...args) {
  const result = original.apply(this, args);
  if (typeof result === 'string' && result.includes('/node_modules/') && !result.startsWith(${JSON.stringify(extraction + path.sep)})) {
    throw new Error('External dependency used: ' + result);
  }
  return result;
};
`);
        seedData(path.join(cwd, 'custom data'));
        let server = await start(['--database', 'custom data', '--unlock'], { DATABASE: path.join(work, 'should-not-be-used') });
        try {
            assert(fs.existsSync(path.join(cwd, 'custom data', 'db-version.json')));
            assert(!fs.existsSync(path.join(work, 'should-not-be-used')));
            assert(server.output().includes('ffmpeg path UI unlocked'));
            const bundle = await request(server.port, '/bundle.js');
            assert.strictEqual(bundle.status, 200);
            assert(bundle.body.length > 10000);
            const api = await request(server.port, '/api/channels');
            assert.strictEqual(api.status, 200);
            const sources = await request(server.port, '/api/channel-sources/7');
            assert.strictEqual(sources.status, 404, 'Packaged source runtime was not connected');
            assert.strictEqual(JSON.parse(sources.body).error, 'SOURCE_NOT_FOUND');
        } finally { await stop(server.child); }
        seedData(path.join(home, '.dizquetv'));
        server = await start([], {});
        try {
            assert(fs.existsSync(path.join(home, '.dizquetv', 'db-version.json')));
            assert(!fs.existsSync(path.join(extraction, '.dizquetv')));
        } finally { await stop(server.child); }
        seedData(path.join(cwd, '.dizquetv'));
        server = await start([], {});
        try {
            assert(fs.existsSync(path.join(cwd, '.dizquetv', 'db-version.json')), 'Legacy working-directory data must take precedence over home');
        } finally { await stop(server.child); }
        const explicit = path.join(work, 'explicit data');
        seedData(explicit);
        server = await start([], { DATABASE: explicit });
        try {
            assert(fs.existsSync(path.join(explicit, 'db-version.json')), 'DATABASE must override the legacy data directory');
        } finally { await stop(server.child); }
        console.log(`Packaging tests passed (${targets.join(', ')}; Linux startup).`);
    } finally {
        fs.rmSync(work, { recursive: true, force: true });
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
