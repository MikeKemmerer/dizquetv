const plexOptions = {
    pathOptions: [{ id: 'plex', description: 'Plex' }, { id: 'direct', description: 'Direct' }],
    maxAudioChannelsOptions: ['1.0', '2.0', '2.1', '4.0', '5.0', '5.1', '6.1', '7.1'].map((description, i) => ({ id: String(i + 1), description })),
    resolutionOptions: ['420x420', '576x320', '720x480', '1024x768', '1280x720', '1920x1080', '3840x2160'].map(id => ({ id, description: id })),
    streamProtocols: ['http', 'hls'].map(id => ({ id, description: id.toUpperCase() })),
    audioBoostOptions: ['None', 'Small', 'Medium', 'Large', 'Huge'].map((description, i) => ({ id: String(100 + (i * 20)), description }))
};

const template = `
<section>
  <h5>{{ t('settings_server.title') }}</h5>
  <div class="page-heading"><h6>{{ t('settings_server.servers') }}</h6>
    <button class="btn btn-sm btn-success" :disabled="isProcessing" @click="addPlexServer">{{ t('settings_server.sign_server') }}</button>
  </div>
  <div v-if="isProcessing" class="text-info">{{ addingServer || t('settings_server.minutes_to_sign_plex') }}</div>
  <div class="table-scroll" tabindex="0" role="region" :aria-label="t('settings_server.servers')"><table class="table">
    <thead><tr><th>{{ t('settings_server.name') }}</th><th>{{ t('settings_server.uri') }}</th><th>{{ t('settings_server.ui_route') }}</th><th>{{ t('settings_server.backend_route') }}</th><th></th></tr></thead>
    <tbody>
      <tr v-if="serversPending"><td colspan="5"><span class="loader"></span></td></tr>
      <tr v-else-if="servers && servers.length === 0"><td colspan="5" class="text-center text-danger">{{ t('settings_server.add_server') }}</td></tr>
      <tr v-for="server in servers || []" :key="server.name">
        <td>{{ server.name }}</td><td><small>{{ server.uri }}</small></td>
        <td><span v-if="server.uiStatus === 0" class="loader"></span><span v-else :class="server.uiStatus === 1 ? 'text-success' : 'text-danger'">{{ server.uiStatus === 1 ? t('settings_server.ok') : t('settings_server.error') }}</span></td>
        <td><span v-if="server.backendStatus === 0" class="loader"></span><span v-else :class="server.backendStatus === 1 ? 'text-success' : 'text-danger'">{{ server.backendStatus === 1 ? t('settings_server.ok') : t('settings_server.error') }}</span></td>
        <td><button class="btn btn-sm btn-outline-secondary" @click="editPlexServer(server)"><span class="fa fa-edit"></span></button></td>
      </tr>
      <tr v-if="serverError"><td colspan="5" class="text-center text-danger small">{{ serverError }}</td></tr>
      <tr v-if="isAnyUIBad()"><td colspan="5" class="text-center text-danger small">{{ t('settings_server.ui_bad') }}</td></tr>
      <tr v-if="isAnyBackendBad()"><td colspan="5" class="text-center text-danger small">{{ t('settings_server.server_bad') }}</td></tr>
    </tbody>
  </table></div>
  <hr><div class="page-heading"><h6>{{ t('settings_server.plex_transcoder_settings') }}</h6><div class="action-group">
    <button class="btn btn-sm btn-warning" @click="resetSettings(settings)">{{ t('settings_server.reset_options') }}</button>
    <button class="btn btn-sm btn-success" @click="updateSettings(settings)">{{ t('settings_server.update') }}</button>
  </div></div><hr>
  <div v-if="settings" class="row">
    <div class="col-sm-3 form-group"><input id="debugLogging" type="checkbox" v-model="settings.debugLogging"><label for="debugLogging">{{ t('settings_server.debug_logging') }}</label>
      <label>{{ t('settings_server.paths') }}</label><select v-model="settings.streamPath"><option v-for="o in pathOptions" :key="o.id" :value="o.id">{{ o.description }}</option></select></div>
    <div class="col-sm-3 form-group"><input id="updatePlayStatus" type="checkbox" v-model="settings.updatePlayStatus"><label for="updatePlayStatus">{{ t('settings_server.send_status_plex') }}</label><small class="form-text text-muted">{{ t('settings_server.send_status_plex_note') }}</small></div>
  </div>
  <template v-if="settings">
    <div v-if="settings.streamPath === 'plex'"><p class="text-center text-info small">{{ t('settings_server.no_plex_path') }}</p>
      <div class="row">
        <div class="col-sm-6"><h6>{{ t('settings_server.video_options') }}</h6>
          <label>{{ t('settings_server.supported_video_formats') }}</label><input class="form-control form-control-sm" v-model="settings.videoCodecs">
          <label>{{ t('settings_server.max_playable_resolution') }}</label><select v-model="settings.maxPlayableResolution"><option v-for="o in resolutionOptions" :key="o.id" :value="o.id">{{ o.description }}</option></select>
          <label>{{ t('settings_server.max_transcode_resolution') }}</label><select v-model="settings.maxTranscodeResolution"><option v-for="o in resolutionOptions" :key="o.id" :value="o.id">{{ o.description }}</option></select>
        </div>
        <div class="col-sm-6"><h6>{{ t('settings_server.audio_options') }}</h6>
          <label>{{ t('settings_server.supported_audio_formats') }}</label><input class="form-control form-control-sm" v-model="settings.audioCodecs"><small class="form-text text-muted">{{ t('settings_server.supported_audio_formats_note') }}</small>
          <label>{{ t('settings_server.max_audio_channels') }}</label><select v-model="settings.maxAudioChannels"><option v-for="o in maxAudioChannelsOptions" :key="o.id" :value="o.id">{{ o.description }}</option></select><small class="form-text text-muted">{{ t('settings_server.max_audio_channels_note') }}</small>
          <label>{{ t('settings_server.audio_boost') }}</label><select v-model="settings.audioBoost"><option v-for="o in audioBoostOptions" :key="o.id" :value="o.id">{{ o.description }}</option></select><small class="form-text text-muted">{{ t('settings_server.audio_boost_note') }}</small>
        </div>
      </div>
      <div class="row"><div class="col-sm-6"><h6>{{ t('settings_server.miscellaneous_options') }}</h6>
        <label>{{ t('settings_server.max_direct_stream_bitrate') }}</label><input class="form-control form-control-sm" v-model="settings.directStreamBitrate">
        <label>{{ t('settings_server.max_transcode_bitrate') }}</label><input class="form-control form-control-sm" v-model="settings.transcodeBitrate"><small>{{ t('settings_server.max_transcode_bitrate_note') }}</small>
        <label>{{ t('settings_server.direct_stream_media_buffer') }}</label><input class="form-control form-control-sm" v-model="settings.mediaBufferSize">
        <label>{{ t('settings_server.transcode_media_buffer') }}</label><input class="form-control form-control-sm" v-model="settings.transcodeMediaBufferSize">
        <label>{{ t('settings_server.stream_protocol') }}</label><select v-model="settings.streamProtocol"><option v-for="o in streamProtocols" :key="o.id" :value="o.id">{{ o.description }}</option></select>
        <div><input id="forceDirectPlay" type="checkbox" v-model="settings.forceDirectPlay"><label for="forceDirectPlay">{{ t('settings_server.force_direct_play') }}</label></div>
      </div><div class="col-sm-6"><h6>{{ t('settings_server.subtitle_options') }}</h6>
        <label>{{ t('settings_server.subtitle_size') }}</label><input class="form-control form-control-sm" v-model="settings.subtitleSize">
        <input id="enableSubtitles" type="checkbox" v-model="settings.enableSubtitles" :disabled="settings.forceDirectPlay || settings.streamPath === 'direct'"><label for="enableSubtitles">{{ t('settings_server.enable_subtitle') }}</label>
      </div></div>
    </div>
    <div v-if="settings.streamPath === 'direct'" class="row"><div class="col-sm-6"><h6>{{ t('settings_server.path_replacements') }}</h6>
      <label>{{ t('settings_server.original_plex_path') }}</label><input class="form-control form-control-sm" v-model="settings.pathReplace">
      <label>{{ t('settings_server.replace_plex_path') }}</label><input class="form-control form-control-sm" v-model="settings.pathReplaceWith">
    </div></div>
  </template>
  <div v-if="editor.visible && editor.server" class="modal" style="display:block;background-color:rgba(0,0,0,.5)" role="dialog">
    <div class="modal-dialog modal-dialog-scrollable modal-xl"><div class="modal-content">
      <div class="modal-header"><h5 class="modal-title">Plex Server</h5></div><div class="modal-body container">
        <div v-if="editor.channelReport == null">
          <label>Name</label><input class="form-control" :value="editor.server.name" readonly>
          <label>Server URI</label><input class="form-control" v-model="editor.server.uri" @input="editor.modified = true">
          <label>User Access Token{{ editor.accessVisible ? ' (Do not share this token with strangers)' : '' }}</label>
          <div class="input-group"><input class="form-control" :type="editor.accessVisible ? 'text' : 'password'" v-model="editor.server.accessToken" @input="editor.modified = true"><button class="btn btn-secondary" @click="editor.accessVisible = !editor.accessVisible">{{ editor.accessVisible ? 'Hide' : 'Show' }}</button></div>
          <div><input id="plexArGuide" type="checkbox" v-model="editor.server.arGuide" @change="editor.modified = true"><label for="plexArGuide">Send Guide Updates</label></div>
          <div><input id="plexArChannels" type="checkbox" v-model="editor.server.arChannels" @change="editor.modified = true"><label for="plexArChannels">Send Channel Updates</label></div>
          <hr>
          <button v-if="!editor.showDelete" class="btn btn-link text-danger" @click="showDelete">Delete server...</button>
          <div v-else class="card"><div class="card-body"><h5>Delete Server</h5><p>If you delete a plex server, all the existing programs that reference to it will be replaced with Flex time. Fillers that reference to the server will be removed. This operation cannot be undone.</p></div><button class="btn btn-sm btn-danger" @click="deletePlexServer"><i class="fa fa-trash-alt"></i> Delete</button></div>
        </div>
        <div v-else class="card"><div class="card-body"><h5>Server deleted</h5><table class="table"><template v-for="row in editor.channelReport" :key="row.channelNumber"><tr v-if="row.destroyedPrograms > 0"><td>{{ row.channelNumber }}</td><td>{{ row.channelName }}</td><td>{{ row.destroyedPrograms }} program{{ row.destroyedPrograms > 1 ? 's' : '' }} removed.</td></tr></template></table></div></div>
      </div>
      <div v-if="!editor.loading" class="modal-footer"><span class="text-success small">{{ editor.success }}</span><span class="text-danger small">{{ editor.error }}</span>
        <button class="btn btn-sm btn-link" @click="finishEditor">{{ editor.modified ? 'Cancel' : 'Close' }}</button><button v-if="editor.modified" class="btn btn-sm btn-primary" @click="savePlexServer">Save</button>
      </div><div v-else class="modal-footer"><span class="loader"></span></div>
    </div></div>
  </div>
</section>`;

module.exports = {
    name: 'PlexSettings',
    props: {
        dizquetv: { type: Object, required: true },
        plex: { type: Object, required: true },
        t: { type: Function, default: key => key }
    },
    template,
    data() {
        return {
            ...plexOptions,
            servers: [],
            serversPending: true,
            serverError: '',
            statusRefreshTick: 0,
            statusTimer: null,
            settings: null,
            isProcessing: false,
            addingServer: '',
            editor: { visible: false, server: null, modified: false, loading: false, accessVisible: false, showDelete: false, channelReport: null, success: '', error: '', changesSaved: false }
        };
    },
    async mounted() {
        await Promise.all([this.refreshServerList(), this.loadSettings()]);
    },
    beforeUnmount() { if (this.statusTimer) clearTimeout(this.statusTimer); },
    methods: {
        async loadSettings() { this.settings = await this.dizquetv.getPlexSettings(); },
        async refreshServerList() {
            this.serversPending = true;
            try {
                this.servers = await this.dizquetv.getPlexServers();
                for (const server of this.servers || []) {
                    server.uiStatus = 0;
                    server.backendStatus = 0;
                    const started = Date.now();
                    server.uiPending = started;
                    server.backendPending = started;
                    this.refreshUIStatus(server, started);
                    this.refreshBackendStatus(server, started);
                }
                if (this.statusTimer) clearTimeout(this.statusTimer);
                this.statusTimer = setTimeout(() => { this.statusRefreshTick += 1; }, 31000);
            } finally { this.serversPending = false; }
        },
        async refreshUIStatus(server, started) {
            try {
                const status = await this.plex.check(server);
                if (server.uiPending === started) server.uiStatus = status;
            } catch (_) {
                // Keep the pending state so the existing 30-second warning appears.
            }
        },
        async refreshBackendStatus(server, started) {
            try {
                const result = await this.dizquetv.checkExistingPlexServer(server.name);
                if (server.backendPending === started) server.backendStatus = result.status;
            } catch (_) {
                // Keep the pending state so the existing 30-second warning appears.
            }
        },
        isAnyUIBad() { this.statusRefreshTick; return (this.servers || []).some(s => s.uiStatus === -1 || (s.uiStatus === 0 && s.uiPending + 30000 < Date.now())); },
        isAnyBackendBad() { this.statusRefreshTick; return (this.servers || []).some(s => s.backendStatus === -1 || (s.backendStatus === 0 && s.backendPending + 30000 < Date.now())); },
        editPlexServer(server) {
            this.editor = { visible: true, server: { name: server.name, uri: server.uri, arGuide: server.arGuide, arChannels: server.arChannels, accessToken: server.accessToken }, modified: false, loading: false, accessVisible: false, showDelete: false, channelReport: null, success: '', error: '', changesSaved: false };
        },
        async findGoodConnection(server, connections) {
            return Promise.any(connections.map(async connection => {
                const candidate = { name: server.name, accessToken: server.accessToken, uri: connection.uri };
                let timer;
                let status;
                try {
                    status = await Promise.race([
                        new Promise(resolve => { timer = setTimeout(() => resolve(-1), 60000); }),
                        (async () => (await this.plex.check(candidate)) === 1 && (await this.dizquetv.checkNewPlexServer(candidate)).status === 1 ? 1 : -1)()
                    ]);
                } finally { clearTimeout(timer); }
                if (status === 1) return candidate;
                throw new Error('Not proper status');
            }));
        },
        async addPlexServer() {
            this.isProcessing = true;
            this.serversPending = true;
            this.serverError = '';
            try {
                const account = await this.plex.login();
                this.addingServer = 'Looking for servers in the Plex account, please wait...';
                await Promise.all(account.servers.map(async server => {
                    try {
                        let connections = (server.connections || []).filter(c => c.local === true);
                        let selected = null;
                        try { selected = await this.findGoodConnection(server, connections); } catch (_) {}
                        if (!selected) {
                            connections = (server.connections || []).filter(c => c.local !== true);
                            try { selected = await this.findGoodConnection(server, connections); } catch (_) {}
                        }
                        if (!selected) {
                            const fallback = (server.connections || []).find(c => c.local === true) || (server.connections || [])[0];
                            if (!fallback) throw new Error('No Plex server connections were returned');
                            selected = { name: server.name, uri: fallback.uri, accessToken: server.accessToken };
                        }
                        selected.arGuide = false;
                        selected.arChannels = false;
                        await this.dizquetv.addPlexServer(selected);
                    } catch (error) {
                        this.serverError = 'Could not add Plex server: There was an error.';
                        console.error('error adding server', error);
                    }
                }));
            } catch (error) {
                this.serverError = 'Could not sign in to Plex or retrieve servers.';
                console.error('error signing in to Plex', error);
            } finally {
                this.addingServer = '';
                this.isProcessing = false;
                await this.refreshServerList();
            }
        },
        async updateSettings(settings) { this.settings = await this.dizquetv.updatePlexSettings(settings); },
        async resetSettings(settings) { this.settings = await this.dizquetv.resetPlexSettings(settings); },
        showDelete() {
            this.editor.showDelete = true;
            const marker = Date.now();
            this.editor.deleteTime = marker;
            setTimeout(() => { if (this.editor.deleteTime === marker) this.editor.showDelete = false; }, 30000);
        },
        async savePlexServer() {
            this.editor.loading = true;
            try {
                await this.dizquetv.updatePlexServer(this.editor.server);
                this.editor.modified = false;
                this.editor.success = 'The server was updated.';
                this.editor.changesSaved = true;
                this.editor.error = '';
            } catch (error) {
                this.editor.error = 'There was an error updating the server';
                this.editor.success = '';
                console.error(this.editor.error, error);
            } finally { this.editor.loading = false; }
        },
        async deletePlexServer() {
            try {
                const report = await this.dizquetv.removePlexServer(this.editor.server.name);
                this.editor.channelReport = report.sort((a, b) => b.destroyedPrograms - a.destroyedPrograms || a.channelNumber - b.channelNumber);
                this.editor.success = 'The server was deleted.';
                this.editor.error = '';
                this.editor.modified = false;
                this.editor.changesSaved = true;
            } catch (_) {
                this.editor.error = 'There was an error deleting the server.';
                this.editor.success = '';
            }
        },
        async finishEditor() {
            const changed = this.editor.changesSaved;
            this.editor.visible = false;
            if (changed) await this.refreshServerList();
        }
    }
};
