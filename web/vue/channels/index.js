const { h, inject, onBeforeUnmount, onMounted, reactive } = require('vue')
const ChannelEditor = require('../channel')

function clone(value) {
    if (value instanceof Date) return new Date(value)
    if (Array.isArray(value)) return value.map(clone)
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]))
    }

    return value
}

module.exports = {
    name: 'ChannelsRoute',
    props: {
        dizquetv: { type: Object, default: null },
        plex: { type: Object, default: null },
        resolutionOptions: { type: [Object, Array], default: null },
        getShowData: { type: Function, default: null },
        commonProgramTools: { type: Object, default: null },
        childComponents: { type: Object, default: null },
        channelEditor: { type: [Object, Function], default: () => ChannelEditor },
        confirmDelete: { type: Function, default: null },
    },
    setup(props, { expose }) {
        const injected = {
            dizquetv: inject('dizquetv', null),
            plex: inject('plex', null),
            resolutionOptions: inject('resolutionOptions', null),
            getShowData: inject('getShowData', null),
            commonProgramTools: inject('commonProgramTools', null),
            childComponents: inject('childComponents', null),
        }
        const dependency = name => props[name] || injected[name]
        const state = reactive({
            channels: [], loading: false, busy: false, error: '',
            editorVisible: false, selectedChannel: null,
            editorContext: null, deletedChannels: null,
        })
        let disposed = false
        let version = 0
        let originalNumber
        let editorChannels = []
        let editorKey = 0
        // A renumber is two API writes. Remember successful copies until cleanup
        // succeeds, including when a user changes the number again before retry.
        let savedNumbers = new Map()
        const active = request => !disposed && request === version
        const message = (prefix, error) => `${prefix}${error && error.message ? ` ${error.message}` : ''}`

        async function queryChannel(row, request = version) {
            row.pending = true
            row.error = ''
            try {
                const description = await dependency('dizquetv').getChannelDescription(row.number)
                if (active(request)) Object.assign(row, clone(description), { pending: false, error: '' })
            } catch (error) {
                if (active(request)) {
                    row.pending = false
                    row.error = message('Unable to load channel.', error)
                }
            }
        }

        async function refreshChannels() {
            if (disposed || state.busy || state.editorVisible) return
            const request = ++version
            state.loading = true
            state.error = ''
            try {
                const numbers = await dependency('dizquetv').getChannelNumbers()
                if (!active(request)) return
                state.channels = numbers.slice().sort((a, b) => Number(a) - Number(b))
                    .map(number => ({ number, pending: true, error: '' }))
                await Promise.all(state.channels.map(row => queryChannel(row, request)))
            } catch (error) {
                if (active(request)) state.error = message('Unable to load channels.', error)
            } finally {
                if (active(request)) state.loading = false
            }
        }

        async function selectChannel(index) {
            if (disposed || state.busy || state.editorVisible || state.loading) return
            const row = index === -1 ? null : state.channels[index]
            if (index !== -1 && (!row || row.pending || row.error)) return
            state.error = ''
            state.busy = true
            if (row) row.pending = true
            const request = version
            try {
                let selected = null
                let context = null
                if (dependency('dizquetv').getChannelEditor) {
                    const number = row ? row.number : Math.max(0, ...state.channels.map(item => Number(item.number))) + 1
                    const snapshot = await dependency('dizquetv').getChannelEditor(number)
                    if (row && !snapshot.channel) throw new Error('This channel no longer exists.')
                    selected = snapshot.channel ? clone(snapshot.channel) : null
                    context = { id: snapshot.id, revision: snapshot.revision, instance: snapshot.instance }
                    if (selected) selected.startTime = new Date(selected.startTime)
                } else if (row) {
                    const [channel, programs] = await Promise.all([
                        dependency('dizquetv').getChannelProgramless(row.number),
                        dependency('dizquetv').getChannelPrograms(row.number),
                    ])
                    selected = clone(channel)
                    selected.programs = clone(programs)
                    selected.startTime = new Date(selected.startTime)
                }
                if (!active(request)) return
                originalNumber = row ? row.number : undefined
                savedNumbers = new Map(row ? [[String(row.number), row.number]] : [])
                state.selectedChannel = selected
                state.editorContext = context
                editorChannels = clone(state.channels)
                editorKey++
                state.editorVisible = true
            } catch (error) {
                if (active(request)) state.error = message('Unable to open channel.', error)
            } finally {
                if (!disposed) {
                    state.busy = false
                    if (row) row.pending = false
                }
            }
        }

        async function onChannelConfigDone(channel, sourceEdits) {
            if (disposed || state.busy || !state.editorVisible) return
            if (channel == null) {
                state.editorVisible = false
                state.selectedChannel = null
                return
            }
            state.busy = true
            state.error = ''
            try {
                const payload = clone(channel)
                if (state.editorContext && dependency('dizquetv').saveChannelEditor) {
                    await dependency('dizquetv').saveChannelEditor(payload, clone(state.editorContext), sourceEdits)
                } else if (originalNumber === undefined) {
                    if (sourceEdits) throw new Error('Followed sources require the revision-checked editor API.')
                    await dependency('dizquetv').addChannel(payload)
                } else {
                    if (sourceEdits) throw new Error('Followed sources require the revision-checked editor API.')
                    await dependency('dizquetv').updateChannel(payload)
                    savedNumbers.set(String(payload.number), payload.number)
                    for (const [key, number] of savedNumbers) {
                        if (key !== String(payload.number)) {
                            try {
                                await dependency('dizquetv').removeChannel({ number })
                                savedNumbers.delete(key)
                            } catch (error) {
                                throw new Error(message('Channel saved, but the previous number could not be removed. Retry saving to finish renumbering.', error))
                            }
                        }
                    }
                }
            } catch (error) {
                if (!disposed) state.error = message('Unable to save channel.', error)
                // The editor awaits this callback; reject so it retains the draft.
                throw error
            } finally {
                if (!disposed) state.busy = false
            }
            if (disposed) return
            state.editorVisible = false
            state.selectedChannel = null
            await refreshChannels()
        }

        async function removeChannel(index) {
            const row = state.channels[index]
            if (disposed || state.loading || state.busy || state.editorVisible || !row || row.pending || row.error) return
            state.busy = true
            state.error = ''
            let removed = false
            try {
                const api = dependency('dizquetv')
                const snapshot = api.getChannelEditor && api.deleteChannelEditor ? await api.getChannelEditor(row.number) : null
                if (snapshot && !snapshot.channel) throw new Error('This channel no longer exists. Refresh channels.')
                const confirm = props.confirmDelete || (text =>
                    typeof window !== 'undefined' && typeof window.confirm === 'function' && window.confirm(text))
                if (!await confirm(`Are you sure to delete channel: ${snapshot ? snapshot.channel.name : row.name}?`) || disposed) return
                row.pending = true
                if (snapshot) {
                    await api.deleteChannelEditor(row.number, {
                        id: snapshot.id, revision: snapshot.revision, instance: snapshot.instance,
                    })
                } else await dependency('dizquetv').removeChannel(clone(row))
                removed = true
            } catch (error) {
                if (!disposed) state.error = message('Unable to delete channel.', error)
            } finally {
                if (!disposed) {
                    row.pending = false
                    state.busy = false
                }
            }
            if (removed && !disposed) await refreshChannels()
        }

        async function loadDeleted() {
            try { state.deletedChannels = await dependency('dizquetv').getDeletedChannels() }
            catch (error) { state.error = message('Unable to load deleted-channel recovery.', error) }
        }

        async function restoreDeleted(record) {
            if (state.busy || state.editorVisible || !record.latest) return
            try {
                state.busy = true
                const api = dependency('dizquetv')
                const historical = await api.getChannelVersion(record.id, record.latest.revision)
                const used = new Set(state.channels.map(item => Number(item.number)))
                const number = used.has(record.number) ? Math.max(0, ...used) + 1 : record.number
                const snapshot = await api.getChannelEditor(number)
                if (snapshot.channel) throw new Error('The recovery channel number was just taken. Refresh and retry.')
                originalNumber = undefined
                state.selectedChannel = { ...clone(historical), number, startTime: new Date(historical.startTime) }
                state.editorContext = { id: null, revision: null, instance: snapshot.instance, recoveryId: record.id }
                editorChannels = clone(state.channels)
                editorKey++
                state.editorVisible = true
                state.deletedChannels = null
            } catch (error) { state.error = message('Unable to open recovered channel as a draft.', error) }
            finally { state.busy = false }
        }

        async function removeDeletedRecovery(record) {
            const confirm = props.confirmDelete || (text =>
                typeof window !== 'undefined' && window.confirm(text))
            if (!await confirm(`Permanently remove every recovery version for deleted channel ${record.number}? This cannot be undone.`)) return
            state.busy = true
            try {
                await dependency('dizquetv').removeDeletedChannelRecovery(record.id)
                await loadDeleted()
            } catch (error) { state.error = message('Unable to remove deleted-channel recovery.', error) }
            finally { state.busy = false }
        }

        onMounted(refreshChannels)
        onBeforeUnmount(() => { disposed = true; version++ })
        expose({ state, refreshChannels, selectChannel, onChannelConfigDone, removeChannel })

        return () => {
            const locked = state.loading || state.busy || state.editorVisible
            return h('div', { class: 'container channels-route' }, [
                state.editorVisible ? h(props.channelEditor, {
                    key: editorKey,
                    visible: true,
                    channel: state.selectedChannel,
                    editorContext: state.editorContext,
                    channels: editorChannels,
                    dizquetv: dependency('dizquetv'),
                    plex: dependency('plex'),
                    resolutionOptions: dependency('resolutionOptions'),
                    getShowData: dependency('getShowData'),
                    commonProgramTools: dependency('commonProgramTools'),
                    childComponents: dependency('childComponents') || {},
                    onDone: onChannelConfigDone,
                }) : null,
                h('div', { class: 'page-heading' }, [
                    h('h5', 'Channels'),
                    h('div', { class: 'action-group' }, [
                        h('button', {
                            type: 'button', class: 'btn btn-sm btn-link', disabled: locked,
                            onClick: refreshChannels,
                        }, 'Refresh channels'),
                        dependency('dizquetv').getDeletedChannels ? h('button', {
                            type: 'button', class: 'btn btn-sm btn-link', disabled: locked, onClick: loadDeleted,
                        }, 'Recover deleted channel') : null,
                        h('button', {
                            class: 'btn btn-sm btn-primary',
                            type: 'button', 'aria-label': 'Create channel', disabled: locked,
                            onClick: () => selectChannel(-1),
                        }, [h('span', { class: 'fa fa-plus', 'aria-hidden': 'true' })]),
                    ])
                ]),
                state.deletedChannels ? h('section', { class: 'alert alert-light' }, [
                    h('h6', 'Deleted-channel recovery'),
                    !state.deletedChannels.length ? h('p', 'No deleted channels have recovery versions.') : null,
                    ...state.deletedChannels.map(record => h('p', { key: record.id }, [
                        `${record.number} - ${record.latest ? record.latest.name : 'Channel'}. `,
                        h('button', { type: 'button', class: 'btn btn-sm btn-outline-secondary',
                            disabled: locked, onClick: () => restoreDeleted(record) }, 'Open recovery draft'),
                        h('button', { type: 'button', class: 'btn btn-sm btn-outline-danger',
                            disabled: locked, onClick: () => removeDeletedRecovery(record) }, 'Permanently remove recovery'),
                    ])),
                    h('button', { type: 'button', class: 'btn btn-sm btn-link', onClick: () => { state.deletedChannels = null } }, 'Close recovery'),
                ]) : null,
                state.error ? h('p', { role: 'alert', class: 'text-danger' }, state.error) : null,
                state.loading ? h('p', { role: 'status' }, 'Loading channels…') : null,
                h('table', { class: 'table', 'aria-label': 'Channels', 'aria-busy': state.loading || state.busy }, [
                    h('thead', [h('tr', ['Number', 'Icon', 'Name', ''].map(text => h('th', text)))]),
                    h('tbody', [
                        !state.loading && !state.error && state.channels.length === 0
                            ? h('tr', [h('td', { colspan: 4, class: 'text-center text-danger' },
                                'No channels found. Click the + to create a channel.')]) : null,
                        ...state.channels.map((row, index) => h('tr', {
                            key: row.number, class: ['channel-row', { 'stealth-channel': row.stealth === true }],
                            onClick: () => selectChannel(index),
                        }, [
                            h('td', row.pending ? [h('div', { class: 'loader', role: 'status', 'aria-label': 'Loading channel' })] : String(row.number)),
                            h('td', { class: 'text-center' }, row.icon
                                ? [h('img', { src: row.icon, alt: row.name || '', style: { maxHeight: '40px' } })]
                                : [h('small', row.name || '')]),
                            h('td', [
                                h('button', {
                                    type: 'button', class: 'btn btn-link', disabled: locked || row.pending || !!row.error,
                                    onClick: event => { event.stopPropagation(); selectChannel(index) },
                                }, row.name || `Channel ${row.number}`),
                                row.stealth === true ? h('span', { class: 'text-muted' }, ' (Stealth)') : null,
                                row.error ? h('span', { role: 'alert' }, row.error) : null,
                                row.error ? h('button', {
                                    type: 'button', disabled: locked || row.pending,
                                    onClick: event => { event.stopPropagation(); queryChannel(row) },
                                }, 'Retry channel') : null,
                            ]),
                            h('td', { class: 'text-right' }, [
                                h('button', {
                                    type: 'button', class: 'btn btn-sm btn-link',
                                    'aria-label': `Delete channel ${row.number}`,
                                    disabled: locked || row.pending || !!row.error,
                                    onClick: event => { event.stopPropagation(); removeChannel(index) },
                                }, [h('span', { class: 'text-danger fa fa-trash-alt' })]),
                            ]),
                        ])),
                    ]),
                ]),
            ])
        }
    },
}
