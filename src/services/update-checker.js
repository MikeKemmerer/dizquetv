const https = require('https');
const fs = require('fs');
const path = require('path');
const semver = require('semver');
const manifest = require('../../package.json');
const { VERSION_NAME } = require('../constants');

const RELEASES = 'https://api.github.com/repos/MikeKemmerer/dizquetv/releases?per_page=30';
const STABLE = 'https://api.github.com/repos/MikeKemmerer/dizquetv/releases/latest';
const TTL = 6 * 60 * 60 * 1000;
const COOLDOWN = 60 * 1000;

function fetchJson(url) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || !['api.github.com', 'registry.npmjs.org', 'nodejs.org'].includes(parsed.hostname)) {
        return Promise.reject(new Error('Unsupported update provider.'));
    }
    return new Promise((resolve, reject) => {
        let response;
        const request = https.get(parsed, {
            headers: { 'User-Agent': 'dizquetv-version-check', Accept: parsed.hostname === 'registry.npmjs.org'
                ? 'application/vnd.npm.install-v1+json' : 'application/vnd.github+json' },
        }, incoming => {
            response = incoming;
            response.on('error', reject);
            if (response.statusCode !== 200) {
                response.destroy();
                reject(new Error(response.statusCode === 429 || response.statusCode === 403
                    ? 'Update provider rate limited the request.' : `Update provider returned ${response.statusCode}.`));
                return;
            }
            const chunks = [];
            let bytes = 0;
            response.on('data', chunk => {
                bytes += chunk.length;
                if (bytes > 4 * 1024 * 1024) { response.destroy(new Error('Update response is too large.')); return; }
                chunks.push(chunk);
            });
            response.on('end', () => {
                try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
                catch (_) { reject(new Error('Invalid update metadata.')); }
            });
        });
        const timer = setTimeout(() => {
            if (response) response.destroy();
            request.destroy(new Error('Update check timed out.'));
        }, 8000);
        timer.unref();
        request.on('error', reject);
        request.on('close', () => clearTimeout(timer));
    });
}

function installedVersion(name) {
    try {
        let directory = path.dirname(require.resolve(name));
        while (directory !== path.dirname(directory)) {
            const file = path.join(directory, 'package.json');
            if (fs.existsSync(file)) {
                const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
                if (pkg.name === name) return pkg.version;
            }
            directory = path.dirname(directory);
        }
    } catch (_) {}
    return null;
}

function effectiveRequirement(name, range, pkg, installed) {
    const overrides = pkg.overrides || {};
    const qualified = Object.keys(overrides).find(key => key.startsWith(name + '@') &&
        semver.valid(installed) && semver.validRange(key.slice(name.length + 1)) &&
        semver.satisfies(installed, key.slice(name.length + 1)));
    const override = overrides[name] || overrides[qualified];
    let effective = typeof override === 'string' ? override : override && override['.'];
    if (effective && effective.startsWith('$')) effective = pkg.dependencies[effective.slice(1)];
    return effective || range;
}

function isPinned(name, range, pkg, installed) {
    const exact = value => typeof value === 'string' && semver.valid(value.replace(/^=\s*/, ''));
    return Boolean(exact(range) || exact(effectiveRequirement(name, range, pkg, installed)));
}

function releaseVersion(release) {
    const version = release && semver.valid(release.tag_name);
    return release && !release.draft && version ? version : null;
}

class UpdateChecker {
    constructor({ request = fetchJson, pkg = manifest, current = VERSION_NAME, installed = installedVersion, now = Date.now,
        managedNode = process.env.DIZQUETV_BUILD_RUNTIME === 'project-managed',
        managedFfmpeg = process.env.DIZQUETV_CONTAINER === '1', nodeVersion = process.version } = {}) {
        Object.assign(this, { request, pkg, current, installed, now, managedNode, managedFfmpeg, nodeVersion });
        this.cached = null;
        this.pending = null;
        this.attemptedAt = -Infinity;
    }

    async release() {
        const current = semver.valid(this.current);
        const row = { name: 'dizqueTV', installed: this.current, latest: null, status: 'unknown',
            url: 'https://github.com/MikeKemmerer/dizquetv/releases' };
        if (!current) return { ...row, detail: 'Custom or development version; compare release notes manually.' };
        const beta = semver.prerelease(current);
        let releases;
        if (beta) {
            const [recent, stable] = await Promise.all([
                this.request(RELEASES),
                this.request(STABLE).catch(() => null),
            ]);
            if (!Array.isArray(recent)) throw new Error('Invalid release list.');
            releases = [...recent, ...(stable ? [stable] : [])].filter(release => {
                const version = releaseVersion(release);
                const pre = version && semver.prerelease(version);
                return version && (!pre || pre[0] === beta[0]);
            });
        } else {
            const stable = await this.request(STABLE);
            releases = stable.prerelease || semver.prerelease(releaseVersion(stable) || '0.0.0') ? [] : [stable];
        }
        const latest = releases.map(releaseVersion).filter(Boolean).sort(semver.rcompare)[0];
        if (!latest) return { ...row, detail: 'No matching published release was found.' };
        return { ...row, latest, status: semver.gt(latest, current) ? 'update' : 'current',
            detail: semver.lt(latest, current) ? 'Installed build is newer than the matching published release.' : '' };
    }

    async dependency(name, range) {
        const installed = this.installed(name);
        const pinned = isPinned(name, range, this.pkg, installed);
        range = effectiveRequirement(name, range, this.pkg, installed);
        const row = { name, installed, required: range, latest: null, status: 'unknown',
            url: `https://www.npmjs.com/package/${encodeURIComponent(name)}` };
        if (pinned) return { ...row, status: 'managed', detail: 'Version is fixed by the project.' };
        if (!semver.validRange(range)) return { ...row, detail: 'This source does not declare a supported semver range.' };
        if (!semver.valid(installed)) return { ...row, detail: 'Installed version could not be determined.' };
        const metadata = await this.request(`https://registry.npmjs.org/${encodeURIComponent(name)}`);
        const versions = Object.keys(metadata.versions || {}).filter(version => semver.valid(version));
        const latest = semver.maxSatisfying(versions, range);
        const newest = metadata['dist-tags'] && metadata['dist-tags'].latest;
        if (!latest) return { ...row, detail: 'No published version matches the project requirement.' };
        const unsupported = !semver.satisfies(installed, range);
        return { ...row, latest, newest: semver.valid(newest) ? newest : null,
            status: unsupported ? 'unsupported' : semver.gt(latest, installed) ? 'update' : 'current',
            detail: unsupported ? 'Installed version is outside the supported project range.'
                : semver.valid(newest) && semver.gt(newest, latest) ? 'A newer release exists outside the supported range; it needs a project change.' : '',
        };
    }

    async node() {
        const row = { name: 'Node.js', installed: this.nodeVersion, latest: null, status: 'unknown',
            url: 'https://nodejs.org/en/download', required: this.pkg.engines && this.pkg.engines.node };
        if (this.managedNode) return { ...row, status: 'managed', detail: 'Runtime is fixed in this official build. Update dizqueTV rather than replacing its runtime.' };
        if (!semver.valid(this.nodeVersion) || !semver.validRange(row.required)) return { ...row, detail: 'Runtime version or supported range is unavailable.' };
        const releases = await this.request('https://nodejs.org/dist/index.json');
        if (!Array.isArray(releases)) throw new Error('Invalid runtime metadata.');
        const latest = semver.maxSatisfying(releases.filter(release => release.lts && semver.valid(release.version)).map(release => release.version), row.required);
        if (!latest) return row;
        return { ...row, latest, status: !semver.satisfies(this.nodeVersion, row.required) ? 'unsupported'
            : semver.gt(latest, this.nodeVersion) ? 'update' : 'current', detail: 'Compared with LTS releases in the declared Node.js engine range.' };
    }

    async check(force = false) {
        const now = this.now();
        if (this.pending) return this.pending;
        if (this.cached && (now - this.attemptedAt < COOLDOWN || (!force && now - this.cached.checkedAt < (this.cached.failed ? COOLDOWN : TTL)))) {
            return { ...this.cached, cached: true, limited: Boolean(force && now - this.attemptedAt < COOLDOWN) };
        }
        this.attemptedAt = now;
        this.pending = this.perform(now).finally(() => { this.pending = null; });
        return this.pending;
    }

    async perform(now) {
        const previous = this.cached;
        const tasks = [
            { name: 'dizqueTV', base: { installed: this.current, url: 'https://github.com/MikeKemmerer/dizquetv/releases' }, run: () => this.release() },
            { name: 'Node.js', base: { installed: this.nodeVersion, url: 'https://nodejs.org/en/download' }, run: () => this.node() },
            { name: 'FFmpeg', run: async () => ({ name: 'FFmpeg', status: this.managedFfmpeg ? 'managed' : 'unknown',
                url: 'https://ffmpeg.org/download.html', detail: this.managedFfmpeg
                    ? 'FFmpeg is fixed in the official container image. Update the image, not its contents.'
                    : 'Externally configured FFmpeg has no declared update range. Check your installation provider; a latest release is not a compatibility guarantee.' }) },
            ...Object.entries(this.pkg.dependencies || {}).map(([name, range]) => ({
                name, base: { installed: this.installed(name), required: range, url: `https://www.npmjs.com/package/${encodeURIComponent(name)}` },
                run: () => this.dependency(name, range),
            })),
        ];
        const rows = new Array(tasks.length);
        let cursor = 0;
        await Promise.all(Array.from({ length: Math.min(3, tasks.length) }, async () => {
            while (cursor < tasks.length) {
                const index = cursor++, task = tasks[index];
                try { rows[index] = { ...await task.run(), checkedAt: now, stale: false }; }
                catch (error) {
                    const prior = previous && previous.rows.find(row => row.name === task.name && row.checkedAt !== null);
                    rows[index] = { name: task.name, ...(prior || task.base), status: 'failed',
                        previousStatus: prior && (prior.previousStatus || prior.status), stale: Boolean(prior), detail: error.message,
                        checkedAt: prior ? prior.checkedAt : null };
                }
            }
        }));
        this.cached = { checkedAt: now, rows, failed: rows.some(row => row.status === 'failed'), cached: false };
        return this.cached;
    }
}

module.exports = { UpdateChecker, isPinned, fetchJson };
