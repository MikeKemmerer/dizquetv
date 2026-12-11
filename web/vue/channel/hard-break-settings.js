const { h, onMounted, reactive } = require('vue')

module.exports = {
    props: ['number', 'identity', 'dizquetv'],
    emits: ['saved'],
    setup(props, { emit }) {
        const draft = reactive({ ready: false, saving: false, enabled: false, zone: 'UTC', wall: [],
            every: '', seconds: '15', error: '', status: '' })
        let next = 0
        const prefix = `break-settings-${props.number}`
        const timeText = minute => [Math.floor(minute / 60), minute % 60].map(n => String(n).padStart(2, '0')).join(':')
        onMounted(async () => {
            try {
                const snapshot = await props.dizquetv.getChannelEditor(props.number)
                if (!snapshot.channel || snapshot.revision !== props.identity.revision || snapshot.id !== props.identity.id ||
                    snapshot.instance !== props.identity.instance) throw new Error('Reopen the channel to load the latest settings.')
                const rules = snapshot.channel._hardBreaks?.rules
                if (rules) {
                    draft.enabled = true
                    draft.zone = rules.timeZone || 'UTC'
                    draft.wall = rules.wallClock.map(row => ({ id: next++, time: timeText(row.minute), seconds: row.duration / 1000 }))
                    if (rules.elapsedContent) {
                        draft.every = rules.elapsedContent.interval / 1000
                        draft.seconds = rules.elapsedContent.duration / 1000
                    }
                }
                draft.ready = true
            } catch (error) {
                draft.error = error.message || 'Could not load scheduled breaks. Reopen the channel to retry.'
            }
        })

        async function save(event) {
            event.preventDefault()
            if (!draft.ready || draft.saving) return
            draft.error = draft.status = ''
            if (draft.enabled && !draft.wall.length && !Number(draft.every)) {
                draft.error = 'Add a daily time or enter an elapsed content interval.'
                return
            }
            const rules = !draft.enabled ? null : {
                timeZone: draft.zone.trim(),
                wallClock: draft.wall.map(row => {
                    const [hour, minute] = row.time.split(':').map(Number)
                    return { minute: hour * 60 + minute, duration: Math.round(Number(row.seconds) * 1000) }
                }),
                ...(Number(draft.every) ? { elapsedContent: {
                    interval: Math.round(Number(draft.every) * 1000), duration: Math.round(Number(draft.seconds) * 1000),
                } } : {}),
            }
            const expected = { ...props.identity }
            draft.saving = true
            try {
                const saved = await props.dizquetv.saveHardBreaks(props.number, expected, rules)
                emit('saved', saved.revision, expected.revision)
                draft.status = rules ? 'Break schedule saved.' : 'Scheduled breaks disabled.'
            } catch (error) {
                draft.error = error.data?.error || 'Could not save scheduled breaks. Your edits are unchanged.'
            } finally {
                draft.saving = false
            }
        }

        const field = (name, label, value, set, attrs) => {
            const id = `${prefix}-${name}`
            return h('div', { class: 'form-group' }, [
                h('label', { for: id }, label),
                h('input', { id, name, value, class: 'form-control', ...attrs,
                    onInput: event => { draft.error = ''; set(event.target.value) } }),
            ])
        }
        const duration = { type: 'number', min: 1, max: 1800, step: 0.001, required: true }
        return () => h('details', { class: 'mt-3' }, [
            h('summary', 'Scheduled breaks'),
            h('form', { 'aria-label': 'Scheduled breaks', onSubmit: save }, [
                h('p', 'Insert filler during saved programming, then resume at the same position. Breaks require transcoding and save separately from the channel draft.'),
                h('fieldset', { disabled: !draft.ready || draft.saving }, [
                    h('legend', { class: 'h6' }, 'Break schedule'),
                    h('div', { class: 'form-check mb-3' }, [
                        h('input', { id: `${prefix}-enabled`, name: 'enabled', type: 'checkbox', class: 'form-check-input',
                            checked: draft.enabled, onChange: event => { draft.enabled = event.target.checked } }),
                        h('label', { for: `${prefix}-enabled`, class: 'form-check-label' }, 'Enable scheduled breaks'),
                    ]),
                    draft.enabled ? [
                        draft.wall.length ? field('zone', 'Time zone (for example America/New_York)', draft.zone,
                            value => { draft.zone = value }, { required: true, maxlength: 128, spellcheck: false }) : null,
                        ...draft.wall.map((row, index) => h('fieldset', { key: row.id, class: 'mb-3' }, [
                            h('legend', { class: 'h6' }, `Daily break ${index + 1}`),
                            field(`time-${row.id}`, 'Start time', row.time, value => { row.time = value }, { type: 'time', required: true }),
                            field(`duration-${row.id}`, 'Daily break length (seconds)', row.seconds, value => { row.seconds = value }, duration),
                            h('button', { type: 'button', class: 'btn btn-outline-secondary',
                                onClick: () => draft.wall.splice(index, 1) }, `Remove daily break ${index + 1}`),
                        ])),
                        h('button', { type: 'button', class: 'btn btn-outline-secondary mb-3', disabled: draft.wall.length >= 32,
                            onClick: () => draft.wall.push({ id: next++, time: '12:00', seconds: '15' }) }, 'Add daily break'),
                        field('every', 'After this many seconds of content (optional)', draft.every, value => { draft.every = value },
                            { type: 'number', min: 1, max: 604800, step: 0.001 }),
                        Number(draft.every) ? field('length', 'Elapsed break length (seconds)', draft.seconds,
                            value => { draft.seconds = value }, duration) : null,
                    ] : null,
                    h('button', { type: 'submit', class: 'btn btn-primary' }, draft.saving ? 'Saving breaks' : 'Save break settings'),
                ]),
                h('p', { class: 'text-danger', 'aria-live': 'polite' }, draft.error),
                h('p', { role: 'status' }, draft.status),
            ]),
        ])
    },
}
