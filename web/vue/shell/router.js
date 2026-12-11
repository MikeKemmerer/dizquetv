const ROUTES = Object.freeze(['/guide', '/channels', '/library', '/player', '/browser-tv', '/settings', '/version', '/filler', '/custom-shows'])

function parseHash(hash) {
    const match = /^#!(\/[^?#]*)(?:\?[^#]*)?(?:#(.*))?$/.exec(hash || '')
    const path = match && match[1].replace(/\/+$/, '')
    if (!match || !ROUTES.includes(path)) return { path: '/guide', anchor: '', redirect: true }
    return { path, anchor: match[2] || '', redirect: false }
}

function createRouter(browserWindow, onChange) {
    let acceptedHash
    let generation = 0
    function sync() {
        const request = ++generation
        const route = parseHash(browserWindow.location.hash)
        if (route.redirect) {
            browserWindow.location.replace('#!/guide')
        }
        const hash = browserWindow.location.hash
        const proceed = () => {
            if (request !== generation) return
            acceptedHash = hash
            onChange(route)
        }
        if (acceptedHash !== undefined && hash !== acceptedHash &&
            browserWindow.dispatchEvent && typeof CustomEvent !== 'undefined') {
            const event = new CustomEvent('dizquetv-before-navigate', {
                cancelable: true, detail: {
                    proceed, cancel: () => browserWindow.location.replace(acceptedHash),
                },
            })
            if (!browserWindow.dispatchEvent(event)) return
        }
        proceed()
    }
    browserWindow.addEventListener('hashchange', sync)
    sync()
    return { sync, dispose: () => { generation++; browserWindow.removeEventListener('hashchange', sync) } }
}

module.exports = { ROUTES, parseHash, createRouter }
