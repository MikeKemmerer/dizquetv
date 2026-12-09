'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');

const OCI_MANIFEST_TYPES = new Set([
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
]);
const OCI_INDEX_TYPES = new Set([
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
]);
const OCI_FILESYSTEM_LAYER_TYPES = [
    /^application\/vnd\.oci\.image\.layer\.v1\.tar(\+(gzip|zstd))?$/,
    /^application\/vnd\.docker\.image\.rootfs\.diff\.tar(\.(gzip|zstd))?$/,
];
const OCI_ATTESTATION_TYPES = new Set(['application/vnd.in-toto+json']);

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

function archiveEntries(archive) {
    const result = spawnSync('tar', ['-tf', archive], {
        encoding: 'utf8',
        timeout: 15000,
        maxBuffer: 32 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) {
        throw new Error('Docker image archive has an unreadable file table');
    }
    return new Set(result.stdout.split('\n'));
}

function assertPayloadExcludes(payload, markers, description) {
    const marker = markers.find(value => payload.includes(Buffer.from(value)));
    if (marker) throw new Error(`${description} contains synthetic sentinel ${marker}`);
}

function listFilesystemLayerFiles(archive, layer) {
    if (layer.kind === 'attestation') {
        throw new Error('Cannot list filesystem entries in a non-filesystem OCI payload');
    }
    const compression = /(\+|\.)(gzip|zstd)$/.exec(layer.mediaType);
    const decompress = compression
        ? (compression[2] === 'gzip' ? 'gzip -dc' : 'zstd -dc')
        : 'cat';
    const result = spawnSync('bash', ['-o', 'pipefail', '-c',
        `tar -xOf "$1" "$2" | ${decompress} | tar -tf -`,
        'bash', archive, layer.path], {
        encoding: 'utf8',
        timeout: 60000,
        maxBuffer: 8 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) {
        throw new Error(`Unable to inspect filesystem payload ${layer.path}: ${result.error || result.stderr}`);
    }
    return result.stdout.split('\n').filter(Boolean);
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
    if (!OCI_MANIFEST_TYPES.has(descriptor.mediaType) && !OCI_INDEX_TYPES.has(descriptor.mediaType)) {
        throw new Error(`Docker OCI manifest descriptor has unsupported mediaType ${JSON.stringify(descriptor.mediaType)} for digest ${descriptor.digest}`);
    }
    const digest = descriptor.digest.slice('sha256:'.length);
    const blobPath = `blobs/sha256/${digest}`;
    if (visiting.has(blobPath)) throw new Error('Docker OCI archive contains a manifest cycle');

    const manifest = readJson(archive, blobPath, `OCI manifest ${digest}`);
    manifests.count++;
    if (OCI_INDEX_TYPES.has(manifest.mediaType) ||
        (Array.isArray(manifest.manifests) && !Array.isArray(manifest.layers))) {
        if (!OCI_INDEX_TYPES.has(descriptor.mediaType)) {
            throw new Error(`Docker OCI descriptor mediaType does not match index digest ${descriptor.digest}`);
        }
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

    if (!OCI_MANIFEST_TYPES.has(descriptor.mediaType) ||
        (manifest.mediaType && !OCI_MANIFEST_TYPES.has(manifest.mediaType))) {
        throw new Error(`Docker OCI descriptor mediaType does not match image manifest digest ${descriptor.digest}`);
    }
    if (!Array.isArray(manifest.layers) || manifest.layers.length === 0) {
        throw new Error('Docker OCI image manifest contains no layers');
    }
    for (const layer of manifest.layers) {
        if (!layer || typeof layer.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(layer.digest)) {
            throw new Error('Docker OCI image manifest contains a layer with an invalid digest');
        }
        const isFilesystemLayer = typeof layer.mediaType === 'string' &&
            OCI_FILESYSTEM_LAYER_TYPES.some(type => type.test(layer.mediaType));
        const isAttestation = OCI_ATTESTATION_TYPES.has(layer.mediaType);
        if (!isFilesystemLayer && !isAttestation) {
            throw new Error(`Docker OCI layer descriptor has unsupported mediaType ${JSON.stringify(layer.mediaType)} for digest ${layer.digest}`);
        }
        layers.push({
            path: `blobs/sha256/${layer.digest.slice('sha256:'.length)}`,
            mediaType: layer.mediaType,
            kind: isAttestation ? 'attestation' : 'filesystem',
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
    const entries = archiveEntries(archive);
    for (const layer of layers) {
        if (!entries.has(layer.path)) {
            throw new Error(`Docker image archive is missing a referenced ${layer.kind || 'filesystem'} payload`);
        }
    }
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
        const secondLayerDirectory = path.join(root, 'compressed-layer');
        fs.mkdirSync(secondLayerDirectory);
        fs.writeFileSync(path.join(secondLayerDirectory, 'fixture.txt'), 'synthetic OCI layer two');
        const secondLayerTar = path.join(root, 'compressed-layer.tar');
        command('tar', ['-cf', secondLayerTar, '-C', secondLayerDirectory, 'fixture.txt']);
        const secondLayer = require('zlib').gzipSync(fs.readFileSync(secondLayerTar));
        const attestation = Buffer.from(JSON.stringify({
            _type: 'https://in-toto.io/Statement/v0.1',
            predicateType: 'https://slsa.dev/provenance/v1',
            statement: 'SYNTHETIC_DOCKER_ENV_SENTINEL',
        }));
        const childManifest = Buffer.from(JSON.stringify({
            schemaVersion: 2,
            mediaType: 'application/vnd.oci.image.manifest.v1+json',
            config: {digest: digest(Buffer.from('{}'))},
            layers: [{
                mediaType: 'application/vnd.oci.image.layer.v1.tar',
                digest: digest(firstLayer),
            }, {
                mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
                digest: digest(secondLayer),
            }],
        }));
        const secondManifest = Buffer.from(JSON.stringify({
            schemaVersion: 2,
            mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
            config: {digest: digest(Buffer.from('{}'))},
            layers: [{
                mediaType: 'application/vnd.docker.image.rootfs.diff.tar.gzip',
                digest: digest(secondLayer),
            }],
        }));
        const attestationManifest = Buffer.from(JSON.stringify({
            schemaVersion: 2,
            mediaType: 'application/vnd.oci.image.manifest.v1+json',
            layers: [{
                mediaType: 'application/vnd.in-toto+json',
                digest: digest(attestation),
            }],
        }));
        const nestedIndex = Buffer.from(JSON.stringify({
            schemaVersion: 2,
            mediaType: 'application/vnd.oci.image.index.v1+json',
            manifests: [
                {mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: digest(childManifest)},
                {mediaType: 'application/vnd.docker.distribution.manifest.v2+json', digest: digest(secondManifest)},
            ],
        }));
        writeJson(oci, 'index.json', {
            schemaVersion: 2,
            manifests: [
                {
                    mediaType: 'application/vnd.oci.image.index.v1+json',
                    digest: digest(nestedIndex),
                    annotations: {'org.opencontainers.image.ref.name': 'latest'},
                },
                {
                    mediaType: 'application/vnd.oci.image.manifest.v1+json',
                    digest: digest(attestationManifest),
                    platform: {architecture: 'unknown', os: 'unknown'},
                    annotations: {
                        'vnd.docker.reference.type': 'attestation-manifest',
                        'vnd.docker.reference.digest': digest(childManifest),
                    },
                },
            ],
        });
        for (const [data, value] of [
            [nestedIndex, undefined],
            [childManifest, firstLayer],
            [secondManifest, secondLayer],
            [attestationManifest, attestation],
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
        assert.strictEqual(ociLayers.length, 4);
        assert.deepStrictEqual(ociLayers.map(layer => layer.mediaType), [
            'application/vnd.oci.image.layer.v1.tar',
            'application/vnd.oci.image.layer.v1.tar+gzip',
            'application/vnd.docker.image.rootfs.diff.tar.gzip',
            'application/vnd.in-toto+json',
        ]);
        assert.deepStrictEqual(ociLayers.map(layer => layer.kind), [
            'filesystem', 'filesystem', 'filesystem', 'attestation',
        ]);
        assert.deepStrictEqual(listFilesystemLayerFiles(ociArchive, ociLayers[1]), ['fixture.txt'],
            'compressed OCI filesystem payloads must be decompressed and inspected');
        assert.deepStrictEqual(listFilesystemLayerFiles(ociArchive, ociLayers[2]), ['fixture.txt'],
            'compressed Docker filesystem payloads must be decompressed and inspected');
        assert.strictEqual(archiveFile(ociArchive, ociLayers[3].path).toString(), attestation.toString(),
            'attestation payloads must be available to the scanner as their raw JSON content');
        assert.throws(() => assertPayloadExcludes(
            archiveFile(ociArchive, ociLayers[3].path),
            ['SYNTHETIC_DOCKER_ENV_SENTINEL'],
            ociLayers[3].path,
        ), /contains synthetic sentinel SYNTHETIC_DOCKER_ENV_SENTINEL/,
        'non-filesystem attestation content must be scanned for synthetic sentinels');
        let ociInspections = 0;
        assert.strictEqual(inspectImageArchive(ociArchive, () => { ociInspections++; }), 4);
        assert.strictEqual(ociInspections, 4, 'filesystem and attestation descriptors must all be inspected');

        const unsupported = path.join(root, 'unsupported');
        fs.mkdirSync(unsupported);
        const unsupportedManifest = Buffer.from(JSON.stringify({
            schemaVersion: 2,
            mediaType: 'application/vnd.oci.image.manifest.v1+json',
            layers: [{mediaType: 'application/vnd.example.unknown', digest: digest(firstLayer)}],
        }));
        writeJson(unsupported, 'index.json', {
            schemaVersion: 2,
            manifests: [{
                mediaType: 'application/vnd.oci.image.manifest.v1+json',
                digest: digest(unsupportedManifest),
            }],
        });
        fs.mkdirSync(path.join(unsupported, 'blobs/sha256'), {recursive: true});
        fs.writeFileSync(path.join(unsupported, 'blobs/sha256', digest(unsupportedManifest).slice(7)), unsupportedManifest);
        const unsupportedArchive = path.join(root, 'unsupported.tar');
        createArchive(unsupported, unsupportedArchive);
        assert.throws(() => getImageLayers(unsupportedArchive), error =>
            error.message.includes('application/vnd.example.unknown') &&
            error.message.includes(digest(firstLayer)),
        'unsupported descriptor errors must identify only the safe media type and digest');

        const missing = path.join(root, 'missing-layer');
        fs.mkdirSync(missing);
        const missingManifest = Buffer.from(JSON.stringify({
            schemaVersion: 2,
            mediaType: 'application/vnd.oci.image.manifest.v1+json',
            layers: [{
                mediaType: 'application/vnd.in-toto+json',
                digest: digest(attestation),
            }],
        }));
        writeJson(missing, 'index.json', {
            schemaVersion: 2,
            manifests: [{
                mediaType: 'application/vnd.oci.image.manifest.v1+json',
                digest: digest(missingManifest),
            }],
        });
        fs.mkdirSync(path.join(missing, 'blobs/sha256'), {recursive: true});
        fs.writeFileSync(path.join(missing, 'blobs/sha256', digest(missingManifest).slice(7)), missingManifest);
        const missingArchive = path.join(root, 'missing-layer.tar');
        createArchive(missing, missingArchive);
        assert.throws(() => getImageLayers(missingArchive), /missing a referenced attestation payload/);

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
            manifests: [{
                mediaType: 'application/vnd.oci.image.manifest.v1+json',
                digest: digest(emptyManifest),
            }],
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

module.exports = {
    archiveFile,
    assertPayloadExcludes,
    getImageLayers,
    inspectImageArchive,
    listFilesystemLayerFiles,
    runTests,
};

if (require.main === module) runTests();
