const { createApp, h, ref, onMounted, onBeforeUnmount } = require('vue');
const components = require('./index');

function createSettingsPage({ dizquetv, plex, resolutionOptions, translate, i18next, initialTab }) {
    const tabs = [
        ['xmltv', 'XMLTV', components.XmltvSettings],
        ['ffmpeg', 'FFMPEG', components.FfmpegSettings],
        ['plex', 'Plex', components.PlexSettings],
        ['hdhr', 'HDHR', components.HdhrSettings]
    ];
    return {
        setup() {
            const selected = ref(initialTab || 'xmltv');
            const localeVersion = ref(0);
            const localeListener = () => { localeVersion.value += 1; };
            const translateLabel = key => { localeVersion.value; return translate(key); };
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
                return h('div', { class: 'container' }, [
                    h('ul', { class: 'nav nav-tabs' }, tabs.map(([id, label]) =>
                        h('li', { class: 'nav-item', key: id }, [
                            h('button', {
                                type: 'button',
                                class: ['nav-link', 'btn', 'btn-link', { active: selected.value === id }],
                                onClick: () => { selected.value = id; }
                            }, label)
                        ])
                    )),
                    h('br'),
                    active ? h(active[2], {
                        key: active[0],
                        dizquetv,
                        plex,
                        t: translateLabel,
                        getResolutionOptions: () => resolutionOptions.get()
                    }) : null
                ]);
            };
        }
    };
}

function settingsDirective(dizquetv, plex, resolutionOptions, $location) {
    return {
        restrict: 'E',
        link(scope, element) {
            const app = createApp(createSettingsPage({
                dizquetv,
                plex,
                resolutionOptions,
                initialTab: $location.hash(),
                i18next: window.i18next,
                translate: key => window.i18next.t(key)
            }));
            app.mount(element[0]);
            scope.$on('$destroy', () => app.unmount());
        }
    };
}

module.exports = { createSettingsPage, settingsDirective };
