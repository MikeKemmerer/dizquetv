const setNumberInput = require('./number-input');
const resolutions = [
    { id: '420x420', description: '420x420 (1:1)' }, { id: '480x270', description: '480x270 (HD1080/16 16:9)' },
    { id: '576x320', description: '576x320 (18:10)' }, { id: '640x360', description: '640x360 (nHD 16:9)' },
    { id: '720x480', description: '720x480 (WVGA 3:2)' }, { id: '800x600', description: '800x600 (SVGA 4:3)' },
    { id: '1024x768', description: '1024x768 (WXGA 4:3)' }, { id: '1280x720', description: '1280x720 (HD 16:9)' },
    { id: '1920x1080', description: '1920x1080 (FHD 16:9)' }, { id: '3840x2160', description: '3840x2160 (4K 16:9)' }
];
const fpsOptions = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60, 120].map(id => ({ id, description: `${id} frames per second` }));
const template = `
<section>
  <small v-if="settingsError" class="text-danger">{{ settingsError }}</small>
  <div class="page-heading"><h5>FFMPEG Settings</h5><div class="action-group">
    <button class="btn btn-sm btn-warning" @click="resetSettings(settings)">Reset Options</button>
    <button class="btn btn-sm btn-success" @click="updateSettings(settings)">Update</button>
  </div></div><hr><h6>FFMPEG Executable Path</h6>
  <div v-if="settings">
    <div v-if="settings.lock !== true" class="row"><div class="col-sm-9">
      <label>Path</label><input id="ffmpegPath" class="form-control form-control-sm" v-model="settings.ffmpegPath">
      <small class="form-text text-muted">The path to the ffmpeg executable. (e.g: /usr/bin/ffmpeg or C:\\ffmpeg\\bin\\ffmpeg.exe) FFMPEG version 4.2+ required. Check by opening the version tab.</small>
      <div><input id="lockFfmpeg" type="checkbox" v-model="settings.addLock"><label for="lockFfmpeg">Lock ffmpeg path setting</label>
      <small class="form-text text-muted">This will lock the ffmpeg path setting so that it is no longer editable from UI. Even if you don't toggle this option, the setting will get locked in 24 hours.</small></div>
    </div></div>
    <div v-else class="row"><div class="col-sm-9"><label>Path</label><input class="form-control form-control-sm" v-model="settings.ffmpegPath" readonly>
      <small class="form-text text-muted">The ffmpeg path setting is currently locked and can't be edited from the UI. It's not usually necessary to update this path once it's known to be working. Run dizquetv with the --unlock command line argument to enable editing it again.</small>
    </div></div>
    <hr><h6>Miscellaneous Options</h6>
    <div class="row"><div class="col-sm-4"><label>Threads</label><input type="number" class="form-control form-control-sm" :value="settings.threads" @input="setNumberInput(settings, 'threads', $event)"></div>
      <div class="col-sm-4"><label>Logging</label><div><input id="logFfmpeg" type="checkbox" v-model="settings.logFfmpeg"><label for="logFfmpeg">Log FFMPEG to console</label></div></div>
    </div>
    <div class="row"><div class="col-sm-6"><label>Video Buffer</label><select v-model="settings.concatMuxDelay"><option v-for="o in muxDelayOptions" :key="o.id" :value="o.id">{{ o.description }}</option></select>
      <small class="form-text text-muted">Note: If you experience playback issues upon stream start, try increasing this.</small></div></div>
    <hr><h6>Transcoding Features</h6>
    <div><input id="enableFFMPEGTranscoding" type="checkbox" v-model="settings.enableFFMPEGTranscoding"><label for="enableFFMPEGTranscoding">Enable FFMPEG Transcoding</label>
      <small class="form-text text-muted">Transcoding is required for some features like channel overlay and measures to prevent issues when switching episodes. The trade-off is quality loss and additional computing resource requirements.</small></div>
    <div v-if="!isTranscodingNotNeeded()" class="form-group">
      <label>Preferred Resolution</label><select v-model="settings.targetResolution"><option v-for="o in resolutionOptions" :key="o.id" :value="o.id">{{ o.description }}</option></select>
      <div class="row"><div class="col-sm-4"><label>Video Encoder</label><input class="form-control form-control-sm" v-model="settings.videoEncoder">
        <small class="form-text text-muted">Some possible values: h264_qsv (Intel Quick Sync), mpeg2_qsv (Intel Quick Sync), h264_nvenc (NVIDIA), mpeg2video (default), libx264, h264_videotoolbox (MacOS).</small></div>
        <div class="col-sm-4"><label>Audio Encoder</label><input class="form-control form-control-sm" v-model="settings.audioEncoder"><small class="form-text text-muted">Some possible values: aac, ac3 (default), ac3_fixed, flac, libmp3lame.</small></div>
      </div>
      <div class="form-group">
        <label>Video Bitrate (k)</label><input type="number" class="form-control form-control-sm" :value="settings.videoBitrate" @input="setNumberInput(settings, 'videoBitrate', $event)">
        <label>Video Buffer Size (k)</label><input type="number" class="form-control form-control-sm" :value="settings.videoBufSize" @input="setNumberInput(settings, 'videoBufSize', $event)">
        <label>Max Frame Rate</label><select class="form-control custom-select" v-model.number="settings.maxFPS"><option v-for="o in fpsOptions" :key="o.id" :value="o.id">{{ o.description }}</option></select><small class="form-text text-muted">Will transcode videos that have FPS higher than this.</small>
        <label>Scaling Algorithm</label><select class="form-control custom-select" v-model="settings.scalingAlgorithm"><option v-for="o in scalingOptions" :key="o.id" :value="o.id">{{ o.description }}</option></select><small class="form-text text-muted">Scaling algorithm to use when the transcoder needs to change the video size.</small>
        <label>Deinterlace Filter</label><select class="form-control custom-select" v-model="settings.deinterlaceFilter"><option v-for="o in deinterlaceOptions" :key="o.value" :value="o.value">{{ o.description }}</option></select><small class="form-text text-muted">Deinterlace filter to use when video is interlaced. This is only needed when Plex transcoding is not used.</small>
      </div>
      <div class="form-group"><label>Audio Bitrate (k)</label><input type="number" class="form-control form-control-sm" :value="settings.audioBitrate" @input="setNumberInput(settings, 'audioBitrate', $event)">
        <label>Audio Buffer Size (k)</label><input type="number" class="form-control form-control-sm" :value="settings.audioBufSize" @input="setNumberInput(settings, 'audioBufSize', $event)">
        <label>Audio Volume (%)</label><input type="number" class="form-control form-control-sm" :value="settings.audioVolumePercent" @input="setNumberInput(settings, 'audioVolumePercent', $event)"><small class="form-text text-muted">Values higher than 100 will boost the audio.</small>
        <label>Audio Channels</label><input type="number" class="form-control form-control-sm" :value="settings.audioChannels" @input="setNumberInput(settings, 'audioChannels', $event)">
        <label>Audio Sample Rate (k)</label><input type="number" class="form-control form-control-sm" :value="settings.audioSampleRate" @input="setNumberInput(settings, 'audioSampleRate', $event)">
      </div>
      <div class="form-group"><label>Error Screen:</label><select v-model="settings.errorScreen"><option v-for="o in errorScreens" :key="o.value" :value="o.value">{{ o.description }}</option></select>
        <label>Audio:</label><select v-model="settings.errorAudio"><option v-for="o in errorAudios" :key="o.value" :value="o.value">{{ o.description }}</option></select>
        <small class="form-text text-muted">If there are issues playing a video, dizqueTV will try to use an error screen as a placeholder while retrying loading the video every 60 seconds.</small>
      </div>
      <div><input id="enableNormalizeResolution" type="checkbox" v-model="settings.normalizeResolution" :disabled="isTranscodingNotNeeded()"><label for="enableNormalizeResolution">Normalize Resolution</label>
        <small class="form-text text-muted">Some clients experience issues when the video stream changes resolution. This option will make dizqueTV convert all videos to the preferred resolution selected above. Otherwise, the preferred resolution will be used as a maximum resolution for transcoding.</small></div>
      <div class="row"><div class="col-sm-4"><input id="enableNormalizeVideoCodec" type="checkbox" v-model="settings.normalizeVideoCodec" :disabled="isTranscodingNotNeeded()"><label for="enableNormalizeVideoCodec">Normalize Video Codec</label></div>
        <div class="col-sm-4"><input id="enableNormalizeAudioCodec" type="checkbox" v-model="settings.normalizeAudioCodec" :disabled="isTranscodingNotNeeded()"><label for="enableNormalizeAudioCodec">Normalize Audio Codec</label></div>
        <small class="form-text text-muted">Some clients experience issues when the stream's codecs change. Enable these so that any videos with different codecs than the ones specified above are forcefully transcoded.</small></div>
      <div><input id="enableAlignAudio" type="checkbox" v-model="settings.normalizeAudio" :disabled="isTranscodingNotNeeded()"><label for="enableAlignAudio">Normalize Audio</label>
        <small class="form-text text-muted">Levels videos, filler and offline soundtracks toward -16 LUFS with gentle compression and peak protection. Audio Volume is applied afterward; leave it at 100% for the reference level. Plex Audio Boost is bypassed while this is enabled. Also forces the preferred audio channels and sample rate, and aligns audio/video duration outside HLS. Audio is always transcoded. This reduces loudness differences but cannot repair distorted source audio.</small></div>
      <div><input id="disableOverlay" type="checkbox" v-model="settings.disableChannelOverlay" :disabled="isTranscodingNotNeeded()"><label for="disableOverlay">Disable Channel Watermark Globally</label><small class="form-text text-muted">Toggling this option will disable channel watermarks regardless of channel settings.</small></div>
      <div><input id="disablePreludes" type="checkbox" v-model="settings.disablePreludes" :disabled="isTranscodingNotNeeded()"><label for="disablePreludes">Disable Preludes</label>
        <small class="form-text text-muted">In an attempt to improve playback, dizqueTV inserts really short clips of black screen between videos. If these black screens cause trouble instead of helping, you can disable them with this option.</small></div>
    </div>
  </div>
</section>`;

module.exports = {
    name: 'FfmpegSettings',
    props: { dizquetv: { type: Object, required: true }, getResolutionOptions: { type: Function, default: () => resolutions } },
    template,
    data() {
        return {
            settings: null, settingsError: '',
            muxDelayOptions: [0, 1, 2, 3, 4, 5, 10].map(id => ({ id: String(id), description: `${id} Seconds` })),
            errorScreens: [
                { value: 'pic', description: 'images/generic-error-screen.png' }, { value: 'blank', description: 'Blank Screen' },
                { value: 'static', description: 'Static' }, { value: 'testsrc', description: 'Test Pattern (color bars + timer)' },
                { value: 'text', description: 'Detailed error (requires ffmpeg with drawtext)' }, { value: 'kill', description: 'Stop stream, show errors in logs' }
            ],
            errorAudios: [{ value: 'whitenoise', description: 'White Noise' }, { value: 'sine', description: 'Beep' }, { value: 'silent', description: 'No Audio' }],
            fpsOptions,
            scalingOptions: ['bicubic', 'fast_bilinear', 'lanczos', 'spline'].map(id => ({ id, description: id === 'bicubic' ? 'bicubic (default)' : id })),
            deinterlaceOptions: [
                { value: 'none', description: 'do not deinterlace' }, { value: 'bwdif=0', description: 'bwdif send frame' },
                { value: 'bwdif=1', description: 'bwdif send field' }, { value: 'w3fdif', description: 'w3fdif' },
                { value: 'yadif=0', description: 'yadif send frame' }, { value: 'yadif=1', description: 'yadif send field' }
            ]
        };
    },
    async mounted() { this.settings = await this.dizquetv.getFfmpegSettings(); },
    methods: {
        setNumberInput,
        isTranscodingNotNeeded() { return typeof this.settings === 'undefined' || this.settings === null || !this.settings.enableFFMPEGTranscoding; },
        hideIfNotAutoPlay() { return !this.settings || this.settings.enableAutoPlay !== true; },
        async updateSettings(settings) {
            this.settingsError = '';
            try { this.settings = await this.dizquetv.updateFfmpegSettings(settings); }
            catch (err) {
                const message = err && (typeof err.data === 'string' ? err.data : err.response && err.response.data);
                if (typeof message === 'string') this.settingsError = message;
            }
        },
        async resetSettings(settings) { this.settings = await this.dizquetv.resetFfmpegSettings(settings); }
    },
    computed: {
        resolutionOptions() { return this.getResolutionOptions(); }
    }
};
