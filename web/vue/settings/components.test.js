const assert = require('assert');
const vue = require('vue');
const originalDocument = global.Document;
const originalShadowRoot = global.ShadowRoot;
global.Document = class Document {};
global.ShadowRoot = class ShadowRoot {};
const {
    PlexSettings, FfmpegSettings, XmltvSettings, HdhrSettings,
    createSettingsPage, mountSettingsPage
} = require('./index');

function node(type, text = '') {
    return {
        type,
        text,
        children: [],
        parent: null,
        props: {},
        options: [],
        addEventListener() {},
        removeEventListener() {},
        getRootNode() { return this; }
    };
}

const renderer = vue.createRenderer({
    createElement: type => node(type),
    createText: text => node('#text', text),
    createComment: text => node('#comment', text),
    setText: (item, text) => { item.text = text; },
    setElementText: (item, text) => { item.text = text; item.children = []; },
    parentNode: item => item.parent,
    nextSibling: item => {
        if (!item.parent) return null;
        const siblings = item.parent.children;
        return siblings[siblings.indexOf(item) + 1] || null;
    },
    insert: (item, parent, anchor) => {
        if (item.parent) {
            const siblings = item.parent.children;
            siblings.splice(siblings.indexOf(item), 1);
        }
        item.parent = parent;
        const index = anchor ? parent.children.indexOf(anchor) : -1;
        parent.children.splice(index < 0 ? parent.children.length : index, 0, item);
    },
    remove: item => {
        if (item.parent) item.parent.children.splice(item.parent.children.indexOf(item), 1);
        item.parent = null;
    },
    patchProp: (item, key, oldValue, value) => { item.props[key] = value; }
});

function findNode(item, predicate) {
    if (predicate(item)) return item;
    for (const child of item.children) {
        const match = findNode(child, predicate);
        if (match) return match;
    }
    return null;
}

async function run() {
    assert.deepStrictEqual(
        Object.keys(require('./index')).sort(),
        ['FfmpegSettings', 'HdhrSettings', 'PlexSettings', 'XmltvSettings', 'createSettingsPage', 'mountSettingsPage'].sort()
    );
    assert.throws(() => createSettingsPage(), /requires a dizquetv client/);
    assert.throws(() => mountSettingsPage(null, {}), /requires a mount target/);

    const updated = { ok: true };
    const apiCalls = [];
    const settingsApi = {
        getXmltvSettings: async () => ({ file: '/fixture.xml', cache: 24, refresh: 12 }),
        getFfmpegSettings: async () => ({ enableFFMPEGTranscoding: true }),
        getHdhrSettings: async () => ({ tunerCount: 2 }),
        getPlexSettings: async () => ({ streamPath: 'plex' }),
        updateFfmpegSettings: async value => { apiCalls.push(['ffmpeg-update', value]); return updated; },
        resetFfmpegSettings: async value => { apiCalls.push(['ffmpeg-reset', value]); return updated; },
        updateXmltvSettings: async value => { apiCalls.push(['xmltv-update', value]); return updated; },
        resetXmltvSettings: async value => { apiCalls.push(['xmltv-reset', value]); return updated; },
        updateHdhrSettings: async value => { apiCalls.push(['hdhr-update', value]); return updated; },
        resetHdhrSettings: async value => { apiCalls.push(['hdhr-reset', value]); return updated; },
        getPlexServers: async () => [],
        checkExistingPlexServer: async () => ({ status: 1 }),
        addPlexServer: async value => { apiCalls.push(['plex-add', value]); },
        updatePlexSettings: async value => value,
        resetPlexSettings: async value => value
    };

    const localeListeners = {};
    let localePrefix = 'translated';
    const localeEvents = {
        on: (event, callback) => { localeListeners[event] = callback; },
        off: (event, callback) => {
            if (localeListeners[event] === callback) delete localeListeners[event];
        },
        t: key => `${localePrefix}:${key}`
    };
    let resolutionOptionsRead = false;
    const mountTarget = node('root');
    const settingsApp = renderer.createApp(createSettingsPage({
        dizquetv: settingsApi,
        plex: { check: async () => 1 },
        initialTab: 'unknown',
        getResolutionOptions: () => {
            resolutionOptionsRead = true;
            return [{ id: 'fixture', description: 'Fixture' }];
        },
        i18next: localeEvents
    }));
    settingsApp.mount(mountTarget);
    assert(findNode(mountTarget, item => item.type === 'button' && item.text === 'XMLTV'));
    assert(findNode(mountTarget, item => item.type === '#text' && item.text.trim() === 'translated:settings_xmltv.title'));
    assert.strictEqual(typeof localeListeners.languageChanged, 'function');
    localePrefix = 'updated';
    localeListeners.languageChanged();
    await vue.nextTick();
    assert(findNode(mountTarget, item => item.type === '#text' && item.text.trim() === 'updated:settings_xmltv.title'));
    findNode(mountTarget, item => item.type === 'button' && item.text === 'FFMPEG').props.onClick();
    await vue.nextTick();
    await Promise.resolve();
    await vue.nextTick();
    assert(findNode(mountTarget, item => item.type === '#text' && item.text.trim() === 'FFMPEG Settings'));
    assert.strictEqual(resolutionOptionsRead, true);
    assert(findNode(mountTarget, item => item.type === 'option' && item.text === 'Fixture'));
    assert.strictEqual(apiCalls.some(call => call[0] === 'ffmpeg-update'), false);
    settingsApp.unmount();
    assert.deepStrictEqual(localeListeners, {});
    if (typeof originalDocument === 'undefined') delete global.Document;
    else global.Document = originalDocument;
    if (typeof originalShadowRoot === 'undefined') delete global.ShadowRoot;
    else global.ShadowRoot = originalShadowRoot;

    const ffmpegSettings = { enableFFMPEGTranscoding: false };
    const legacyResolutions = require('../../services/resolution-options')().get();
    assert.deepStrictEqual(FfmpegSettings.props.getResolutionOptions.default(), legacyResolutions);
    const ffmpeg = { dizquetv: settingsApi, settings: ffmpegSettings, settingsError: '' };
    assert.strictEqual(FfmpegSettings.methods.isTranscodingNotNeeded.call(ffmpeg), true);
    ffmpeg.settings.enableFFMPEGTranscoding = true;
    assert.strictEqual(FfmpegSettings.methods.isTranscodingNotNeeded.call(ffmpeg), false);
    await FfmpegSettings.methods.updateSettings.call(ffmpeg, ffmpegSettings);
    assert.strictEqual(ffmpeg.settings, updated);
    await FfmpegSettings.methods.resetSettings.call(ffmpeg, ffmpegSettings);

    const rejectedFfmpeg = {
        dizquetv: { updateFfmpegSettings: async () => { throw { data: 'invalid codec' }; } },
        settingsError: ''
    };
    await FfmpegSettings.methods.updateSettings.call(rejectedFfmpeg, {});
    assert.strictEqual(rejectedFfmpeg.settingsError, 'invalid codec');

    const xmltv = { dizquetv: settingsApi, settings: {} };
    await XmltvSettings.methods.updateSettings.call(xmltv, { cache: 24 });
    await XmltvSettings.methods.resetSettings.call(xmltv, { cache: 24 });
    assert.strictEqual(xmltv.settings, updated);

    const hdhr = { dizquetv: settingsApi, settings: {}, error: null, errorTimeout: null };
    await HdhrSettings.methods.updateSettings.call(hdhr, { tunerCount: 0 });
    assert.strictEqual(hdhr.error.tunerCount, 'Tuner count must be greater than 0.');
    await HdhrSettings.methods.updateSettings.call(hdhr, { tunerCount: '' });
    assert.strictEqual(hdhr.error.tunerCount, 'Please enter a valid number of tuners.');
    await HdhrSettings.methods.resetSettings.call(hdhr, {});
    clearTimeout(hdhr.errorTimeout);
    assert.strictEqual(hdhr.settings, updated);

    const plex = {
        dizquetv: settingsApi,
        plex: { login: async () => ({ servers: [{ name: 'Test server', accessToken: '', connections: [{ local: true, uri: 'fixture-uri' }] }] }) },
        servers: [], serversPending: false, serverError: '', isProcessing: false, addingServer: '',
        findGoodConnection: async () => { throw new Error('no reachable candidate'); },
        refreshServerList: async () => {},
        t: key => key
    };
    await PlexSettings.methods.addPlexServer.call(plex);
    const added = apiCalls.find(call => call[0] === 'plex-add')[1];
    assert.deepStrictEqual(added, {
        name: 'Test server', uri: 'fixture-uri', accessToken: '',
        arGuide: false, arChannels: false
    });
    assert.strictEqual(plex.isProcessing, false);

    const checks = [];
    const checkedPlex = {
        plex: { check: async server => { checks.push(['ui', server.uri]); return server.uri === 'local' ? -1 : 1; } },
        dizquetv: {
            checkNewPlexServer: async server => { checks.push(['backend', server.uri]); return { status: 1 }; }
        }
    };
    await assert.rejects(PlexSettings.methods.findGoodConnection.call(checkedPlex, { name: 'Test server', accessToken: '' }, [{ uri: 'local' }]));
    const found = await PlexSettings.methods.findGoodConnection.call(checkedPlex, { name: 'Test server', accessToken: '' }, [{ uri: 'remote' }]);
    assert.strictEqual(found.uri, 'remote');
    assert.deepStrictEqual(checks, [['ui', 'local'], ['ui', 'remote'], ['backend', 'remote']]);

    const statusServer = { name: 'Test server', uiPending: 10, backendPending: 10, uiStatus: 0, backendStatus: 0 };
    const statusContext = {
        plex: { check: async () => 1 },
        dizquetv: { checkExistingPlexServer: async () => ({ status: -1 }) }
    };
    await PlexSettings.methods.refreshUIStatus.call(statusContext, statusServer, 10);
    await PlexSettings.methods.refreshBackendStatus.call(statusContext, statusServer, 10);
    assert.strictEqual(statusServer.uiStatus, 1);
    assert.strictEqual(statusServer.backendStatus, -1);

    const setNumberInput = require('./number-input');
    for (const component of [FfmpegSettings, XmltvSettings, HdhrSettings]) {
        assert.strictEqual(component.methods.setNumberInput, setNumberInput);
    }
    const numbers = {};
    for (const [value, validity, expected] of [
        ['', {}, null], ['0', {}, 0], ['-1.5', {}, -1.5],
        ['', { badInput: true }, undefined], ['', { typeMismatch: true }, undefined]
    ]) {
        setNumberInput(numbers, 'value', { target: { value, validity } });
        assert.strictEqual(numbers.value, expected);
    }
    assert.deepStrictEqual(JSON.parse(JSON.stringify(numbers)), {});
    setNumberInput(numbers, 'value', { target: { value: '', validity: {} } });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(numbers)), { value: null });
    for (const component of [FfmpegSettings, XmltvSettings, HdhrSettings]) {
        const numericInputs = component.template.match(/<input type="number"[^>]+>/g) || [];
        assert.ok(numericInputs.length);
        assert.ok(numericInputs.every(input => input.includes('@input="setNumberInput(')));
    }

    const pending = { name: 'Test server', uiPending: 10, backendPending: 10, uiStatus: 0, backendStatus: 0 };
    const rejectedStatus = {
        plex: { check: async () => { throw new Error('fixture'); } },
        dizquetv: { checkExistingPlexServer: async () => { throw new Error('fixture'); } }
    };
    await PlexSettings.methods.refreshUIStatus.call(rejectedStatus, pending, 10);
    await PlexSettings.methods.refreshBackendStatus.call(rejectedStatus, pending, 10);
    assert.strictEqual(pending.uiStatus, 0);
    assert.strictEqual(pending.backendStatus, 0);
    const warning = { servers: [pending], statusRefreshTick: 0 };
    assert.strictEqual(PlexSettings.methods.isAnyUIBad.call(warning), true);
    assert.strictEqual(PlexSettings.methods.isAnyBackendBad.call(warning), true);

    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    let timeoutCallback;
    let timeoutDelay;
    let timeoutCleared = false;
    try {
        global.setTimeout = (callback, delay) => { timeoutCallback = callback; timeoutDelay = delay; return 123; };
        global.clearTimeout = id => { if (id === 123) timeoutCleared = true; };
        const timeoutPromise = PlexSettings.methods.findGoodConnection.call(
            { plex: { check: () => new Promise(() => {}) }, dizquetv: {} },
            { name: 'Test server', accessToken: '' }, [{ uri: 'fixture-uri' }]
        );
        assert.strictEqual(timeoutDelay, 60000);
        timeoutCallback();
        await assert.rejects(timeoutPromise);
        assert.strictEqual(timeoutCleared, true);
    } finally {
        global.setTimeout = originalSetTimeout;
        global.clearTimeout = originalClearTimeout;
    }

    const failedLogin = {
        plex: { login: async () => { throw new Error('fixture'); } },
        refreshServerList: async () => { failedLogin.refreshed = true; },
        isProcessing: false, serversPending: false, serverError: '', addingServer: ''
    };
    const originalError = console.error;
    try {
        console.error = () => {};
        await PlexSettings.methods.addPlexServer.call(failedLogin);
    } finally { console.error = originalError; }
    assert.strictEqual(failedLogin.isProcessing, false);
    assert.strictEqual(failedLogin.refreshed, true);
    assert.ok(failedLogin.serverError);

    const failedEditor = {
        editor: { server: { name: 'Test server' }, loading: false, modified: true, success: '', error: '', changesSaved: false },
        dizquetv: {
            updatePlexServer: async () => { throw new Error('fixture'); },
            removePlexServer: async () => { throw new Error('fixture'); }
        }
    };
    try {
        console.error = () => {};
        await PlexSettings.methods.savePlexServer.call(failedEditor);
    } finally { console.error = originalError; }
    assert.strictEqual(failedEditor.editor.loading, false);
    assert.strictEqual(failedEditor.editor.modified, true);
    assert.strictEqual(failedEditor.editor.error, 'There was an error updating the server');
    await PlexSettings.methods.deletePlexServer.call(failedEditor);
    assert.strictEqual(failedEditor.editor.error, 'There was an error deleting the server.');
    assert.strictEqual(failedEditor.editor.changesSaved, false);

    const rejectedAxiosFfmpeg = {
        dizquetv: { updateFfmpegSettings: async () => { throw { response: { data: 'invalid path' } }; } },
        settingsError: ''
    };
    await FfmpegSettings.methods.updateSettings.call(rejectedAxiosFfmpeg, {});
    assert.strictEqual(rejectedAxiosFfmpeg.settingsError, 'invalid path');

    const allTemplateText = [PlexSettings, FfmpegSettings, XmltvSettings, HdhrSettings].map(c => c.template).join('\n');
    for (const property of [
        'videoCodecs', 'audioCodecs', 'pathReplace', 'pathReplaceWith', 'enableSubtitles',
        'ffmpegPath', 'concatMuxDelay', 'normalizeAudio', 'disableChannelOverlay',
        'enableImageCache', 'autoDiscovery', 'tunerCount'
    ]) assert.ok(allTemplateText.includes(property), `settings template includes ${property}`);

    console.log('Vue settings component tests passed.');
}

run().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
