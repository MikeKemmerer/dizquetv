const MAX_DRAFT_BYTES = 50 * 1024 * 1024
const MAX_TOTAL_BYTES = 200 * 1024 * 1024
const ARTWORK = /^(?:icon|episodeIcon|seasonIcon|showIcon)$/
const CREDENTIAL = /^(?:token|access_?token|x-plex-token|password|secret|authorization|cookie|api_?key)$/i

function encodeDraft(value) {
    const text = JSON.stringify(value, function(key, item) {
        if (CREDENTIAL.test(key) &&
            item != null && item !== '') throw new Error('This draft contains credentials and cannot be stored safely.')
        if (typeof item === 'string' && /^https?:\/\//i.test(item)) {
            const url = new URL(item)
            if (url.username || url.password) throw new Error('A credentialed media URL prevents safe draft storage.')
            const credentials = [...url.searchParams.keys()].filter(name => CREDENTIAL.test(name))
            if (credentials.length) {
                if (!ARTWORK.test(key) || typeof this.serverKey !== 'string' ||
                    credentials.some(name => name.toLowerCase() !== 'x-plex-token')) {
                    throw new Error('A credentialed media URL prevents safe draft storage.')
                }
                for (const name of credentials) url.searchParams.delete(name)
                return { __dizquetvPlexArtwork: { serverKey: this.serverKey, url: url.href } }
            }
        }
        return item
    })
    const bytes = new Blob([text]).size
    if (bytes > MAX_DRAFT_BYTES) throw new Error('This draft exceeds the 50 MiB browser draft limit.')
    return { value: JSON.parse(text), bytes }
}

function decodeDraft(value, servers = []) {
    return JSON.parse(JSON.stringify(value), function(key, item) {
        if (!item || !item.__dizquetvPlexArtwork) return item
        if (!ARTWORK.test(key)) throw new Error('Invalid artwork reference in browser draft.')
        const reference = item.__dizquetvPlexArtwork
        const matches = servers.filter(server => server.name === reference.serverKey && server.accessToken)
        if (matches.length !== 1) {
            const error = new Error('Authorize the draft artwork source before recovering this draft.')
            error.code = 'DRAFT_PLEX_AUTH_REQUIRED'
            throw error
        }
        const source = new URL(matches[0].uri)
        const url = new URL(reference.url)
        if (url.origin !== source.origin || url.username || url.password ||
            !(url.pathname === source.pathname || url.pathname.startsWith(source.pathname.replace(/\/$/, '') + '/')) ||
            [...url.searchParams.keys()].some(name => CREDENTIAL.test(name))) {
            throw new Error('The saved artwork reference does not match the authorized Plex source.')
        }
        url.searchParams.set('X-Plex-Token', matches[0].accessToken)
        return url.href
    })
}

const request = operation => new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result)
    operation.onerror = () => reject(operation.error)
})

async function openDraftStore(indexedDB = globalThis.indexedDB) {
    if (!indexedDB) throw new Error('Browser draft storage is unavailable.')
    const opening = indexedDB.open('dizquetv-channel-drafts', 1)
    opening.onupgradeneeded = () => {
        opening.result.createObjectStore('drafts', { keyPath: 'key' })
        opening.result.createObjectStore('metadata', { keyPath: 'key' })
    }
    const db = await new Promise((resolve, reject) => {
        let blocked = false
        opening.onsuccess = () => { if (blocked) opening.result.close(); else resolve(opening.result) }
        opening.onerror = () => reject(opening.error || new Error('Unable to open browser draft storage.'))
        opening.onblocked = () => {
            blocked = true
            reject(new Error('Close other dizqueTV tabs to enable browser draft storage.'))
        }
    })
    db.onversionchange = () => db.close()
    async function transaction(mode, action) {
        const tx = db.transaction(['drafts', 'metadata'], mode)
        const complete = new Promise((resolve, reject) => {
            tx.oncomplete = resolve
            tx.onabort = tx.onerror = () => reject(tx.error || new Error('Browser draft storage failed.'))
        })
        // Attach a rejection handler before issuing requests that can abort.
        complete.catch(() => {})
        try {
            const result = await action(tx.objectStore('drafts'), tx.objectStore('metadata'))
            await complete
            return result
        } catch (error) {
            try { tx.abort() } catch (_) {}
            await complete.catch(() => {})
            throw error
        }
    }
    return {
        close: () => db.close(),
        list: (instance, channel) => transaction('readonly', async (_, metadata) =>
            (await request(metadata.getAll())).filter(item => item.instance === instance && item.channel === channel)
                .sort((a, b) => b.updatedAt - a.updatedAt)),
        get: key => transaction('readonly', drafts => request(drafts.get(key))),
        put: (record, value) => transaction('readwrite', async (drafts, metadata) => {
            const encoded = encodeDraft(value)
            const all = await request(metadata.getAll())
            const total = all.filter(item => item.key !== record.key).reduce((sum, item) => sum + item.bytes, 0)
            if (total + encoded.bytes > MAX_TOTAL_BYTES) throw new Error('Browser draft storage is full. Export or explicitly discard older drafts.')
            const meta = { ...record, bytes: encoded.bytes, updatedAt: Date.now(), schema: 1 }
            await request(drafts.put({ ...meta, value: encoded.value }))
            await request(metadata.put(meta))
            return meta
        }),
        remove: (key, updatedAt) => transaction('readwrite', async (drafts, metadata) => {
            const item = await request(metadata.get(key))
            if (item && (updatedAt == null || item.updatedAt === updatedAt)) {
                await request(drafts.delete(key)); await request(metadata.delete(key))
            }
        }),
    }
}

module.exports = { openDraftStore, encodeDraft, decodeDraft }
