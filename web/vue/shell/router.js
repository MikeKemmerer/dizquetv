const ROUTES = Object.freeze(['/guide', '/channels', '/library', '/player', '/settings', '/version', '/filler', '/custom-shows'])

function parseHash(hash) {
    const match = /^#!(\/[^?#]*)(?:\?[^#]*)?(?:#(.*))?$/.exec(hash || '')
    const path = match && match[1].replace(/\/+$/, '')
    if (!match || !ROUTES.includes(path)) return { path: '/guide', anchor: '', redirect: true }
    return { path, anchor: match[2] || '', redirect: false }
}

function createRouter(browserWindow, onChange) {
    function sync() {
        const route = parseHash(browserWindow.location.hash)
        if (route.redirect) {
            browserWindow.location.replace('#!/guide')
        }
        onChange(route)
    }
    browserWindow.addEventListener('hashchange', sync)
    sync()
    return { sync, dispose: () => browserWindow.removeEventListener('hashchange', sync) }
}

module.exports = { ROUTES, parseHash, createRouter }
