const { h, ref, onMounted, onUnmounted, watch, nextTick, useId } = require('vue')
const { followConfig } = require('../channel/source-editor')

const playable = (item) => ['movie', 'episode', 'track'].includes(item.type)
const clone = (item) => JSON.parse(JSON.stringify(item))

function displayTitle(item) {
    let prefix = ''
    if (item.type === 'episode') {
        prefix = item.showTitle + ' - '
        if (item.season !== undefined) prefix += 'S' + String(item.season).padStart(2, '0')
        if (item.episode !== undefined) prefix += 'E' + String(item.episode).padStart(2, '0')
    }
    return (prefix ? prefix + ' - ' : '') + item.title +
        (item.type !== 'episode' && item.year !== undefined ? ' (' + JSON.stringify(item.year) + ')' : '')
}

module.exports = {
    name: 'PlexLibrary',
    props: {
        plex: { type: Object, required: true },
        dizquetv: { type: Object, required: true },
        commonProgramTools: { type: Object, required: true },
        visible: { type: Boolean, default: false },
        height: { type: [Number, String], default: 300 },
        positionChoice: { type: Boolean, default: false },
        allowFollow: { type: Boolean, default: false },
        limit: { type: Number, default: 1000000000 }
    },
    emits: ['update:visible', 'finish'],
    setup(props, { emit }) {
        const dialog = ref(null), titleId = useId()
        const origins = ref([])
        const currentOrigin = ref(null)
        const libraries = ref([])
        const customShows = ref([])
        const noServers = ref(false)
        const displayImages = ref(false)
        const selection = ref([])
        const follows = ref([])
        const errors = ref([])
        const error = ref('')
        const pending = ref(0)
        const suggestion = ref('')
        const insertPoint = ref('end')
        const selectionList = ref(null)
        const dropIndex = ref(null)
        let glued = true
        let dragItem = null
        let sourceVersion = 0
        let sessionVersion = 0
        let disposed = false
        let initialized = false
        let initializing = false
        let sourceState = 'idle'
        let queue = Promise.resolve()
        let loads = new WeakMap()

        function failure(message) {
            errors.value.push(message)
        }

        async function refresh(origin) {
            if (!origin) return
            currentOrigin.value = origin
            const version = ++sourceVersion
            sourceState = 'loading'
            libraries.value = []
            customShows.value = []
            try {
                if (origin.type === 'plex') {
                    const lib = await props.plex.getLibrary(origin.server)
                    if (disposed || version !== sourceVersion) return
                    const playlists = await props.plex.getPlaylists(origin.server)
                    if (disposed || version !== sourceVersion) return
                    libraries.value = lib.slice()
                    if (playlists.length) {
                        libraries.value.push({ title: 'Playlists', key: '', nested: playlists.map((p) => ({ ...p, type: 'playlist' })) })
                    }
                    sourceState = 'ready'
                } else {
                    const shows = await props.dizquetv.getAllShowsInfo()
                    if (!disposed && version === sourceVersion) {
                        customShows.value = shows
                        sourceState = 'ready'
                    }
                }
            } catch (_) {
                if (!disposed && version === sourceVersion) {
                    sourceState = 'error'
                    failure('Unable to load source.')
                }
            }
        }

        async function open() {
            if (initialized) {
                if (currentOrigin.value && sourceState !== 'ready') refresh(currentOrigin.value)
                return
            }
            if (initializing) return
            initializing = true
            const version = sessionVersion
            try {
                const servers = await props.dizquetv.getPlexServers()
                if (disposed || version !== sessionVersion) return
                initialized = true
                if (!servers.length) {
                    noServers.value = true
                    return
                }
                origins.value = servers.map((server) => ({ type: 'plex', name: `Plex - ${server.name}`, server }))
                origins.value.push({ type: 'dizquetv', name: 'dizqueTV - Custom Shows' })
                await refresh(origins.value[0])
            } catch (_) {
                if (!disposed && version === sessionVersion) failure('Unable to load Plex servers.')
            } finally {
                if (!disposed && version === sessionVersion) initializing = false
            }
        }

        function scrollIfGlued() {
            if (glued && selectionList.value) selectionList.value.scrollTop = selectionList.value.scrollHeight
        }

        function resetSession() {
            sessionVersion++
            queue = Promise.resolve()
            pending.value = 0
            loads = new WeakMap()
            dragItem = null
            dropIndex.value = null
            selection.value = []
            follows.value = []
            error.value = ''
            suggestion.value = ''
        }

        watch([() => selection.value.length, selectionList], scrollIfGlued, { flush: 'post' })
        watch(() => props.visible, (visible) => {
            if (visible) open()
            else {
                if (dialog.value?.open) dialog.value.close()
                sourceVersion++
                initializing = false
                if (sourceState === 'loading') sourceState = 'idle'
                resetSession()
            }
        }, { flush: 'sync' })
        const showDialog = () => nextTick(() => {
            if (props.visible && dialog.value?.showModal && !dialog.value.open) dialog.value.showModal()
        })
        watch(() => props.visible, showDialog, { flush: 'post' })

        onMounted(() => {
            if (typeof window !== 'undefined') window.addEventListener('resize', scrollIfGlued)
            if (props.visible) open()
            showDialog()
        })
        onUnmounted(() => {
            disposed = true
            sourceVersion++
            sessionVersion++
            if (typeof window !== 'undefined') window.removeEventListener('resize', scrollIfGlued)
        })

        async function fill(item, server, isLibrary) {
            if (item.nested !== undefined) return item.nested
            const cache = loads
            const version = sessionVersion
            if (cache.has(item)) return cache.get(item)
            const promise = (async () => {
                const loadErrors = []
                try {
                    let nested = await props.plex.getNested(server, item, !!isLibrary, loadErrors)
                    if (disposed || version !== sessionVersion) return nested
                    if (item.type === 'collection' && item.collectionType === 'show') {
                        const flattened = []
                        for (const show of nested) {
                            const seasons = await props.plex.getNested(server, show, false, loadErrors)
                            if (disposed || version !== sessionVersion) return nested
                            flattened.push(...seasons.map((season) => ({ ...season, title: show.title + ' - ' + season.title })))
                        }
                        nested = flattened
                    }
                    item.nested = nested
                    return nested
                } finally {
                    if (!disposed && version === sessionVersion) errors.value.push(...loadErrors)
                }
            })()
            cache.set(item, promise)
            try { return await promise } finally { cache.delete(item) }
        }

        async function toggle(item, isLibrary) {
            if (item.collapse) { item.collapse = false; return }
            const origin = currentOrigin.value
            const version = sourceVersion
            const session = sessionVersion
            try {
                await fill(item, origin.server, isLibrary)
                if (!disposed && version === sourceVersion && session === sessionVersion) item.collapse = true
            } catch (_) {
                if (!disposed && version === sourceVersion && session === sessionVersion) failure('Unable to browse item: ' + item.title)
            }
        }

        function schedule(action) {
            const version = sessionVersion
            pending.value++
            queue = queue.then(async () => {
                if (!disposed && version === sessionVersion) await action(version)
            }).catch(() => {
                if (!disposed && version === sessionVersion) failure('Unable to add selected content.')
            }).finally(() => { if (!disposed && version === sessionVersion) pending.value-- })
        }

        function addItem(item, server, version) {
            if (disposed || version !== sessionVersion) return
            try {
                const { server: ignored, ...withoutServer } = item
                const copy = clone(withoutServer)
                copy.serverKey = server.name
                selection.value.push(copy)
            } catch (_) {
                failure('Unable to add item: ' + item.key + ' ' + item.title)
            }
        }

        async function addTree(item, server, version, isLibrary) {
            if (disposed || version !== sessionVersion) return
            if (playable(item) && !isLibrary) {
                addItem(item, server, version)
                return
            }
            const nested = await fill(item, server, isLibrary)
            for (const child of nested) {
                if (isLibrary && (child.type === 'collection' || child.type === 'genre')) continue
                await addTree(child, server, version, false)
            }
        }

        function select(item, isLibrary) {
            const server = currentOrigin.value.server
            schedule((version) => addTree(item, server, version, isLibrary))
        }

        function suggestLineup(category) {
            const origin = currentOrigin.value
            const versionAtStart = sourceVersion
            schedule(async session => {
                const limit = Math.min(12, props.limit - selection.value.length)
                if (limit <= 0) return
                const usable = () => !disposed && session === sessionVersion && versionAtStart === sourceVersion
                const toBrowse = [category], candidates = [], keys = new Set()
                let lookups = 0
                for (let cursor = 0; cursor < toBrowse.length && usable() && candidates.length < limit; cursor++) {
                    const item = toBrowse[cursor]
                    if (['movie', 'episode'].includes(item.type)) {
                        if (!keys.has(item.ratingKey) && Number.isFinite(item.duration) && item.duration > 0) {
                            keys.add(item.ratingKey)
                            candidates.push(item)
                        }
                    } else if (['genre', 'show', 'season'].includes(item.type) && lookups < 12) {
                        lookups++
                        const warnings = []
                        const nested = await props.plex.getNested(origin.server, item, false, warnings, 12)
                        if (item.type === 'season') {
                            const episode = nested.find(child => child.type === 'episode' && Number.isFinite(child.duration))
                            if (episode && !keys.has(episode.ratingKey)) {
                                candidates.push(episode)
                                keys.add(episode.ratingKey)
                            }
                        } else if (item.type === 'show') {
                            const season = nested.find(child => child.type === 'season')
                            if (season) toBrowse.splice(cursor + 1, 0, season)
                        } else toBrowse.push(...nested.slice(0, 12))
                    }
                }
                if (!usable()) return
                candidates.forEach(item => addItem(item, origin.server, session))
                suggestion.value = candidates.length
                    ? `Suggested ${candidates.length} clips from ${category.title.replace(/^Genre:\s*/, '')}. Review Selected Items before choosing Done.`
                    : 'No playable clips found in this category sample.'
            })
        }

        function addCustomShow(show) {
            schedule(async (version) => {
                const full = await props.dizquetv.getShow(show.id)
                if (disposed || version !== sessionVersion) return
                full.content.forEach((program, index) => {
                    const item = clone(program)
                    item.customShowId = full.id
                    item.customShowName = full.name
                    item.customOrder = index
                    selection.value.push(item)
                })
            })
        }

        function finish(cancel) {
            if (!cancel && pending.value) return
            if (!cancel && selection.value.length > props.limit) {
                error.value = props.limit === 1 ? 'Please select only one clip.' : `Please select at most ${props.limit} clips.`
                return
            }
            const result = cancel ? [] : selection.value.slice()
            const followed = cancel ? [] : follows.value.map(config => ({ ...config }))
            const position = cancel ? undefined : insertPoint.value
            if (dialog.value?.open) dialog.value.close()
            resetSession()
            emit('finish', result, position, followed)
            emit('update:visible', false)
        }

        function move(from, to) {
            if (from === to || from < 0 || to < 0 || from >= selection.value.length || to >= selection.value.length) return
            const item = selection.value.splice(from, 1)[0]
            selection.value.splice(to, 0, item)
        }

        function updateDrop(event, item) {
            if (!dragItem) return
            const index = selection.value.indexOf(item)
            if (index < 0) return
            const rect = event.currentTarget.getBoundingClientRect()
            dropIndex.value = index + (event.clientY >= rect.top + rect.height / 2 ? 1 : 0)
            event.preventDefault()
            event.stopPropagation()
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
        }

        function drop(event) {
            if (!dragItem || dropIndex.value === null) return
            event.preventDefault()
            event.stopPropagation()
            const from = selection.value.indexOf(dragItem)
            const boundary = Math.min(dropIndex.value, selection.value.length)
            if (from >= 0) move(from, boundary - (from < boundary ? 1 : 0))
            dragItem = null
            dropIndex.value = null
        }

        function placeholder(key) {
            return h('li', {
                class: 'dndPlaceholder', key, 'aria-hidden': 'true',
                style: { height: '4px', backgroundColor: '#0d6efd', listStyle: 'none' }
            })
        }

        function row(item, depth, isLibrary) {
            const leaf = !isLibrary && playable(item)
            const canSelect = isLibrary ? ['show', 'movie', 'artist'].includes(item.type) :
                ['playlist', 'show', 'collection', 'genre', 'artist', 'season', 'album'].includes(item.type)
            const image = item.type === 'episode' ? item.episodeIcon : item.icon
            const rowStyle = isLibrary ? '' : leaf ? ' list-group-item-video' :
                depth === 1 ? ' list-group-item-secondary' : ' list-group-item-dark'
            const config = props.allowFollow && currentOrigin.value?.type === 'plex'
                ? followConfig(item, currentOrigin.value.server, isLibrary) : null
            const followed = config && follows.value.some(source => JSON.stringify(source) === JSON.stringify(config))
            return h('li', { class: 'list-group-item' + rowStyle, key: item.key }, [
                h('div', { class: 'flex-container library-item-hover' + (isLibrary ? (displayImages.value ? ' w_images' : ' wo_images') : '') }, [
                    h('button', {
                        type: 'button', class: 'btn btn-sm btn-link flex-grow-1 text-start',
                        'aria-expanded': leaf ? undefined : !!item.collapse,
                        onClick: () => leaf ? select(item, false) : toggle(item, isLibrary)
                    }, [
                        !leaf ? h('span', { class: 'fa ' + (item.collapse ? 'fa-chevron-down' : 'fa-chevron-right') + ' tab' }) : null,
                        displayImages.value && image ? h('img', { src: image, loading: 'lazy', alt: '' }) : null,
                        h('span', displayTitle(item)),
                        leaf && item.durationStr ? h('span', ' ' + item.durationStr) : null,
                        leaf ? h('span', { class: 'fa fa-plus-circle btn', 'aria-hidden': 'true' }) : null
                    ]),
                    canSelect ? h('button', {
                        type: 'button', class: 'btn btn-sm btn-link', 'aria-label': 'Add ' + item.title,
                        onClick: () => select(item, isLibrary)
                    }, [h('span', { class: 'fa fa-plus-circle' })]) : null,
                    config ? h('button', {
                        type: 'button', class: 'btn btn-sm btn-outline-secondary library-follow',
                        'aria-label': `Follow ${item.title}`, 'aria-disabled': followed ? 'true' : undefined,
                        onClick: () => { if (!followed) follows.value.push(config) },
                    }, followed ? 'Follow selected' : 'Follow source') : null,
                    props.allowFollow && item.type === 'genre' ? h('button', {
                        type: 'button', class: 'btn btn-sm btn-outline-secondary library-follow',
                        'aria-label': `Suggest lineup for ${item.title.replace(/^Genre:\s*/, '')}`,
                        disabled: pending.value > 0, onClick: () => { suggestion.value = ''; suggestLineup(item) },
                    }, 'Suggest lineup') : null,
                ]),
                item.collapse && item.nested ? h('ul', { class: 'list-group' }, item.nested.map((child) => row(child, depth + 1, false))) : null
            ])
        }

        return () => {
            if (!props.visible) return null
            const selectedStart = Math.max(0, selection.value.length - 10)
            const selected = selection.value.slice(selectedStart)
            return h('dialog', { ref: dialog, class: 'modal plex-library-dialog', 'aria-labelledby': titleId,
                onClose: () => { if (props.visible) finish(true) } }, [
                h('div', { class: 'modal-dialog modal-dialog-scrollable modal-xl' }, [
                    h('div', { class: 'modal-content' }, [
                        h('div', { class: 'modal-header' }, [
                            h('h1', { id: titleId, class: 'modal-title' }, 'Library'),
                            !noServers.value ? h('label', { class: 'small', for: 'displayImages' }, [
                                'Thumbnails ', h('input', { id: 'displayImages', type: 'checkbox', checked: displayImages.value, onChange: (e) => { displayImages.value = e.target.checked } })
                            ]) : null
                        ]),
                        noServers.value ? h('div', { class: 'modal-body text-center' }, [
                            'Configure your Plex Server(s) in ', h('a', { href: '/#!/settings#plex' }, 'Settings')
                        ]) : h('div', { class: 'modal-body' }, [
                            h('label', { for: 'source-selector' }, 'Source:'),
                            h('select', {
                                id: 'source-selector', class: 'form-select form-select-sm custom-select', size: 2, autofocus: true,
                                value: origins.value.indexOf(currentOrigin.value),
                                onChange: (e) => refresh(origins.value[Number(e.target.value)])
                            }, origins.value.map((origin, index) => h('option', { value: index, key: index }, origin.name))),
                            h('div', [
                                h('button', { type: 'button', class: 'btn btn-sm btn-link', title: 'Refresh', onClick: () => currentOrigin.value ? refresh(currentOrigin.value) : open() }, [h('span', { class: 'text-info fa fa-sync' })]),
                                'Content:'
                            ]),
                            h('ul', { class: 'list-group list-group-root plex-panel', style: { height: props.height + 'px', overflowY: 'auto' } },
                                currentOrigin.value && currentOrigin.value.type === 'dizquetv'
                                    ? customShows.value.map((show) => h('li', { class: 'list-group-item', key: show.id }, [
                                        h('button', { type: 'button', class: 'btn btn-sm btn-link', onClick: () => addCustomShow(show) }, `${show.name} (${show.count})`)
                                    ]))
                                    : libraries.value.map((item) => row(item, 0, true))),
                            props.allowFollow ? h('section', { class: 'library-follows' }, [
                                h('h6', 'Follow after channel Save'),
                                h('p', 'Add (+) still copies once. Follow source keeps its own queue and opts into automatic future rebuilds after you save the channel.'),
                                ...follows.value.map((config, index) => h('div', { class: 'action-group', key: JSON.stringify(config) }, [
                                    h('span', `${config.label || `${config.kind} ${config.key}`} · connection ${config.connectionId}`),
                                    h('button', { type: 'button', class: 'btn btn-sm btn-link',
                                        onClick: () => follows.value.splice(index, 1) }, 'Remove follow selection'),
                                ])),
                            ]) : null,
                            h('hr'),
                            pending.value ? h('div', { class: 'loader', 'aria-label': 'Loading selection' }) : null,
                            h('h6', { style: { display: 'inline-block' } }, 'Selected Items'),
                            suggestion.value ? h('p', { class: 'small', role: 'status' }, suggestion.value) : null,
                            selection.value.length > 10 ? h('div', { class: 'text-info small' }, `${selection.value.length} elements added in total. Only the last 10 elements are displayed:`) : null,
                            ...errors.value.map((message, index) => h('div', { class: 'text-danger small', key: index }, message)),
                            h('ul', {
                                ref: selectionList, class: 'list-group list-group-root',
                                style: { height: '180px', overflowY: 'scroll' },
                                onScroll: (e) => {
                                    const el = e.currentTarget
                                    glued = el.scrollTop + el.clientHeight + 1 >= el.scrollHeight
                                },
                                onDragover: (e) => {
                                    if (!dragItem) return
                                    e.preventDefault()
                                    e.stopPropagation()
                                    if (!e.target || !e.target.classList || !e.target.classList.contains('dndPlaceholder')) {
                                        dropIndex.value = selection.value.length
                                    }
                                    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
                                },
                                onDrop: drop,
                                onDragleave: (e) => {
                                    if (!e.currentTarget.contains(e.relatedTarget)) dropIndex.value = null
                                }
                            }, selected.length ? [
                                ...selected.flatMap((item, index) => {
                                const absolute = selectedStart + index
                                const result = []
                                if (dropIndex.value === absolute) result.push(placeholder('drop-' + absolute))
                                result.push(h('li', {
                                    class: 'list-group-item', key: item, draggable: true,
                                    onDragstart: (e) => {
                                        dragItem = item
                                        dropIndex.value = absolute
                                        if (e.dataTransfer) {
                                            e.dataTransfer.effectAllowed = 'move'
                                            e.dataTransfer.setData('text/plain', String(absolute))
                                        }
                                        e.stopPropagation()
                                    },
                                    onDragover: (e) => updateDrop(e, item),
                                    onDrop: (e) => { updateDrop(e, item); drop(e) },
                                    onDragend: () => { dragItem = null; dropIndex.value = null }
                                }, [
                                    h('span', props.commonProgramTools.getProgramDisplayTitle(item)),
                                    h('button', { type: 'button', class: 'btn btn-sm btn-link', 'aria-label': 'Move up', disabled: absolute === 0, onClick: () => move(absolute, absolute - 1) }, '↑'),
                                    h('button', { type: 'button', class: 'btn btn-sm btn-link', 'aria-label': 'Move down', disabled: absolute === selection.value.length - 1, onClick: () => move(absolute, absolute + 1) }, '↓'),
                                    h('button', { type: 'button', class: 'pull-right btn btn-sm btn-link', 'aria-label': 'Remove', onClick: () => selection.value.splice(absolute, 1) }, [h('span', { class: 'text-danger fa fa-trash-alt' })])
                                ]))
                                return result
                            }),
                                dropIndex.value === selection.value.length ? placeholder('drop-end') : null
                            ] : [h('li', 'Select media items from your plex library above.')])
                        ]),
                        error.value ? h('div', { class: 'text-danger' }, error.value) : null,
                        h('div', { class: 'modal-footer flex' }, [
                            props.positionChoice ? h('select', {
                                id: 'position-selector', class: 'form-select form-select-sm custom-select', value: insertPoint.value,
                                onChange: (e) => { insertPoint.value = e.target.value }
                            }, [
                                h('option', { value: 'end' }, 'Insert at the end of list'),
                                h('option', { value: 'start' }, 'Insert at the beginning of list'),
                                h('option', { value: 'current' }, 'Insert at current scroll position')
                            ]) : null,
                            h('button', { type: 'button', class: 'btn btn-sm btn-link', onClick: () => finish(true) }, 'Cancel'),
                            h('button', { type: 'button', class: 'btn btn-sm btn-primary', disabled: pending.value > 0, onClick: () => finish(false) }, 'Done')
                        ])
                    ])
                ])
            ])
        }
    }
}
