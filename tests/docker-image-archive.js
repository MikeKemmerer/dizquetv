'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');

function command(file, args, options = {}) {
    const result = spawnSync(file, args, {
        encoding: 'utf8',
        timeout: 15000,
        maxBuffer: 8 * 1024 * 1024,
        ...options,
    });
    if (result.error || result.status !== 0) {
        throw new Error(`${file} ${args.join(' ')} failed: ${result.error || result.stderr}`);
    }
    return result.stdout;
}

function archiveFile(archive, file) {
    const result = spawnSync('tar', ['-xOf', archive, file], {
        timeout: 15000,
        maxBuffer: 8 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) return undefined;
    return result.stdout;
}

function readJson(archive, file, description) {
    const content = archiveFile(archive, file);
    if (!content) throw new Error(`Docker image archive is missing ${description}`);
    try {
        return JSON.parse(content.toString('utf8'));
    } catch (error) {
        throw new Error(`Docker image archive has invalid ${description} JSON`);
    }
}

function validateLayerPath(value, description) {
    if (typeof value !== 'string' || value.length === 0 || path.posix.isAbsolute(value) ||
        value.split('/').some(part => part === '..' || part === '')) {
        throw new Error(`Docker image archive has an invalid ${description} path`);
    }
    return value;
}

function readOciManifest(archive, descriptor, layers, manifests, visiting, depth) {
    if (depth > 8 || manifests.count >= 100) {
        throw new Error('Docker OCI archive contains too many or deeply nested manifests');
    }
    if (!descriptor || typeof descriptor.digest !== 'string' ||
        !/^sha256:[a-f0-9]{64}$/.test(descriptor.digest)) {
        throw new Error('Docker OCI archive has an invalid manifest digest');
    }
    const digest = descriptor.digest.slice('sha256:'.length);
    const blobPath = `blobs/sha256/${digest}`;
    if (visiting.has(blobPath)) throw new Error('Docker OCI archive contains a manifest cycle');

    const manifest = readJson(archive, blobPath, `OCI manifest ${digest}`);
    manifests.count++;
    if (manifest.mediaType === 'application/vnd.oci.image.index.v1+json' ||
        (Array.isArray(manifest.manifests) && !Array.isArray(manifest.layers))) {
        if (!Array.isArray(manifest.manifests) || manifest.manifests.length === 0) {
            throw new Error('Docker OCI index contains no image manifests');
        }
        visiting.add(blobPath);
        for (const child of manifest.manifests) {
            readOciManifest(archive, child, layers, manifests, visiting, depth + 1);
        }
        visiting.delete(blobPath);
        return;
    }

    if (!Array.isArray(manifest.layers) || manifest.layers.length === 0) {
        throw new Error('Docker OCI image manifest contains no layers');
    }
    for (const layer of manifest.layers) {
        if (!layer || typeof layer.digest !== 'string' ||
            !/^sha256:[a-f0-9]{64}$/.test(layer.digest) ||
            typeof layer.mediaType !== 'string' ||
            !/^application\/vnd\.(oci\.image\.layer\.v1\.tar(\+(gzip|zstd))?|docker\.image\.rootfs\.diff\.tar(\.(gzip|zstd))?)$/.test(layer.mediaType)) {
            throw new Error('Docker OCI image manifest contains an invalid layer descriptor');
        }
        layers.push({
            path: `blobs/sha256/${layer.digest.slice('sha256:'.length)}`,
            mediaType: layer.mediaType,
        });
    }
}

function getImageLayers(archive) {
    const layers = [];
    const indexContent = archiveFile(archive, 'index.json');
    if (indexContent) {
        let index;
        try {
            index = JSON.parse(indexContent.toString('utf8'));
        } catch (error) {
            throw new Error('Docker OCI archive has invalid index.json');
        }
        if (!index || !Array.isArray(index.manifests) || index.manifests.length === 0) {
            throw new Error('Docker OCI index contains no image manifests');
        }
        const manifests = {count: 0};
        for (const descriptor of index.manifests) {
            readOciManifest(archive, descriptor, layers, manifests, new Set(), 0);
        }
    } else {
        const manifests = readJson(archive, 'manifest.json', 'manifest.json');
        if (!Array.isArray(manifests) || manifests.length === 0) {
            throw new Error('Docker save manifest contains no images');
        }
        for (const manifest of manifests) {
            if (!manifest || !Array.isArray(manifest.Layers) || manifest.Layers.length === 0) {
                throw new Error('Docker save manifest contains an image with no layers');
            }
            for (const layer of manifest.Layers) {
                layers.push({
                    path: validateLayerPath(layer, 'Docker layer'),
                    mediaType: '',
                });
            }
        }
    }
    if (layers.length === 0) throw new Error('Docker image archive contains no layers');
    return layers;
}

function inspectImageArchive(archive, inspectLayer) {
    const layers = getImageLayers(archive);
    for (const layer of layers) inspectLayer(layer);
    return layers.length;
}

function writeJson(dir, name, value) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), {recursive: true});
    fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
}

function createArchive(dir, archive) {
    const files = [];
    const visit = (relative) => {
        for (const entry of fs.readdirSync(path.join(dir, relative), {withFileTypes: true})) {
            const name = path.posix.join(relative, entry.name);
            if (entry.isDirectory()) visit(name);
            else files.push(name);
        }
    };
    visit('');
    command('tar', ['-cf', archive, '-C', dir, ...files]);
}

function runTests() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dizquetv-docker-archive-'));
    try {
        const legacy = path.join(root, 'legacy');
        fs.mkdirSync(legacy);
        writeJson(legacy, 'manifest.json', [{
            Config: 'config.json',
            Layers: ['layer-a/layer.tar', 'layer-b/layer.tar'],
        }]);
        fs.writeFileSync(path.join(legacy, 'config.json'), '{}');
        fs.mkdirSync(path.join(legacy, 'layer-a'));
        fs.mkdirSync(path.join(legacy, 'layer-b'));
        fs.writeFileSync(path.join(legacy, 'layer-a/layer.tar'), 'synthetic layer a');
        fs.writeFileSync(path.join(legacy, 'layer-b/layer.tar'), 'synthetic layer b');
        const legacyArchive = path.join(root, 'legacy.tar');
        createArchive(legacy, legacyArchive);
        const legacyLayers = getImageLayers(legacyArchive);
        assert.deepStrictEqual(legacyLayers.map(layer => layer.path), [
            'layer-a/layer.tar', 'layer-b/layer.tar',
        ]);
        let legacyInspections = 0;
        assert.strictEqual(inspectImageArchive(legacyArchive, () => { legacyInspections++; }), 2);
        assert.strictEqual(legacyInspections, 2, 'every Docker-save layer must be inspected');

        const oci = path.join(root, 'oci');
        fs.mkdirSync(oci);
        const digest = value => `sha256:${require('crypto').createHash('sha256').update(value).digest('hex')}`;
        const firstLayer = Buffer.from('synthetic OCI layer one');
        const secondLayer = Buffer.from('synthetic OCI layer two');
        const childManifest = Buffer.from(JSON.stringify({
            schemaVersion: 2,
            mediaType: 'application/vnd.oci.image.manifest.v1+json',
            config: {digest: digest(Buffer.from('{}'))},
            layers: [{
                mediaType: 'application/vnd.oci.image.layer.v1.tar',
                digest: digest(firstLayer),
            }],
        }));
        const secondManifest = Buffer.from(JSON.stringify({
            schemaVersion: 2,
            mediaType: 'application/vnd.oci.image.manifest.v1+json',
            config: {digest: digest(Buffer.from('{}'))},
            layers: [{
                mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
                digest: digest(secondLayer),
            }],
        }));
        const nestedIndex = Buffer.from(JSON.stringify({
            schemaVersion: 2,
            mediaType: 'application/vnd.oci.image.index.v1+json',
            manifests: [
                {mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: digest(childManifest)},
                {mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: digest(secondManifest)},
            ],
        }));
        writeJson(oci, 'index.json', {
            schemaVersion: 2,
            manifests: [{mediaType: 'application/vnd.oci.image.index.v1+json', digest: digest(nestedIndex)}],
        });
        for (const [data, value] of [
            [nestedIndex, undefined],
            [childManifest, firstLayer],
            [secondManifest, secondLayer],
        ]) {
            fs.mkdirSync(path.join(oci, 'blobs/sha256'), {recursive: true});
            fs.writeFileSync(path.join(oci, 'blobs/sha256', digest(data).slice('sha256:'.length)), data);
            if (value) {
                fs.writeFileSync(path.join(oci, 'blobs/sha256', digest(value).slice('sha256:'.length)), value);
            }
        }
        const ociArchive = path.join(root, 'oci.tar');
        createArchive(oci, ociArchive);
        const ociLayers = getImageLayers(ociArchive);
        assert.strictEqual(ociLayers.length, 2);
        assert.deepStrictEqual(ociLayers.map(layer => layer.mediaType), [
            'application/vnd.oci.image.layer.v1.tar',
            'application/vnd.oci.image.layer.v1.tar+gzip',
        ]);

        const malformed = path.join(root, 'malformed');
        fs.mkdirSync(malformed);
        fs.writeFileSync(path.join(malformed, 'index.json'), '{"manifests":[');
        const malformedArchive = path.join(root, 'malformed.tar');
        createArchive(malformed, malformedArchive);
        assert.throws(() => getImageLayers(malformedArchive), /invalid index\.json/);

        const empty = path.join(root, 'empty');
        fs.mkdirSync(empty);
        writeJson(empty, 'index.json', {schemaVersion: 2, manifests: []});
        const emptyArchive = path.join(root, 'empty.tar');
        createArchive(empty, emptyArchive);
        assert.throws(() => getImageLayers(emptyArchive), /no image manifests/);

        const emptyLayerList = path.join(root, 'empty-layers');
        fs.mkdirSync(emptyLayerList);
        const emptyManifest = Buffer.from(JSON.stringify({schemaVersion: 2, layers: []}));
        writeJson(emptyLayerList, 'index.json', {
            schemaVersion: 2,
            manifests: [{digest: digest(emptyManifest)}],
        });
        fs.mkdirSync(path.join(emptyLayerList, 'blobs/sha256'), {recursive: true});
        fs.writeFileSync(path.join(emptyLayerList, 'blobs/sha256', digest(emptyManifest).slice('sha256:'.length)), emptyManifest);
        const emptyLayerArchive = path.join(root, 'empty-layers.tar');
        createArchive(emptyLayerList, emptyLayerArchive);
        assert.throws(() => getImageLayers(emptyLayerArchive), /no layers/);
        console.log('Docker image archive fixtures passed (Docker-save, OCI, malformed and empty manifests).');
    } finally {
        fs.rmSync(root, {recursive: true, force: true});
    }
}

module.exports = {getImageLayers, inspectImageArchive, runTests};

if (require.main === module) runTests();
