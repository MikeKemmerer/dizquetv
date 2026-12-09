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
                if (row) {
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

        async function onChannelConfigDone(channel) {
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
                if (originalNumber === undefined) {
                    await dependency('dizquetv').addChannel(payload)
                } else {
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
                const confirm = props.confirmDelete || (text =>
                    typeof window !== 'undefined' && typeof window.confirm === 'function' && window.confirm(text))
                if (!await confirm(`Are you sure to delete channel: ${row.name}?`) || disposed) return
                row.pending = true
                await dependency('dizquetv').removeChannel(clone(row))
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
                        h('button', {
                            class: 'btn btn-sm btn-primary',
                            type: 'button', 'aria-label': 'Create channel', disabled: locked,
                            onClick: () => selectChannel(-1),
                        }, [h('span', { class: 'fa fa-plus', 'aria-hidden': 'true' })]),
                    ])
                ]),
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
