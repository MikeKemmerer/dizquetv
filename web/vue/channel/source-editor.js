const { h, ref, useId, watch, nextTick, onMounted, computed } = require('vue')

const clone = value => JSON.parse(JSON.stringify(value))
const configKeys = ['connectionId', 'kind', 'key', 'mediaType', 'excludeSpecials', 'order', 'refreshMinutes', 'label']
const pick = (value, keys) => Object.fromEntries(keys.filter(key => value[key] !== undefined).map(key => [key, value[key]]))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max

function draftForChannel(channel) {
    if (channel._sourceEditor) return clone(channel._sourceEditor)
    const automation = channel._sourceAutomation
    const sources = (channel._followedSources?.sources || []).map(source => ({
        id: source.id, config: pick(source, configKeys), paused: source.paused,
    }))
    const recipe = automation?.recipe ? { ...clone(automation.recipe), paddingMs: automation.recipe.paddingMs ?? 0 } : null
    const value = { sources, recipe,
        enabled: Boolean(automation?.enabled), horizonDays: automation?.horizonDays || 3 }
    return { version: 1, ...value, base: clone(value) }
}

function newId() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
    // getRandomValues is also available on ordinary LAN HTTP origins.
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6] & 15) | 64
    bytes[8] = (bytes[8] & 63) | 128
    const text = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('')
    return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`
}

function stageFollow(draft, config, id = newId()) {
    const identityKeys = configKeys.filter(key => key !== 'label')
    if (draft.sources.some(source => same(pick(source.config, identityKeys), pick(config, identityKeys)))) return false
    draft.sources.push({ id, config: pick(config, configKeys), paused: false })
    if (!draft.recipe) {
        draft.recipe = { version: 1, seed: id, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
            mode: 'continuous', mix: 'round-robin', paddingMs: 0, sources: [] }
        draft.enabled = true
    }
    draft.recipe.sources.push({ id, order: config.order || 'source', exhausted: 'repeat', weight: 1 })
    return true
}

function canonicalRecipe(value) {
    if (!value) return null
    const recipe = clone(value)
    recipe.paddingMs ??= 0
    delete recipe.revision
    for (const policy of recipe.sources) {
        if (policy.seasonsText !== undefined) {
            const text = policy.seasonsText.trim()
            policy.seasons = text ? text.split(',').map(part => /^\d+$/.test(part.trim()) ? Number(part) : NaN) : undefined
            delete policy.seasonsText
        }
    }
    if (recipe.mode === 'continuous') delete recipe.slots
    return recipe
}

function validateDraft(draft) {
    const errors = {}
    if (!draft || draft.version !== 1 || !Array.isArray(draft.sources) || !draft.base) {
        return { sources: 'This source draft is not supported. Reopen the channel before editing sources.' }
    }
    if (draft.sources.length > 32) errors.sources = 'Follow at most 32 sources per channel.'
    for (const source of draft.sources) {
        if (!integer(source.config.refreshMinutes, 1, Math.floor(Number.MAX_SAFE_INTEGER / 60000))) {
            errors[`cadence-${source.id}`] = 'Enter a positive whole number of minutes.'
        }
    }
    if (!draft.recipe) {
        if (draft.sources.length) errors.recipe = 'Choose a recipe for these followed sources.'
        return errors
    }
    const recipe = canonicalRecipe(draft.recipe)
    try { new Intl.DateTimeFormat('en', { timeZone: recipe.timeZone }).format(0) }
    catch (_) { errors.timeZone = 'Enter an IANA timezone, for example America/New_York or UTC.' }
    if (!recipe.timeZone) errors.timeZone = 'Enter the channel timezone.'
    if (typeof recipe.seed !== 'string' || !recipe.seed.trim() || recipe.seed.length > 256) errors.seed = 'Enter a seed of 1-256 characters.'
    if (!integer(draft.horizonDays, 1, 7)) errors.horizonDays = 'Enter 1-7 calendar days.'
    if (!integer(recipe.paddingMs, 0, 86400000)) errors.paddingMs = 'Enter padding between 0 and 86400 seconds.'
    if (!['continuous', 'time-slots', 'random-slots'].includes(recipe.mode)) errors.mode = 'Choose a generation approach.'
    if (!['round-robin', 'weighted'].includes(recipe.mix)) errors.mix = 'Choose how sources mix.'
    if (!recipe.sources.length) errors.recipe = 'Include at least one source in the recipe.'
    const ids = new Set(draft.sources.map(source => source.id)), policies = new Set()
    for (const policy of recipe.sources) {
        if (!ids.has(policy.id) || policies.has(policy.id)) errors.recipe = 'Choose each followed source at most once.'
        policies.add(policy.id)
        if (!['source', 'episode', 'shuffle'].includes(policy.order)) errors[`order-${policy.id}`] = 'Choose an ordering rule.'
        const source = draft.sources.find(source => source.id === policy.id)
        if (policy.order === 'episode' && source?.config.mediaType !== 'episode') errors[`order-${policy.id}`] = 'Episode order requires an episode source.'
        if (!integer(policy.weight, 1, 1000000)) errors[`weight-${policy.id}`] = 'Enter a whole weight of 1-1000000.'
        if (policy.seasons && (policy.seasons.length > 1000 || policy.seasons.some(value => !integer(value, 0, Number.MAX_SAFE_INTEGER)))) {
            errors[`seasons-${policy.id}`] = 'Enter comma-separated nonnegative season numbers, or leave empty for all seasons.'
        }
    }
    if (recipe.mode !== 'continuous') {
        const slots = recipe.slots || [], minutes = new Set()
        if (!slots.length || slots.length > 256) errors.slots = 'Add 1-256 slots.'
        slots.forEach((slot, index) => {
            if (!slot.sources?.length || slot.sources.some(id => !policies.has(id))) errors[`slot-sources-${index}`] = 'Choose at least one included source.'
            if (recipe.mode === 'time-slots') {
                if (!integer(slot.minute, 0, 1439) || minutes.has(slot.minute)) errors[`slot-time-${index}`] = 'Choose a unique local time.'
                minutes.add(slot.minute)
            } else {
                if (!integer(slot.durationMs, 1, 86400000)) errors[`slot-duration-${index}`] = 'Enter a duration greater than 0 and at most 1440 minutes.'
                if (!integer(slot.weight, 1, 1000000)) errors[`slot-weight-${index}`] = 'Enter a whole weight of 1-1000000.'
            }
        })
    }
    return errors
}

function editsForDraft(draft) {
    if (!draft) return undefined
    const errors = validateDraft(draft)
    if (Object.keys(errors).length) throw Object.assign(new Error('Please correct the source recipe fields.'), { errors })
    const add = draft.sources.filter(source => !draft.base.sources.some(saved => saved.id === source.id))
        .map(source => ({ id: source.id, source: pick(source.config, configKeys) }))
    const pause = draft.sources.filter(source => {
        const saved = draft.base.sources.find(saved => saved.id === source.id)
        return saved ? saved.paused !== source.paused : source.paused
    }).map(source => ({ id: source.id, paused: source.paused }))
    const recipe = canonicalRecipe(draft.recipe)
    const changedRecipe = !same(recipe, canonicalRecipe(draft.base.recipe)) ||
        draft.enabled !== draft.base.enabled || draft.horizonDays !== draft.base.horizonDays
    if (!add.length && !pause.length && !changedRecipe) return undefined
    return { add, pause, ...(changedRecipe || add.length ? { recipe, enabled: draft.enabled, horizonDays: draft.horizonDays } : {}) }
}

function followConfig(item, server, isLibrary) {
    if (typeof server?._id !== 'string') return null
    let kind, key, mediaType
    if (isLibrary) {
        const match = /^\/library\/sections\/(\d{1,20})\/all$/.exec(item.key)
        if (!match || !['movie', 'show', 'artist'].includes(item.type)) return null
        kind = 'library'; key = match[1]; mediaType = { movie: 'movie', show: 'episode', artist: 'track' }[item.type]
    } else {
        const match = /^\/(?:library\/(?:metadata|collections)|playlists)\/(\d{1,20})(?:\/(?:children|items|allLeaves))?$/.exec(item.key)
        if (!match || !['show', 'collection', 'playlist'].includes(item.type)) return null
        kind = item.type; key = match[1]
        mediaType = kind === 'show' || item.collectionType === 'show' ? 'episode'
            : kind === 'playlist' ? (item.playlistType === 'audio' ? 'track' : 'video')
                : item.collectionType === 'artist' ? 'track' : 'movie'
    }
    return { connectionId: server._id, kind, key, mediaType, excludeSpecials: false, order: 'source', refreshMinutes: 1440,
        ...(typeof item.title === 'string' && item.title.trim() ? { label: item.title.replace(/[\u0000-\u001f]/g, ' ').slice(0, 256) } : {}) }
}

const sourceName = source => source.config.label || `${source.config.kind} ${source.config.key}`
const dateText = value => value == null ? 'Not yet' : new Date(value).toLocaleString()

const SourceEditor = {
    name: 'SourceEditor',
    props: { draft: Object, status: Object, message: String, busy: Boolean, view: String, attempt: Number, disabled: Boolean },
    emits: ['change', 'browse', 'refresh', 'check'],
    setup(props, { emit }) {
        const prefix = useId(), touched = ref({}), root = ref(null)
        const change = label => emit('change', label)
        const validation = computed(() => validateDraft(props.draft))
        const errors = () => validation.value
        const shown = key => touched.value[key] && errors()[key]
        const submitted = () => {
            for (const key of Object.keys(errors())) touched.value[key] = true
            focusError()
        }
        const focusError = () => nextTick(() => root.value?.querySelector?.('[aria-invalid="true"],[role="alert"]')?.focus?.())
        watch(() => props.attempt, submitted)
        onMounted(() => { if (props.attempt) submitted() })
        function field(key, label, value, update, attrs = {}) {
            const { options, ...inputAttrs } = attrs, id = `${prefix}-${key}`, issue = shown(key)
            const control = { id, name: key, class: options ? 'form-select' : 'form-control',
                value, 'aria-invalid': issue ? 'true' : 'false', 'aria-describedby': issue ? `${id}-error` : undefined,
                ...inputAttrs, onBlur: () => { touched.value[key] = true },
                [options ? 'onChange' : 'onInput']: event => {
                    update(event.target.value)
                    // Clearing feedback while typing does not announce a new error.
                    if (!errors()[key]) touched.value[key] = false
                    if (options) change(`Change ${label.toLowerCase()}`)
                },
                ...(options ? {} : { onChange: () => change(`Change ${label.toLowerCase()}`) }),
            }
            return h('div', { class: 'source-field', key }, [
                h('label', { for: id }, label),
                h(options ? 'select' : 'input', control, options?.map(([value, name]) => h('option', { value }, name))),
                issue ? h('small', { id: `${id}-error`, class: 'source-error' }, issue) : null,
            ])
        }
        const number = (key, label, value, update, attrs = {}) => field(key, label, value,
            value => update(value === '' ? '' : Number(value)), { type: 'number', required: true, min: 1, step: 1, ...attrs })
        const button = (text, onClick, attrs = {}) => h('button', { type: 'button', class: 'btn btn-sm btn-outline-secondary', onClick, ...attrs }, text)
        function checkbox(key, label, checked, update) {
            const id = `${prefix}-${key}`
            return h('div', { class: 'source-choice' }, [
                h('input', { id, name: key, type: 'checkbox', checked, onChange: event => { update(event.target.checked); change(`Change ${label}`) } }),
                h('label', { for: id }, label),
            ])
        }
        function move(list, index, direction) {
            const [item] = list.splice(index, 1); list.splice(index + direction, 0, item); change('Move recipe rule')
        }
        function ruleControls() {
            const draft = props.draft, recipe = draft.recipe
            if (!recipe) return [h('p', 'Follow a Plex source to start a reusable recipe.'), button('Add Plex source', () => emit('browse'))]
            const mode = recipe.mode
            return [
                h('p', 'New items wait in independent source queues. Rebuilds retain consumed positions and never restart a series.'),
                button(draft.enabled ? 'Pause automatic rebuilds after Save' : 'Resume automatic rebuilds after Save',
                    () => { draft.enabled = !draft.enabled; change('Pause or resume recipe') }),
                h('div', { class: 'source-fields' }, [
                    field('timeZone', 'Channel timezone (IANA)', recipe.timeZone, value => { recipe.timeZone = value }, { required: true, maxLength: 256, spellcheck: false }),
                    field('mode', 'Generation approach', mode, value => {
                        recipe.mode = value
                        recipe.slots = value === 'continuous' ? undefined : [value === 'time-slots'
                            ? { minute: 0, sources: recipe.sources.map(source => source.id) }
                            : { durationMs: 1800000, weight: 1, sources: recipe.sources.map(source => source.id) }]
                    }, { options: [['continuous', 'Continuous queues'], ['time-slots', 'Daily time slots'], ['random-slots', 'Weighted random slots']] }),
                    field('mix', 'Source mixing', recipe.mix, value => { recipe.mix = value },
                        { options: [['round-robin', 'Round robin'], ['weighted', 'Weighted selection']] }),
                    number('paddingMs', 'Padding after each item (seconds)', recipe.paddingMs === '' ? '' : recipe.paddingMs / 1000,
                        value => { recipe.paddingMs = value === '' ? '' : Math.round(value * 1000) }, { min: 0, max: 86400, step: .001 }),
                    number('horizonDays', 'Prepare ahead (calendar days)', draft.horizonDays, value => { draft.horizonDays = value }, { min: 1, max: 7 }),
                    field('seed', 'Deterministic shuffle seed', recipe.seed, value => { recipe.seed = value }, { required: true, maxLength: 256, spellcheck: false }),
                ]),
                h('p', 'Flex uses the existing channel filler and fallback settings. Fixed slots fit complete items; any remainder becomes Flex.'),
                h('h3', 'Source rules'),
                props.draft.sources.map(source => {
                    const policy = recipe.sources.find(policy => policy.id === source.id)
                    const index = policy && recipe.sources.indexOf(policy)
                    return h('fieldset', { key: source.id }, [
                        h('legend', sourceName(source)),
                        checkbox(`include-${source.id}`, `Include ${sourceName(source)} in recipe`, Boolean(policy), value => {
                            if (value) recipe.sources.push({ id: source.id, order: source.config.order, exhausted: 'repeat', weight: 1 })
                            else {
                                recipe.sources.splice(index, 1)
                                for (const slot of recipe.slots || []) slot.sources = slot.sources.filter(id => id !== source.id)
                            }
                        }),
                        policy ? h('div', { class: 'source-fields' }, [
                            field(`order-${source.id}`, 'Item order', policy.order, value => { policy.order = value }, { options: [
                                ['source', 'Plex source order'], ...(source.config.mediaType === 'episode' ? [['episode', 'Season and episode']] : []), ['shuffle', 'Deterministic shuffle'],
                            ] }),
                            field(`exhausted-${source.id}`, 'When unaired items run out', policy.exhausted, value => { policy.exhausted = value },
                                { options: [['repeat', 'Repeat eligible items'], ['flex', 'Use Flex']] }),
                            number(`weight-${source.id}`, 'Mixing weight', policy.weight, value => { policy.weight = value }, { max: 1000000 }),
                            source.config.mediaType === 'episode' ? field(`seasons-${source.id}`, 'Seasons (comma-separated, empty for all)',
                                policy.seasonsText ?? (policy.seasons || []).join(', '), value => { policy.seasonsText = value }) : null,
                            source.config.mediaType === 'episode' ? checkbox(`specials-${source.id}`, 'Include specials in recipe',
                                policy.includeSpecials !== false, value => { policy.includeSpecials = value }) : null,
                        ]) : null,
                        policy ? h('div', { class: 'action-group' }, [
                            h('span', `Mixing position ${index + 1}`),
                            button('Move earlier', () => move(recipe.sources, index, -1), { disabled: index === 0, 'aria-label': `Move ${sourceName(source)} earlier` }),
                            button('Move later', () => move(recipe.sources, index, 1), { disabled: index === recipe.sources.length - 1, 'aria-label': `Move ${sourceName(source)} later` }),
                        ]) : null,
                    ])
                }),
                mode !== 'continuous' ? h('section', [
                    h('h3', mode === 'time-slots' ? 'Daily slots in the channel timezone' : 'Random slot choices'),
                    mode === 'time-slots' ? h('p', 'Missing spring-forward times are skipped. A repeated fall-back time runs once, at its first occurrence.') : null,
                    (recipe.slots || []).map((slot, index) => h('fieldset', { key: `${mode}-${index}` }, [
                        h('legend', `Slot ${index + 1}`),
                        h('div', { class: 'source-fields' }, mode === 'time-slots' ? [
                            field(`slot-time-${index}`, 'Local start time', integer(slot.minute, 0, 1439)
                                ? `${String(Math.floor(slot.minute / 60)).padStart(2, '0')}:${String(slot.minute % 60).padStart(2, '0')}` : '',
                            value => { slot.minute = /^\d{2}:\d{2}$/.test(value) ? Number(value.slice(0, 2)) * 60 + Number(value.slice(3)) : null }, { type: 'time', required: true, step: 60 }),
                        ] : [
                            number(`slot-duration-${index}`, 'Duration (minutes)', slot.durationMs === '' ? '' : slot.durationMs / 60000,
                                value => { slot.durationMs = value === '' ? '' : Math.round(value * 60000) }, { min: .001, max: 1440, step: 'any' }),
                            number(`slot-weight-${index}`, 'Slot weight', slot.weight, value => { slot.weight = value }, { max: 1000000 }),
                        ]),
                        h('div', { class: 'source-choices', role: 'group', 'aria-label': `Sources for slot ${index + 1}`,
                            tabindex: -1, 'aria-invalid': shown(`slot-sources-${index}`) ? 'true' : 'false',
                            'aria-describedby': shown(`slot-sources-${index}`) ? `${prefix}-slot-sources-${index}-error` : undefined,
                        }, recipe.sources.map(policy => {
                            const source = draft.sources.find(source => source.id === policy.id)
                            return checkbox(`slot-${index}-${source.id}`, sourceName(source), slot.sources.includes(source.id), value => {
                                slot.sources = value ? [...slot.sources, source.id] : slot.sources.filter(id => id !== source.id)
                            })
                        })),
                        shown(`slot-sources-${index}`) ? h('p', { class: 'source-error', id: `${prefix}-slot-sources-${index}-error` }, errors()[`slot-sources-${index}`]) : null,
                        button(`Remove slot ${index + 1}`, () => { recipe.slots.splice(index, 1); change('Remove recipe slot') }),
                    ])),
                    button('Add slot', () => {
                        if ((recipe.slots || []).length >= 256) return
                        recipe.slots.push(mode === 'time-slots' ? { minute: null, sources: recipe.sources.map(source => source.id) }
                            : { durationMs: 1800000, weight: 1, sources: recipe.sources.map(source => source.id) })
                        change('Add recipe slot')
                    }, { disabled: (recipe.slots || []).length >= 256 }),
                ]) : null,
            ]
        }
        function sourceControls() {
            const draft = props.draft, automation = props.status?.automation
            return [
                h('div', { class: 'action-group' }, [
                    button('Add Plex source', () => emit('browse'), { disabled: props.disabled || draft.sources.length >= 32 }),
                    button('Refresh saved status', () => { if (!props.busy) emit('refresh') },
                        { 'aria-disabled': props.busy ? 'true' : undefined }),
                ]),
                h('p', 'Follow source opts into hands-free future rebuilds after Save. Add once remains a copy. Source checks never replace the playing program.'),
                !draft.sources.length ? h('p', 'No followed sources. Add a Plex source, or keep using Add once in Programming.') : null,
                h('ul', { class: 'source-list' }, draft.sources.map(source => {
                    const saved = draft.base.sources.find(item => item.id === source.id)
                    const current = props.status?.sources.find(item => item.id === source.id)
                    return h('li', { key: source.id }, [
                        h('h3', sourceName(source)),
                        h('p', { class: 'source-muted' }, `${source.config.kind} ${source.config.key} · connection ${source.config.connectionId} · ${saved ? 'Saved source' : 'Not followed until Save'}`),
                        current ? h('dl', { class: 'source-facts' }, [
                            ...[['Unaired', current.counts.unaired], ['Imported', current.counts.imported],
                                ['Last success', dateText(current.lastSuccess)], ['Last attempt', dateText(current.lastAttempt)],
                                ['Next check', current.paused ? 'Paused' : dateText(current.nextCheckAt)]]
                                .map(([label, value]) => h('div', [h('dt', label), h('dd', String(value))])),
                        ]) : null,
                        current ? h('p', [
                            current.paused ? 'Saved access is paused. ' : current.checking ? 'Checking saved source. ' : current.initialized ? 'Complete catalog saved. ' : 'Waiting for first complete check. ',
                            current.lastError ? `Last check failed (${current.lastError}). Saved queues and last success are retained.` : '',
                        ]) : null,
                        saved ? h('p', `Check every ${source.config.refreshMinutes} minutes`) :
                            number(`cadence-${source.id}`, 'Check every (minutes)', source.config.refreshMinutes, value => { source.config.refreshMinutes = value }),
                        !saved && source.config.mediaType === 'episode' ? checkbox(`exclude-${source.id}`, 'Exclude specials from discovery',
                            source.config.excludeSpecials, value => { source.config.excludeSpecials = value }) : null,
                        h('div', { class: 'action-group' }, [
                            button(source.paused ? 'Resume after Save' : 'Pause after Save', () => { source.paused = !source.paused; change('Pause or resume source') }),
                            saved ? button('Check now', () => { if (!props.busy) emit('check', source.id) }, {
                                disabled: !current || current.paused || props.disabled,
                                'aria-disabled': props.busy ? 'true' : undefined,
                                'aria-label': `Check now: ${sourceName(source)}`,
                            }) : button('Remove unsaved follow', () => {
                                draft.sources.splice(draft.sources.indexOf(source), 1)
                                draft.recipe.sources = draft.recipe.sources.filter(policy => policy.id !== source.id)
                                for (const slot of draft.recipe.slots || []) slot.sources = slot.sources.filter(id => id !== source.id)
                                if (!draft.sources.length && !draft.base.recipe) { draft.recipe = null; draft.enabled = false }
                                change('Remove unsaved follow')
                            }),
                        ]),
                    ])
                })),
                h('section', { class: 'source-boundary' }, [
                    h('h3', 'Next rebuild'),
                    h('p', 'The saved recipe runs automatically. Nothing changes before the next broadcast day; the program crossing midnight finishes first. Ordinary manual edits do not pause following.'),
                    h('p', automation ? !automation.configured ? 'No saved recipe yet.' : !automation.enabled ? 'Saved automatic rebuilds are paused.'
                        : automation.waitingForSources ? 'Saved recipe is waiting for initial source checks.'
                            : automation.pending?.waitingForResume ? 'Waiting for on-demand resume, then the saved item finishes.'
                                : automation.pending ? `Earliest replacement: ${dateText(automation.pending.start ?? automation.pending.notBefore)}.`
                                    : 'No pending rebuild is saved.' : 'Saved rebuild status is unavailable.'),
                    automation?.lastError ? h('p', { class: 'source-error' }, `Preparation failed (${automation.lastError.code}); saved programming remains protected.`) : null,
                ]),
                h('p', { class: 'source-muted' }, 'Refresh status never replaces your draft. Check now checks only the saved source and can create a newer saved revision; compare explicitly before saving a stale draft.'),
            ]
        }
        return () => h('form', { class: 'modal-body source-editor', ref: root, 'aria-labelledby': `${prefix}-heading`,
            onSubmit: event => event.preventDefault() }, [
            h('h2', { id: `${prefix}-heading` }, props.view === 'sources' ? 'Followed Plex sources' : 'Reusable channel recipe'),
            h('p', { role: 'status', class: 'source-status' }, props.message || 'Source and recipe edits stay local until Update Channel.'),
            props.attempt && Object.keys(errors()).some(key => touched.value[key])
                ? h('p', { class: 'source-error', role: 'alert', tabindex: -1 }, Object.entries(errors()).find(([key]) => touched.value[key])[1]) : null,
            ...(props.view === 'sources' ? sourceControls() : ruleControls()),
        ])
    },
}

module.exports = { SourceEditor, draftForChannel, stageFollow, followConfig, editsForDraft, validateDraft, newId }
