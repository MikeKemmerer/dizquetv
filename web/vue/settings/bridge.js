const { createApp, h, ref, onMounted, onBeforeUnmount } = require('vue');
const defaultResolutionOptions = require('../../services/resolution-options')();
const AppearanceSettings = require('./appearance');
const components = {
    PlexSettings: require('./plex-settings'),
    FfmpegSettings: require('./ffmpeg-settings'),
    XmltvSettings: require('./xmltv-settings'),
    HdhrSettings: require('./hdhr-settings')
};

function createSettingsPage(options = {}) {
    const {
        dizquetv,
        plex,
        resolutionOptions,
        getResolutionOptions,
        translate,
        i18next,
        initialTab = 'xmltv'
    } = options;
    if (!dizquetv) throw new TypeError('createSettingsPage requires a dizquetv client');
    if (!plex) throw new TypeError('createSettingsPage requires a Plex client');
    const translateKey = typeof translate === 'function'
        ? translate
        : i18next && typeof i18next.t === 'function'
            ? key => i18next.t(key)
            : key => key;

    const readResolutionOptions = typeof getResolutionOptions === 'function'
        ? getResolutionOptions
        : typeof resolutionOptions === 'function'
            ? resolutionOptions
            : resolutionOptions && typeof resolutionOptions.get === 'function'
                ? () => resolutionOptions.get()
                : Array.isArray(resolutionOptions)
                    ? () => resolutionOptions
                    : () => defaultResolutionOptions.get();
    const tabs = [
        ['xmltv', 'XMLTV', components.XmltvSettings],
        ['ffmpeg', 'FFMPEG', components.FfmpegSettings],
        ['plex', 'Plex', components.PlexSettings],
        ['hdhr', 'HDHR', components.HdhrSettings],
        ['appearance', 'Appearance', AppearanceSettings]
    ];
    return {
        setup() {
            const selected = ref(tabs.some(tab => tab[0] === initialTab) ? initialTab : 'xmltv');
            const localeVersion = ref(0);
            const localeListener = () => { localeVersion.value += 1; };
            const translateLabel = key => { localeVersion.value; return translateKey(key); };
            onMounted(() => {
                if (i18next && typeof i18next.on === 'function' && typeof i18next.off === 'function') {
                    i18next.on('initialized', localeListener);
                    i18next.on('languageChanged', localeListener);
                }
            });
            onBeforeUnmount(() => {
                if (i18next && typeof i18next.off === 'function') {
                    i18next.off('initialized', localeListener);
                    i18next.off('languageChanged', localeListener);
                }
            });
            return () => {
                const active = tabs.find(tab => tab[0] === selected.value);
                return h('div', { class: 'container settings-route' }, [
                    h('ul', { class: 'nav nav-tabs' }, tabs.map(([id, label]) =>
                        h('li', { class: 'nav-item', key: id }, [
                            h('button', {
                                type: 'button',
                                class: ['nav-link', 'btn', 'btn-link', { active: selected.value === id }],
                                onClick: () => { selected.value = id; }
                            }, label)
                        ])
                    )),
                    active ? h(active[2], {
                        key: active[0],
                        dizquetv,
                        plex,
                        t: translateLabel,
                        getResolutionOptions: readResolutionOptions
                    }) : null
                ]);
            };
        }
    };
}

function mountSettingsPage(target, options) {
    if (!target) throw new TypeError('mountSettingsPage requires a mount target');
    const app = createApp(createSettingsPage(options));
    app.mount(target);
    return app;
}

module.exports = { createSettingsPage, mountSettingsPage };
