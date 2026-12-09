const Busboy = require('busboy');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');

const MAX_FILE_SIZE = 25 * 1024 * 1024;

function parseImageUpload(req, res, next) {
    if (!/^multipart\/form-data(?:;|$)/i.test(req.headers['content-type'] || '')) {
        return next();
    }

    let parser;
    try {
        parser = Busboy({
            headers: req.headers,
            limits: {fileSize: MAX_FILE_SIZE, files: 1, fields: 1, parts: 2, fieldNameSize: 100, fieldSize: 1024}
        });
    } catch (error) {
        return res.status(400).send({status: false, message: 'Invalid multipart upload'});
    }

    const uploadDirectory = path.resolve(process.env.DATABASE, 'images', 'uploads');
    let temporaryPath;
    let output;
    let upload;
    let writePromise = Promise.resolve();
    let failure;
    let cleanupPromise;

    const cleanup = () => {
        if (cleanupPromise) return cleanupPromise;
        if (output && !output.closed) output.destroy();
        cleanupPromise = writePromise.catch(() => {}).then(async () => {
            if (temporaryPath) {
                await fs.promises.rm(temporaryPath, {force: true});
                temporaryPath = undefined;
            }
        });
        return cleanupPromise;
    };

    const reject = (status, message) => {
        if (failure) return;
        failure = {status, message};
        req.unpipe(parser);
        if (!res.headersSent) {
            res.status(status).send({status: false, message});
        }
        req.resume();
        setImmediate(() => {
            parser.destroy();
            void cleanup();
        });
    };

    parser.on('file', (field, file, info) => {
        if (field !== 'image' || upload) {
            file.resume();
            return reject(413, 'Upload must contain exactly one image file');
        }

        try {
            fs.mkdirSync(uploadDirectory, {recursive: true});
            temporaryPath = path.join(uploadDirectory, `.upload-${crypto.randomUUID()}`);
            output = fs.createWriteStream(temporaryPath, {flags: 'wx', mode: 0o600});
            upload = {name: info.filename, mimetype: info.mimeType, size: 0};
            file.on('data', chunk => { upload.size += chunk.length; });
            file.on('limit', () => reject(413, 'Image exceeds the 25 MiB upload limit'));
            writePromise = pipeline(file, output);
            writePromise.catch(() => reject(400, 'Could not receive image upload'));
        } catch (error) {
            file.resume();
            reject(500, 'Could not store image upload');
        }
    });

    parser.on('field', () => reject(413, 'Multipart fields are not allowed'));
    parser.on('filesLimit', () => reject(413, 'Only one image file is allowed'));
    parser.on('fieldsLimit', () => reject(413, 'Multipart fields are not allowed'));
    parser.on('partsLimit', () => reject(413, 'Only one multipart part is allowed'));
    parser.on('error', () => reject(400, 'Invalid multipart upload'));
    req.on('aborted', () => {
        failure = failure || {status: 400, message: 'Upload was interrupted'};
        void cleanup();
    });

    parser.on('finish', async () => {
        if (failure) return cleanup();
        if (!upload) return reject(400, 'A single image file is required');
        try {
            await writePromise;
            if (failure) return cleanup();
            req.files = {
                image: {
                    ...upload,
                    mv: async destination => {
                        await fs.promises.rename(temporaryPath, destination);
                        temporaryPath = undefined;
                    }
                }
            };
            req.imageUploadCleanup = cleanup;
            next();
        } catch (error) {
            reject(400, 'Could not receive image upload');
        }
    });

    req.pipe(parser);
}

module.exports = parseImageUpload;
