const { createApp, h, onMounted, onBeforeUnmount, ref } = require('vue')
const i18next = require('i18next')
const backend = require('i18next-http-backend')
const { createClients } = require('./client')
const { createRouter, parseHash } = require('./router')
const { Player, Library, Guide } = require('../routes')
const DefaultChannels = require('../channels')
const { FillerRoute, CustomShowsRoute } = require('../collections')
const { createSettingsPage } = require('../settings')
const PlexLibrary = require('../plex-library')
const children = require('../channel-children')
const schedules = require('../schedules')
const Version = require('./version')
const DefaultNotifications = require('../notifications')

function initI18n(instance = i18next) {
    if (instance.isInitialized) return Promise.resolve(instance)
    instance.use(backend)
    return new Promise(resolve => instance.init({
        lng: 'en', fallbackLng: 'en', preload: ['en'],
        ns: ['main'], defaultNS: ['main'], initImmediate: false,
        backend: { loadPath: '/locales/{{lng}}/{{ns}}.json' },
        useCookie: false, useLocalStorage: false
    }, () => resolve(instance)))
}

function createChildComponents(clients) {
    return {
        ...children,
        timeSlotsScheduleEditor: schedules.TimeSlotsScheduleEditor,
        randomSlotsScheduleEditor: schedules.RandomSlotsScheduleEditor,
        plexLibrary: {
            inheritAttrs: false,
            render() { return h(PlexLibrary, { ...this.$attrs, plex: clients.plex, dizquetv: clients.dizquetv, commonProgramTools: clients.commonProgramTools }) }
        }
    }
}

function createShell(options) {
    const {
        window: browserWindow, clients, i18next: translations,
        Channels = DefaultChannels, Notifications = DefaultNotifications
    } = options
    const t = key => translations.t(key)
    const childComponents = createChildComponents(clients)
    const settings = {}
    function settingsPage(anchor) {
        const tab = ['xmltv', 'ffmpeg', 'plex', 'hdhr'].includes(anchor) ? anchor : 'xmltv'
        if (!settings[tab]) settings[tab] = createSettingsPage({
            ...clients, translate: t, i18next: translations, initialTab: tab
        })
        return settings[tab]
    }
    function collection(Component) {
        return h(Component, clients, {
            'plex-browser': slot => h(PlexLibrary, {
                plex: slot.plex, dizquetv: slot.dizquetv,
                commonProgramTools: slot.commonProgramTools,
                visible: slot.visible, height: slot.height,
                positionChoice: slot.positionChoice, limit: slot.limit,
                onFinish: slot.onFinish, 'onUpdate:visible': slot.onVisibilityChange
            })
        })
    }
    return {
        name: 'DizquetvShell',
        setup() {
            const route = ref(parseHash(browserWindow.location.hash))
            const localeVersion = ref(0)
            const instance = ref(null)
            const localeChanged = () => { localeVersion.value++ }
            let router
            onMounted(() => {
                if (clients.dizquetv && clients.dizquetv.getInstanceInfo) {
                    clients.dizquetv.getInstanceInfo().then(value => {
                        if (value && typeof value.id === 'string') instance.value = value
                    }, () => {})
                }
                router = createRouter(browserWindow, next => { route.value = next })
                if (translations.on) {
                    translations.on('initialized', localeChanged)
                    translations.on('languageChanged', localeChanged)
                }
            })
            onBeforeUnmount(() => {
                if (router) router.dispose()
                if (translations.off) {
                    translations.off('initialized', localeChanged)
                    translations.off('languageChanged', localeChanged)
                }
            })
            return () => {
                localeVersion.value
                let page
                switch (route.value.path) {
                case '/guide': page = h(Guide, { dizquetv: clients.dizquetv }); break
                case '/channels':
                    page = Channels ? h(Channels, { ...clients, childComponents }) :
                        h('div', { class: 'alert alert-danger', role: 'alert' }, 'Channels route is not installed.')
                    break
                case '/library': page = h(Library, { dizquetv: clients.dizquetv }); break
                case '/browser-tv': return h(Player, { key: 'browser-tv', dizquetv: clients.dizquetv, dedicated: true })
                case '/player': page = h(Player, { dizquetv: clients.dizquetv }); break
                case '/settings': page = h(settingsPage(route.value.anchor), { key: route.value.anchor }); break
                case '/version': page = h(Version, { dizquetv: clients.dizquetv }); break
                case '/filler': page = collection(FillerRoute); break
                case '/custom-shows': page = collection(CustomShowsRoute); break
                default: page = h('div', { class: 'alert alert-danger', role: 'alert' }, 'Unknown route.')
                }
                const menu = ['guide', 'channels', 'library', 'player', 'browser-tv', 'settings', 'version']
                return h('div', { class: 'container-fluid app-shell' }, [
                    h('header', { class: 'app-header page-heading' }, [
                        h('h1', [
                            h('a', { href: '#!/guide' }, [h('img', { id: 'dizquetv-logo', src: 'images/dizquetv.png', alt: 'logo' })]),
                            ' dizqueTV'
                        ]),
                        instance.value ? h('span', { class: 'instance-identity' },
                            `${instance.value.name} | ${instance.value.version} | ${instance.value.id.slice(0, 8)}`) : null,
                        h('div', { class: 'action-group community-links' }, [
                            ...[
                                ['https://github.com/MikeKemmerer/dizquetv', 'Git Repository', 'fab fa-github text-sm'],
                                ['https://www.reddit.com/r/dizqueTV', 'Subreddit', 'fab fa-reddit']
                            ].map(([href, title, icon]) =>
                                h('a', { href, title, 'aria-label': title }, [h('span', { class: icon, 'aria-hidden': 'true' })]))
                        ])
                    ]),
                    h('nav', { class: 'app-navigation', 'aria-label': 'Main navigation' }, [
                        h('div', { class: 'action-group app-menu' }, menu.map(id =>
                            h('a', {
                                href: `#!/${id}`,
                                'aria-current': route.value.path === `/${id}` ? 'page' : null
                            }, id === 'browser-tv' ? 'Browser TV' : t(`topMenu.${id}`))
                        )),
                        h('div', { class: 'action-group' }, [
                            h('a', { href: '/api/xmltv.xml' }, ['XMLTV ', h('span', { class: 'far fa-file-code', 'aria-hidden': 'true' })]),
                            h('a', { href: '/api/channels.m3u' }, ['M3U ', h('span', { class: 'far fa-file-video', 'aria-hidden': 'true' })])
                        ])
                    ]),
                    page,
                    Notifications ? h(Notifications, { dizquetv: clients.dizquetv }) :
                        h('div', { class: 'alert alert-warning', role: 'status' }, 'Event notifications are not installed.')
                ])
            }
        }
    }
}

async function mountShell(target, options = {}) {
    const browserWindow = options.window || window
    const translations = options.i18next || i18next
    browserWindow.i18next = translations
    await initI18n(translations)
    const clients = options.clients || createClients({ ...options, window: browserWindow })
    const app = (options.createApp || createApp)(createShell({
        window: browserWindow, clients, i18next: translations,
        Channels: options.Channels || DefaultChannels, Notifications: options.Notifications || DefaultNotifications
    }))
    app.mount(target)
    return app
}

module.exports = { createShell, mountShell, initI18n, createClients, createChildComponents }
