const { h, onBeforeUnmount, onMounted, ref } = require('vue')

function duration(ms) {
    const seconds = Math.max(0, Math.ceil(ms / 1000))
    const minutes = Math.floor(seconds / 60)
    return [minutes ? `${minutes} min` : '', seconds % 60 || !minutes ? `${seconds % 60} sec` : ''].filter(Boolean).join(' ')
}

function reasonText(row) {
    switch (row.reason) {
    case 'too-long': return `Too long: ${duration(row.value)}.`
    case 'clip-cooldown': return `Clip cooldown: ${duration(row.value)} left at selection.`
    case 'list-cooldown': return `List cooldown: ${duration(row.value)} left at selection.`
    case 'older-preference': return 'Older clips were considered first.'
    case 'weighted-draw': return 'Eligible, not selected in the weighted draw.'
    default: return 'Not ready at selection.'
    }
}

module.exports = {
    props: ['number', 'identity', 'dizquetv'],
    setup(props) {
        const result = ref(null), loading = ref(false), error = ref('')
        let disposed = false
        async function refresh() {
            if (loading.value || disposed) return
            loading.value = true
            error.value = ''
            try {
                const snapshot = await props.dizquetv.getFillerDecision(props.number)
                if (disposed) return
                if (snapshot.id !== props.identity.id || snapshot.instance !== props.identity.instance) {
                    result.value = null
                    error.value = 'This editor no longer matches the saved channel.'
                } else {
                    result.value = snapshot.decision
                }
            } catch (failure) {
                if (disposed) return
                if (failure?.status === 404) result.value = null
                error.value = result.value ? 'Could not refresh. Showing the previous result.' : 'Could not load the latest filler decision.'
            } finally {
                if (!disposed) loading.value = false
            }
        }
        onMounted(refresh)
        onBeforeUnmount(() => { disposed = true })
        return () => {
            const decision = result.value
            const time = decision && new Date(decision.at)
            const label = decision?.outcome === 'clip' ? `Selected: ${decision.title || 'Untitled clip'}`
                : decision?.outcome === 'fallback-clip' ? `Selected fallback: ${decision.title || 'Fallback clip'}`
                    : 'Selected fallback: Channel picture'
            return h('section', { class: 'filler-decision', 'aria-label': 'Latest filler decision' }, [
                h('div', { class: 'page-heading' }, [
                    h('h5', 'Latest filler decision'),
                    h('button', { type: 'button', class: 'btn btn-outline-secondary',
                        'aria-disabled': loading.value ? 'true' : undefined, onClick: refresh }, 'Refresh decision'),
                ]),
                h('p', 'Read-only record of the picker on the saved channel. Selection does not confirm playback.'),
                h('div', { role: 'status' }, [
                    error.value ? h('p', { class: 'text-danger' }, error.value) : null,
                    decision ? h('div', [
                        h('strong', label),
                        h('p', [h('time', { datetime: time.toISOString() }, time.toLocaleString()),
                            ` | ${duration(decision.windowMs)} left in Flex`]),
                    ]) : error.value ? null : loading.value ? h('p', 'Loading decision...')
                        : h('p', [h('strong', 'No decision yet'), ' A decision appears when filler selection next runs.']),
                ]),
                decision?.reasons.length ? h('details', [
                    h('summary', decision.outcome === 'clip' ? 'Why other clips were skipped' : 'Why no filler clip was selected'),
                    h('dl', decision.reasons.map((row, index) => h('div', { key: index }, [
                        h('dt', row.title || 'Untitled clip'),
                        h('dd', reasonText(row)),
                    ]))),
                    h('p', decision.truncated ? 'Only the first evaluated clips are shown. Some clips may not have been reached.'
                        : 'Only evaluated clips are shown. Some clips may not have been reached.'),
                ]) : null,
            ])
        }
    },
}
