const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const FFMPEG = require('./ffmpeg');

async function clipPath(id) {
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) {
        throw new Error('Invalid generated filler clip ID.');
    }
    try {
        const folder = path.join(await fs.realpath(process.env.DATABASE), 'generated-filler');
        const file = path.join(folder, `${id}.mp4`);
        if ((await fs.lstat(folder)).isDirectory() && (await fs.lstat(file)).isFile()) return file;
    } catch {
        // Keep private storage paths out of playback errors.
    }
    throw new Error('Generated filler clip is unavailable.');
}

class LocalFillerPlayer {
    constructor(context) {
        this.context = context;
        this.stopped = false;
    }

    cleanUp() {
        this.stopped = true;
        this.ffmpeg?.kill();
        this.ffmpeg = null;
    }

    async play(outStream) {
        const { lineupItem, ffmpegSettings, channel, audioOnly, watermark } = this.context;
        const { generatedClipId, start, duration, streamDuration } = lineupItem;
        const remaining = Math.min(streamDuration, duration - start);
        if (!Number.isFinite(start) || start < 0 || !Number.isFinite(remaining) || remaining <= 0) {
            throw new Error('Invalid generated filler clip timing.');
        }
        const source = await clipPath(generatedClipId);
        if (this.stopped) throw new Error('Generated filler playback stopped.');

        const ffmpeg = this.ffmpeg = new FFMPEG(ffmpegSettings, channel);
        ffmpeg.setAudioOnly(audioOnly);
        const output = await ffmpeg.spawnStream(source, {
            videoWidth: 1280, videoHeight: 720, videoFramerate: 30, videoCodec: 'h264',
            pixelP: 1, pixelQ: 1,
            audioCodec: 'aac', audioIndex: 'a', duration: remaining, exactBounds: lineupItem.exactBounds === true,
        }, start / 1000, remaining / 1000, watermark, 'commercial', true);
        const stream = new EventEmitter();
        let failed = false, producedData = false;
        ffmpeg.on('error', () => { failed = true; });
        output.once('data', () => { producedData = true; });
        ffmpeg.ffmpeg.once('close', code => {
            output.unpipe(outStream);
            stream.emit('end', { successful: code === 0 && producedData && !failed && !this.stopped });
        });
        output.pipe(outStream, { end: false });
        return stream;
    }
}

module.exports = LocalFillerPlayer;
