const { h, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } = require('vue')
const { ToolHelp, WatermarkPreview } = require('../channel-help')
const { EditHistory } = require('./edit-history')
const { openDraftStore, decodeDraft } = require('./draft-store')
const EditDialog = require('./edit-dialog')
const { SourceEditor, draftForChannel, stageFollow, editsForDraft } = require('./source-editor')
const FillerDecision = require('./filler-decision')
const HardBreakSettings = require('./hard-break-settings')
const GeneratedSettings = require('./generated-settings')

const MAX_CHANNEL_NUMBER = 9999
const MAX_PROGRAMS = 50000
const MINUTE = 60000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const PAD_TIME_OPTIONS = Object.freeze([
    { key: 'allowed', id: -1, description: 'Allowed start times', allow5: false },
    { key: '30', id: 30, description: ':00, :30', allow5: false },
    { key: '15', id: 15, description: ':00, :15, :30, :45', allow5: false },
    { key: '60', id: 60, description: ':00', allow5: false },
    { key: '20', id: 20, description: ':00, :20, :40', allow5: false },
    { key: '10', id: 10, description: ':00, :10, :20, ..., :50', allow5: false },
    { key: '5', id: 5, description: ':00, :05, :10, ..., :55', allow5: false },
    { key: '60-5', id: 60, description: ':00, :05', allow5: true },
    { key: '30-5', id: 30, description: ':00, :05, :30, :35', allow5: true },
])

const CHANNEL_CHILD_CONTRACT = Object.freeze({
    programConfig: {
        props: ['visible', 'program'],
        emits: ['done'],
        done: 'done(program | null)',
    },
    flexConfig: {
        props: ['visible', 'offlineTitle', 'program'],
        emits: ['done'],
        done: 'done({ durationSeconds } | null)',
    },
    frequencyTweak: {
        props: ['visible', 'programs', 'message', 'modified'],
        emits: ['done'],
        done: 'done(frequencies | null)',
    },
    removeShows: {
        props: ['visible', 'programInfos', 'deleted'],
        emits: ['done'],
        done: 'done(showIds | null)',
    },
    plexLibrary: {
        props: ['plex', 'dizquetv', 'commonProgramTools', 'limit', 'height', 'visible', 'positionChoice', 'allowFollow'],
        emits: ['finish'],
        finish: 'finish(programs, insertPoint)',
    },
    channelRedirect: {
        props: ['visible', 'formTitle', 'program', 'dizquetv'],
        emits: ['done'],
        done: 'done(program | null)',
    },
    timeSlotsScheduleEditor: {
        props: ['dizquetv', 'getShowData', 'linker', 'onDone'],
        linker: 'linker(api) where api.startDialog(programs, limit, backup, instant)',
        done: 'onDone({ programs, startTime, schedule } | null)',
    },
    randomSlotsScheduleEditor: {
        props: ['dizquetv', 'getShowData', 'linker', 'onDone'],
        linker: 'linker(api) where api.startDialog(programs, limit, backup, instant)',
        done: 'onDone({ programs, startTime, schedule } | null)',
    },
})

const CHANNEL_CONFIG_DEPENDENCIES = Object.freeze({
    dizquetv: 'API client with channel, filler, ffmpeg-settings, and image-upload methods used by the editor.',
    plex: 'Plex API client passed to the injected library component.',
    getShowData: 'Program metadata classifier; required to preserve show-specific sorting and frequency tools.',
    commonProgramTools: 'Shared program ordering/deduplication/shuffle helpers used by programming tools.',
    childComponents: 'Optional injected Vue ports keyed by CHANNEL_CHILD_CONTRACT; schedule ports use linker/startDialog.',
})

function clone(value) {
    if (value === undefined) return undefined
    return JSON.parse(JSON.stringify(value))
}

function defaultWatermark() {
    return {
        enabled: false,
        position: 'bottom-right',
        width: 10,
        verticalMargin: 0,
        horizontalMargin: 0,
        duration: 0,
    }
}

function makeDefaultChannel(channels, baseUrl, now = new Date()) {
    const channel = {
        programs: [],
        watermark: defaultWatermark(),
        fillerCollections: [],
        guideFlexPlaceholder: '',
        fillerRepeatCooldown: 30 * MINUTE,
        fallback: [],
        guideMinimumDurationSeconds: 5 * 60,
        icon: `${baseUrl}/images/dizquetv.png`,
        groupTitle: 'dizqueTV',
        disableFillerOverlay: true,
        iconWidth: 120,
        iconDuration: 60,
        iconPosition: '2',
        startTime: new Date(now),
        offlinePicture: `${baseUrl}/images/generic-offline-screen.png`,
        offlineSoundtrack: '',
        offlineMode: 'pic',
        transcoding: { targetResolution: '' },
        onDemand: { isOnDemand: false, modulo: 1 },
    }
    channel.startTime.setMilliseconds(0)
    channel.startTime.setSeconds(0)
    channel.startTime.setMinutes(channel.startTime.getMinutes() < 30 ? 0 : 30)
    const numbers = (channels || []).map(c => Number(c.number)).filter(Number.isFinite)
    channel.number = numbers.length ? Math.max(...numbers) + 1 : 1
    channel.name = `Channel ${channel.number}`
    return channel
}

function anchorCurrentProgram(channel, now = new Date()) {
    const time = now.getTime()
    let start = new Date(channel.startTime).getTime()
    const durations = channel.programs.map(program => Number(program.duration))
    const total = durations.reduce((sum, duration) => sum + duration, 0)
    if (!Number.isFinite(time) || !Number.isFinite(start) ||
        !Number.isFinite(total) || total <= 0 ||
        durations.some(duration => !Number.isFinite(duration) || duration < 0)) return false
    const onDemand = channel.onDemand || {}
    if (onDemand.isOnDemand && onDemand.paused) {
        const offset = Number(onDemand.playedOffset)
        if (!Number.isFinite(offset) || offset < 0) return false
        start = time - offset
    }
    if (start > time) return false
    const elapsed = ((time - start) % total + total) % total
    let accumulated = 0
    let index = 0
    while (index < durations.length && accumulated + durations[index] <= elapsed) {
        accumulated += durations[index++]
    }
    if (index >= durations.length) return false
    channel.programs = channel.programs.slice(index).concat(channel.programs.slice(0, index))
    channel.startTime = new Date(time - (elapsed - accumulated))
    return true
}

function normalizeChannel(source, channels, baseUrl, now = new Date()) {
    const isNew = source == null
    const channel = isNew
        ? makeDefaultChannel(channels, baseUrl, now)
        : clone(source)
    if (channel._followedSources || channel._sourceAutomation) channel._sourceEditor = draftForChannel(channel)
    delete channel._followedSources
    delete channel._sourceAutomation
    const missingFallback = !isNew && channel.fallback == null
    channel.programs = Array.isArray(channel.programs) ? channel.programs : []
    channel.fillerCollections = Array.isArray(channel.fillerCollections) ? channel.fillerCollections : []
    channel.fallback = Array.isArray(channel.fallback) ? channel.fallback : []
    if (isNew) {
        channel.fillerRepeatCooldownMinutes = Number(channel.fillerRepeatCooldown || 0) / MINUTE
        channel.fillerCollections.forEach(filler => { filler.cooldownMinutes = Number(filler.cooldown || 0) / MINUTE })
        return { channel, isNew, originalNumber: undefined }
    }

    const originalNumber = channel.number
    channel.watermark = { ...defaultWatermark(), ...(channel.watermark || {}) }
    if (!channel.groupTitle) channel.groupTitle = 'dizqueTV'
    if (channel.fillerRepeatCooldown === undefined) channel.fillerRepeatCooldown = 30 * MINUTE
    channel.fillerRepeatCooldownMinutes = Number(channel.fillerRepeatCooldown || 0) / MINUTE
    channel.fillerCollections.forEach(filler => {
        filler.cooldownMinutes = Number(filler.cooldown || 0) / MINUTE
    })
    if (channel.offlinePicture === undefined) {
        channel.offlinePicture = `${baseUrl}/images/generic-offline-screen.png`
        channel.offlineSoundtrack = ''
    }
    if (missingFallback) {
        channel.fallback = []
        channel.offlineMode = 'pic'
    }
    if (channel.offlineMode === undefined) channel.offlineMode = 'pic'
    if (channel.disableFillerOverlay === undefined) channel.disableFillerOverlay = true
    if (channel.guideMinimumDurationSeconds === undefined ||
        Number.isNaN(Number(channel.guideMinimumDurationSeconds))) {
        channel.guideMinimumDurationSeconds = 5 * 60
    }
    if (!channel.transcoding || typeof channel.transcoding !== 'object') channel.transcoding = {}
    if (channel.transcoding.targetResolution == null) channel.transcoding.targetResolution = ''
    if (!channel.onDemand || typeof channel.onDemand !== 'object') channel.onDemand = {}
    if (typeof channel.onDemand.isOnDemand !== 'boolean') channel.onDemand.isOnDemand = false
    if (typeof channel.onDemand.modulo !== 'number') channel.onDemand.modulo = 1
    channel.startTime = channel.startTime instanceof Date
        ? new Date(channel.startTime)
        : new Date(channel.startTime)

    const originalProgramming = { startTime: new Date(channel.startTime), programs: clone(channel.programs) }
    const anchored = anchorCurrentProgram(channel, now)
    return { channel, isNew, originalNumber, originalProgramming, anchored }
}

function programmingSnapshot(channel) {
    return JSON.stringify({
        startTime: channel.startTime,
        programs: channel.programs.map(({ start, stop, $index, ...program }) => program),
    })
}

function decoratePrograms(channel) {
    let elapsed = 0
    let hasFlex = false
    channel.programs.forEach((program, index) => {
        program.start = new Date(channel.startTime.valueOf() + elapsed)
        program.$index = index
        elapsed += Number(program.duration || 0)
        program.stop = new Date(channel.startTime.valueOf() + elapsed)
        if (program.isOffline) hasFlex = true
    })
    channel.duration = elapsed
    return { duration: elapsed, endTime: new Date(channel.startTime.valueOf() + elapsed), hasFlex }
}

function findCurrentProgramIndex(viewport) {
    if (!viewport || typeof viewport.getBoundingClientRect !== 'function' ||
        typeof viewport.querySelectorAll !== 'function') return 0
    const bounds = viewport.getBoundingClientRect()
    const top = bounds.top
    const rows = Array.from(viewport.querySelectorAll('[data-program-index]'))
    const firstVisible = rows.find(row => {
        const rowBounds = row.getBoundingClientRect()
        return rowBounds.bottom > top && (bounds.bottom === undefined || rowBounds.top < bounds.bottom)
    })
    if (!firstVisible) return 0
    const index = Number(firstVisible.getAttribute('data-program-index'))
    return Number.isInteger(index) && index >= 0 ? index : 0
}

function getProgramWindow(scrollTop, viewportHeight, programCount, rowHeight = 24, overscan = 5) {
    const height = Number.isFinite(rowHeight) && rowHeight > 0 ? rowHeight : 24
    const count = Math.max(0, Number(programCount) || 0)
    const visibleCount = Math.ceil(Math.max(0, Number(viewportHeight) || 0) / height) + 2 * overscan
    const start = Math.min(Math.max(0, count - Math.max(visibleCount, 2 * overscan + 1)),
        Math.max(0, Math.floor(Math.max(0, Number(scrollTop) || 0) / height) - overscan))
    const end = Math.min(count, start + Math.max(visibleCount, 2 * overscan + 1))
    return {
        start,
        end,
        offsetTop: start * height,
        offsetBottom: (count - end) * height,
        rowHeight: height,
    }
}

function padSchedulePrograms(programs, startTime, paddingMinutes, allowFive = false) {
    const modulus = Number(paddingMinutes) * MINUTE || HOUR
    const regular = (programs || []).filter(program => !program.isOffline || program.type === 'redirect')
    let time = new Date(startTime).getTime()
    time -= time % modulus
    const alignedStart = time
    const result = []
    regular.forEach((program, index) => {
        result.push(program)
        time += Number(program.duration || 0)
        const minuteMark = time % modulus
        let remainder = (modulus - minuteMark) % modulus
        if ((index === regular.length - 1 && minuteMark !== 0) ||
            (minuteMark >= 15000 && remainder >= 15000)) {
            if (allowFive && minuteMark <= 5 * MINUTE) remainder = 5 * MINUTE - minuteMark
            if (remainder > 0) {
                result.push({ isOffline: true, duration: remainder })
                time += remainder
            }
        }
    })
    return { programs: result, startTime: new Date(alignedStart) }
}

function cyclicShufflePrograms(programs, getShowData, shuffle) {
    const items = shuffle(programs.slice())
    const memory = {}
    const grouped = new Map()
    const counts = new Map()
    items.forEach(program => {
        const info = resolveShowInfo(program, getShowData)
        if (!info.hasShow) return
        if (memory[info.showId] === undefined) memory[info.showId] = info.order
        const key = JSON.stringify({ id: info.showId, order: info.order })
        const duplicate = counts.get(key) || 0
        counts.set(key, duplicate + 1)
        if (!grouped.has(info.showId)) grouped.set(info.showId, [])
        grouped.get(info.showId).push({ duplicate, order: info.order, program })
    })
    const next = new Map()
    grouped.forEach((group, showId) => {
        group.sort((a, b) => a.duplicate - b.duplicate || a.order - b.order)
        const start = group.findIndex(item => item.order == memory[showId])
        next.set(showId, start < 0 ? 0 : start)
    })
    return items.map(program => {
        const info = resolveShowInfo(program, getShowData)
        if (!info.hasShow) return program
        const group = grouped.get(info.showId)
        const index = next.get(info.showId)
        next.set(info.showId, (index + 1) % group.length)
        return group[index].program
    })
}

function channelForSave(channel, now = new Date()) {
    const result = clone(channel)
    delete result._sourceEditor
    if (result.startTime instanceof Date) result.startTime = result.startTime.toJSON()
    result.fillerRepeatCooldown = Number(result.fillerRepeatCooldownMinutes) * MINUTE
    delete result.fillerRepeatCooldownMinutes
    result.fillerCollections = (result.fillerCollections || [])
        .filter(filler => filler.id !== 'none')
        .map(filler => {
            const saved = { ...filler, cooldown: Number(filler.cooldownMinutes) * MINUTE }
            delete saved.cooldownMinutes
            delete saved.percentage
            delete saved.options
            return saved
        })
    result.programs = (result.programs || []).map(program => {
        const saved = { ...program }
        delete saved.$index
        return saved
    })
    // Keep the UTC ISO value on the saved object, as Angular's JSON conversion
    // did; don't mutate the user's editing model during save/validation.
    if (!Number.isFinite(new Date(result.startTime).getTime())) result.startTime = now.toJSON()
    return result
}

function validURL(url) {
    return /^(ftp|http|https):\/\/[^ "]+$/.test(url)
}

function validateChannel(channel, channels, isNew, originalNumber, now = new Date(), allowEmpty = false) {
    const errors = {}
    const usedNumbers = (channels || []).map(item => Number(item.number))
    const numberText = channel.number == null ? '' : String(channel.number)
    const number = Number.parseInt(numberText, 10)
    const startTime = channel.startTime instanceof Date ? channel.startTime : new Date(channel.startTime)
    if (numberText === '') errors.number = 'Select a channel number'
    else if ((isNew || Number(channel.number) !== Number(originalNumber)) && usedNumbers.includes(number)) {
        errors.number = 'Channel number already in use.'
    } else if (!/^(([1-9][0-9]*)|(0))$/.test(numberText) || number < 0 || number > MAX_CHANNEL_NUMBER) {
        errors.number = 'Invalid channel number.'
    } else if (channel.name == null || channel.name === '') errors.name = 'Enter a channel name.'
    else if (channel.icon != null && channel.icon !== '' && !validURL(channel.icon)) errors.icon = 'Please enter a valid image URL. Or leave blank.'
    else if (channel.overlayIcon && !validURL(channel.icon)) errors.icon = 'Please enter a valid image URL. Cant overlay an invalid image.'
    else if (Number.isNaN(startTime.getTime()) || startTime > now) {
        errors.startTime = 'Start time must not be set in the future.'
    } else if (!Array.isArray(channel.programs) || (!allowEmpty && channel.programs.length === 0)) {
        errors.programs = 'No programs have been selected. Select at least one program.'
    } else if (channel.watermark && channel.watermark.enabled && !validNumber(channel.watermark.width, 0.01, 100)) {
        errors.watermark = 'Please include a valid watermark width.'
    } else if (channel.watermark && channel.watermark.enabled && !validNumber(channel.watermark.verticalMargin, 0, 100)) {
        errors.watermark = 'Please include a valid watermark vertical margin.'
    } else if (channel.watermark && channel.watermark.enabled && !validNumber(channel.watermark.horizontalMargin, 0, 100)) {
        errors.watermark = 'Please include a valid watermark horizontal margin.'
    } else if (channel.watermark && channel.watermark.enabled &&
        Number(channel.watermark.width) + Number(channel.watermark.horizontalMargin) > 100) {
        errors.watermark = 'Horizontal margin + width should not exceed 100.'
    } else if (channel.watermark && channel.watermark.enabled && !validNumber(channel.watermark.duration, 0)) {
        errors.watermark = 'Please include a valid watermark duration.'
    } else if (channel.offlineMode === 'pic' && channel.offlinePicture && !validURL(channel.offlinePicture)) {
        errors.picture = 'Please enter a valid picture URL or leave blank.'
    } else if (channel.offlineMode === 'pic' && channel.offlineSoundtrack && !validURL(channel.offlineSoundtrack)) {
        errors.sound = 'Please enter a valid soundtrack URL or leave blank.'
    } else if (channel.offlineMode !== 'pic' && (!Array.isArray(channel.fallback) || channel.fallback.length === 0)) {
        errors.fallback = 'Either add a fallback clip or change the fallback mode to Picture.'
    }
    const errorTab = errors.number || errors.name || errors.icon ? 'basic'
        : errors.startTime || errors.programs ? 'programming'
            : errors.watermark ? 'ffmpeg' : errors.fallback || errors.picture || errors.sound ? 'flex' : undefined
    if (errorTab) errors.tab = errorTab
    errors.any = Object.keys(errors).length > 0
    return errors
}

function validNumber(value, lower, upper) {
    if (value === null || value === undefined || value === '' || !Number.isFinite(Number(value))) return false
    const number = Number(value)
    return (lower === undefined || number >= lower) && (upper === undefined || number <= upper)
}

function dateInputValue(value) {
    const date = value instanceof Date ? value : new Date(value)
    if (Number.isNaN(date.getTime())) return ''
    const local = new Date(date.getTime() - date.getTimezoneOffset() * MINUTE)
    return local.toISOString().slice(0, 16)
}

function parseDateInput(value) {
    return new Date(value)
}

function resolveShowInfo(program, getShowData) {
    if (typeof getShowData !== 'function') return { hasShow: false }
    return getShowData(program) || { hasShow: false }
}

module.exports = {
    name: 'ChannelConfig',
    CHANNEL_CHILD_CONTRACT,
    props: {
        visible: { type: Boolean, default: true },
        channels: { type: Array, default: () => [] },
        channel: { type: Object, default: null },
        onDone: { type: Function, required: true },
        editorContext: { type: Object, default: null },
        dizquetv: { type: Object, required: true },
        plex: { type: Object, default: null },
        resolutionOptions: { type: Object, default: null },
        getShowData: { type: Function, default: null },
        commonProgramTools: { type: Object, default: null },
        childComponents: { type: Object, default: () => ({}) },
    },
    emits: ['done', 'update:visible'],
    setup(props, { emit, slots }) {
        const protocol = typeof location !== 'undefined' && location.protocol ? location.protocol.slice(0, -1) : 'http'
        const host = typeof location !== 'undefined' && location.host ? location.host : 'localhost'
        const baseUrl = `${protocol}://${host}`
        const initial = normalizeChannel(props.channel, props.channels, baseUrl)
        const channel = reactive(initial.channel)
        const sourceSupported = Boolean(props.editorContext && props.dizquetv.getChannelSources)
        if (sourceSupported && !channel._sourceEditor) channel._sourceEditor = draftForChannel(channel)
        const sourceStatus = ref(null), sourceBusy = ref(false), sourceDisabled = ref(false)
        const sourceMessage = ref(''), sourceAttempt = ref(0)
        const isNewChannel = ref(initial.isNew)
        const originalNumber = ref(initial.originalNumber)
        const tab = ref(initial.isNew ? 'basic' : 'programming')
        const generatedVisited = ref(false)
        const error = ref({})
        const saving = ref(false)
        const showTools = ref(false)
        const advancedTools = ref(false)
        const showHelp = ref(false)
        const selectedProgram = ref(null)
        const selectedOffline = ref(null)
        const selectedRedirect = ref(null)
        const selectedPrograms = ref(null)
        const fallbackVisible = ref(false)
        const libraryVisible = ref(false)
        const frequencies = ref([])
        const frequencyMessage = ref('')
        const showRemover = ref(false)
        const removablePrograms = ref([])
        const deletedProgramNames = ref([])
        const scheduleMode = ref(null)
        const scheduleInstant = ref(false)
        const currentStartIndex = ref(0)
        const programListViewport = ref(null)
        const programRowHeight = ref(24)
        const programScrollVersion = ref(0)
        const fillerOptions = ref([])
        const resolutions = ref([{ id: '', description: '(Use global setting)' }])
        const knownChannels = ref([])
        const loadingChannels = ref(true)
        const disposed = ref(false)
        const sizeLimit = ref(MAX_PROGRAMS)
        const blockCount = ref(1)
        const randomizeBlockShuffle = ref(false)
        const replicaCount = ref(2)
        const randomReplicaCount = ref(2)
        const paddingMode = ref('allowed')
        const breakAfter = ref(30)
        const minBreakSize = ref(30)
        const maxBreakSize = ref(120)
        const rerunStart = ref(0)
        const rerunBlockSize = ref(6)
        const rerunRepeats = ref(2)
        const nightStart = ref(20)
        const nightEnd = ref(6)
        const atNightStart = ref(-1)
        const atNightEnd = ref(-1)
        const atNightChannelNumber = ref(-1)
        const slideDuration = ref(MINUTE)
        const screen = reactive({ width: 1920, height: 1080 })
        const episodeMemory = ref({ saved: false })
        const toolsPosition = ref('right')
        const programListHeight = ref(30)
        const endTime = ref(new Date())
        const hasFlex = ref(false)
        const timeSlots = ref(null)
        const randomSlots = ref(null)
        const timeSlotsApi = ref(null)
        const randomSlotsApi = ref(null)
        const redirectTitle = ref('')
        const libraryLimit = ref(MAX_PROGRAMS)
        const channelsForSelect = props.channels
        const maxReplicas = () => channel.programs.length ? Math.floor(sizeLimit.value / channel.programs.length) : 1

        function refreshDuration() {
            const summary = decoratePrograms(channel)
            endTime.value = summary.endTime
            hasFlex.value = summary.hasFlex
            libraryLimit.value = Math.max(0, sizeLimit.value - channel.programs.length)
            if (editHistory && !restoring && !calculating) recordEdit('Programming edit')
        }
        let editHistory = null
        let restoring = false
        let calculating = false
        let draftStore = null
        let draftEvents = null
        let draftTimer = null
        let fieldTimer = null
        let draftWrites = Promise.resolve()
        let recoveredDraft = null
        let leaving = false
        let pendingNavigation = null
        const owner = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`
        const historyVersion = ref(0)
        const dirty = ref(false)
        const editDialog = ref(null)
        const query = ref('')
        const searchMatches = ref([])
        const matchIndex = ref(-1)
        const draftStatus = ref('')
        const availableDrafts = ref([])
        const conflict = ref(false)
        refreshDuration()
        editHistory = new EditHistory(channel)
        const openedState = editHistory.current
        const undoUnavailable = editHistory.memory([openedState]) > editHistory.bytes
        const draftChannel = props.editorContext && (props.editorContext.id || `new-${channel.number}`)
        const draftKey = props.editorContext && `${props.editorContext.instance}:${draftChannel}:${owner}`
        const initialProgrammingSnapshot = programmingSnapshot(channel)
        const initialOnDemand = JSON.stringify(channel.onDemand)
        const openedAt = Date.now()
        const initiallyPaused = Boolean(channel.onDemand.isOnDemand && channel.onDemand.paused)
        const anchoredStartTime = channel.startTime.getTime()
        watch(() => channel.startTime, refreshDuration)

        async function refreshSources() {
            if (!sourceSupported || sourceBusy.value || disposed.value) return
            sourceBusy.value = true
            try {
                const status = await props.dizquetv.getChannelSources(originalNumber.value ?? channel.number)
                if (disposed.value) return
                if (status.id !== props.editorContext.id || status.instance !== props.editorContext.instance) {
                    sourceDisabled.value = true
                    sourceMessage.value = 'This number belongs to a different saved channel. Export your draft and reopen it.'
                    return
                }
                sourceStatus.value = status
                sourceDisabled.value = false
                const stale = status.revision !== props.editorContext.revision
                if (stale) conflict.value = true
                sourceMessage.value = stale
                    ? 'A newer saved revision exists. Your draft is unchanged; use Compare latest saved version before saving.'
                    : `Saved status retrieved ${new Date().toLocaleTimeString()}. Draft rules are unchanged.`
            } catch (problem) {
                if (disposed.value) return
                const status = problem.status || problem.response?.status
                const code = problem.data?.error || problem.response?.data?.error
                sourceDisabled.value = status === 503 && code === 'SOURCE_API_DISABLED'
                sourceMessage.value = sourceDisabled.value
                    ? 'Source automation is not enabled on this server. Existing Add once and channel editing still work.'
                    : status === 404 && !props.editorContext.id
                        ? 'New channel: Follow and recipe choices save together with the channel.'
                        : 'Unable to refresh saved status. Previously retrieved counts may be stale; your draft is retained.'
            } finally { sourceBusy.value = false }
        }
        async function checkSource(id) {
            if (sourceBusy.value || saving.value || sourceDisabled.value) return
            sourceBusy.value = true
            let result
            try {
                result = await props.dizquetv.checkChannelSource(originalNumber.value, id, {
                    id: props.editorContext.id, revision: props.editorContext.revision, instance: props.editorContext.instance,
                })
            } catch (problem) {
                if (!disposed.value) {
                    if ((problem.status || problem.response?.status) === 409) conflict.value = true
                    result = { failed: true }
                }
            } finally { sourceBusy.value = false }
            if (disposed.value) return
            await refreshSources()
            sourceMessage.value = `${result?.failed ? 'Check failed. Saved queues and your draft are retained.' : `Check completed: ${result.added} new items queued.`} ${sourceMessage.value}`
        }
        function recordEdit(label = 'Edit channel') {
            if (!editHistory || restoring || calculating) return
            const changed = editHistory.push(channel, label)
            const wasDirty = dirty.value
            dirty.value = !editHistory.same(openedState, editHistory.current)
            if (changed) {
                historyVersion.value++
                updateSearch()
            }
            if (changed || dirty.value !== wasDirty) scheduleDraft()
        }
        function updateSearch() {
            const text = query.value.trim().toLocaleLowerCase()
            searchMatches.value = text ? channel.programs.flatMap((program, index) =>
                [program.title, program.showTitle, programTitle(program)].filter(Boolean).join(' ').toLocaleLowerCase().includes(text) ? [index] : []) : []
            matchIndex.value = searchMatches.value.length ? 0 : -1
        }
        async function jumpMatch(delta = 0) {
            const matches = searchMatches.value
            if (!matches.length) return
            matchIndex.value = (matchIndex.value + delta + matches.length) % matches.length
            const viewport = programListViewport.value
            const index = matches[matchIndex.value]
            if (!viewport) return
            viewport.scrollTop = index * programRowHeight.value
            updateCurrentStartIndex(viewport)
            await nextTick()
            const row = viewport.querySelector(`[data-program-index="${index}"]`)
            if (row && row.focus) row.focus({ preventScroll: true })
        }
        function undoEdit(backward) {
            clearTimeout(fieldTimer)
            recordEdit('Edit channel field')
            restoring = true
            if (editHistory.move(channel, backward)) {
                refreshDuration()
                historyVersion.value++
                dirty.value = !editHistory.same(openedState, editHistory.current)
                updateSearch()
                scheduleDraft()
            }
            restoring = false
        }
        function previewAction(label, action) {
            if (calculating) return action()
            clearTimeout(fieldTimer)
            recordEdit('Edit channel field')
            const before = editHistory.capture(channel)
            calculating = true
            try {
                action()
                const after = editHistory.capture(channel)
                editHistory.restore(channel, before)
                refreshDuration()
                if (!editHistory.same(before, after)) editDialog.value = { kind: 'preview', label, before, after }
            } catch (problem) {
                editHistory.restore(channel, before)
                refreshDuration()
                error.value = { any: true, programs: problem.message || 'Unable to preview this operation.' }
            } finally { calculating = false }
        }
        function applyEditState(state, label) {
            const before = editHistory.current
            restoring = true
            editHistory.restore(channel, state)
            if (sourceSupported && !channel._sourceEditor) channel._sourceEditor = draftForChannel(props.channel || {})
            refreshDuration()
            editHistory.current = before
            restoring = false
            recordEdit(label)
            editDialog.value = null
        }
        function scheduleDraft() {
            if (!props.editorContext) return
            clearTimeout(draftTimer)
            draftStatus.value = dirty.value ? 'Unsaved changes - storing browser draft...' : ''
            draftTimer = setTimeout(() => { persistDraft().catch(() => {}) }, 750)
        }
        function persistDraft() {
            clearTimeout(draftTimer)
            draftWrites = draftWrites.catch(() => {}).then(async () => {
                if (!dirty.value) {
                    if (draftStore) await draftStore.remove(draftKey)
                    return true
                }
                if (!draftStore) throw new Error('Browser draft storage is unavailable. Export your work before leaving.')
                const value = editHistory.value(editHistory.capture(channel))
                await draftStore.put({
                    key: draftKey, instance: props.editorContext.instance, channel: draftChannel, owner,
                    base: { ...props.editorContext }, name: channel.name, programs: channel.programs.length,
                }, value)
                if (draftEvents) draftEvents.postMessage({ instance: props.editorContext.instance, channel: draftChannel, owner })
                draftStatus.value = 'Unsaved changes - draft saved in this browser'
                return true
            }).catch(problem => {
                draftStatus.value = `Draft NOT stored: ${problem.message || 'Browser storage failed.'}`
                throw problem
            })
            return draftWrites
        }
        async function clearDraft() {
            clearTimeout(draftTimer)
            await draftWrites.catch(() => {})
            if (draftStore) {
                await draftStore.remove(draftKey)
                if (recoveredDraft) await draftStore.remove(recoveredDraft.key, recoveredDraft.updatedAt)
                if (draftEvents) draftEvents.postMessage({ instance: props.editorContext.instance, channel: draftChannel, owner })
            }
        }
        async function loadDrafts() {
            if (!props.editorContext) return
            try {
                draftStore = await openDraftStore()
                if (disposed.value) { draftStore.close(); return }
                availableDrafts.value = await draftStore.list(props.editorContext.instance, draftChannel)
                if (disposed.value) { draftStore.close(); return }
                if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
                    draftEvents = new BroadcastChannel('dizquetv-channel-drafts')
                    draftEvents.onmessage = event => {
                        const message = event.data
                        if (!disposed.value && message && message.instance === props.editorContext.instance &&
                            message.channel === draftChannel && message.owner !== owner) {
                            draftStore.list(props.editorContext.instance, draftChannel).then(records => {
                                availableDrafts.value = records.filter(record => record.owner !== owner)
                            }, () => {})
                        }
                    }
                }
                if (dirty.value) scheduleDraft()
                else draftStatus.value = 'Changes stay local until Save'
            } catch (problem) { draftStatus.value = `Draft recovery unavailable: ${problem.message}` }
        }
        async function recoverDraft(meta) {
            try {
                const draft = await draftStore.get(meta.key)
                if (!draft || draft.schema !== 1 || draft.instance !== props.editorContext.instance || draft.channel !== draftChannel) throw new Error('This draft does not match this channel or instance.')
                let value
                try { value = decodeDraft(draft.value) }
                catch (problem) {
                    if (problem.code !== 'DRAFT_PLEX_AUTH_REQUIRED' || !props.dizquetv.getPlexServers) throw problem
                    value = decodeDraft(draft.value, await props.dizquetv.getPlexServers())
                }
                editDialog.value = {
                    kind: 'preview', label: 'Recover browser draft', before: editHistory.capture(channel),
                    after: editHistory.capture(value), draft,
                    stale: draft.base.revision !== props.editorContext.revision,
                }
            } catch (problem) { dialogFailure(`Unable to recover draft: ${problem.message}`) }
        }
        async function savedVersions() {
            try {
                const result = await props.dizquetv.getChannelVersions(props.editorContext.id)
                editDialog.value = { kind: 'versions', versions: result.versions }
            } catch (problem) { dialogFailure(`Unable to load saved versions: ${problem.message}`) }
        }
        async function compareVersion(version) {
            try {
                const saved = await props.dizquetv.getChannelVersion(props.editorContext.id, version.revision)
                const normalized = normalizeChannel(saved, channelsForSelect, baseUrl).channel
                if (sourceSupported) normalized._sourceEditor = draftForChannel(channel)
                editDialog.value = { kind: 'preview', label: 'Open saved version as draft',
                    before: editHistory.capture(channel), after: editHistory.capture(normalized) }
            } catch (problem) { dialogFailure(`Unable to load saved version: ${problem.message}`) }
        }
        function dialogFailure(message) {
            draftStatus.value = message
            if (editDialog.value) editDialog.value.message = message
        }
        function exportDraft() {
            const exported = { ...channelForSave(channel),
                ...(channel._sourceEditor ? { _sourceEditor: clone(channel._sourceEditor) } : {}) }
            const url = URL.createObjectURL(new Blob([JSON.stringify(exported, null, 2)], { type: 'application/json' }))
            const link = document.createElement('a')
            link.href = url; link.download = `channel-${channel.number}-draft.json`; link.click()
            setTimeout(() => URL.revokeObjectURL(url), 1000)
        }
        function cancelDialog() {
            editDialog.value = null
            if (pendingNavigation) { pendingNavigation.cancel(); pendingNavigation = null }
        }
        async function leaveEditor(decision) {
            try {
                if (decision === 'keep') await persistDraft()
                else await clearDraft()
                leaving = true
                dirty.value = false
                const navigation = pendingNavigation
                pendingNavigation = null
                editDialog.value = null
                await finish(undefined, true)
                if (navigation) navigation.proceed()
            } catch (problem) {
                draftStatus.value = `Unable to close safely: ${problem.message}`
                if (editDialog.value) editDialog.value.message = draftStatus.value
            }
        }
        async function compareLatest() {
            try {
                const latest = await props.dizquetv.getChannelEditor(originalNumber.value == null ? channel.number : originalNumber.value)
                if (!latest.channel) throw new Error('The saved channel was deleted. Export your draft before reopening.')
                if (latest.id !== props.editorContext.id || latest.instance !== props.editorContext.instance) {
                    throw new Error('This number now belongs to a different channel or instance. Export your draft and reopen it at an available number.')
                }
                editDialog.value = {
                    kind: 'preview', label: 'Review edits against newer saved version',
                    before: editHistory.capture(normalizeChannel(latest.channel, channelsForSelect, baseUrl).channel),
                    after: editHistory.capture(channel),
                    latest: { id: latest.id, revision: latest.revision, instance: latest.instance },
                }
            } catch (problem) { draftStatus.value = `Unable to compare: ${problem.message}` }
        }

        function child(name, childProps, handlers) {
            const Component = props.childComponents && props.childComponents[name]
            if (!Component) {
                return slots[`child-${name}`] ? slots[`child-${name}`]({
                    ...childProps,
                    ...handlers,
                    contract: CHANNEL_CHILD_CONTRACT[name],
                }) : null
            }
            const events = {}
            Object.entries(handlers || {}).forEach(([event, handler]) => {
                events[`on${event[0].toUpperCase()}${event.slice(1)}`] = handler
            })
            return h(Component, { ...childProps, ...events })
        }

        function finishChildProgram(program) {
            if (program) {
                const index = selectedProgram.value
                if (index != null && channel.programs[index]) channel.programs[index] = clone(program)
            }
            selectedProgram.value = null
            selectedPrograms.value = null
            refreshDuration()
        }
        function finishOffline(result) {
            if (result && Number.isFinite(Number(result.durationSeconds))) {
                const target = channel.programs[selectedProgram.value]
                if (target) {
                    target.duration = Number(result.durationSeconds) * 1000
                    target.isOffline = true
                }
            }
            selectedOffline.value = null
            refreshDuration()
        }
        function finishRedirect(program) {
            if (program) {
                if (selectedProgram.value == null) channel.programs.push(clone(program))
                else channel.programs.splice(selectedProgram.value, 1, clone(program))
            }
            selectedRedirect.value = null
            refreshDuration()
        }
        function finishAddingOffline(result) {
            if (result && Number.isFinite(Number(result.durationSeconds))) {
                channel.programs.push({ isOffline: true, duration: Number(result.durationSeconds) * 1000 })
            }
            selectedOffline.value = null
            refreshDuration()
        }
        function setTab(value) {
            tab.value = value
            if (value === 'generated') generatedVisited.value = true
        }
        function openProgram(index) {
            selectedProgram.value = index
            const program = channel.programs[index]
            if (program.isOffline && program.type === 'redirect') {
                redirectTitle.value = 'Edit Redirect'
                selectedRedirect.value = clone(program)
            } else if (program.isOffline) {
                selectedOffline.value = { durationSeconds: Math.ceil(program.duration / 1000) }
            } else {
                selectedPrograms.value = clone(program)
            }
        }
        function moveProgram(from, to) {
            if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= channel.programs.length) return
            const [program] = channel.programs.splice(from, 1)
            channel.programs.splice(Math.max(0, Math.min(to, channel.programs.length)), 0, program)
            refreshDuration()
        }
        function removeProgram(index) {
            channel.programs.splice(index, 1)
            refreshDuration()
        }
        function importPrograms(programs, insertPoint = 'end', followed = []) {
            const imported = clone(Array.isArray(programs) ? programs.slice(0, libraryLimit.value) : [])
            imported.forEach(program => { delete program.commercials })
            if (insertPoint === 'start') channel.programs.unshift(...imported)
            else if (insertPoint === 'current') channel.programs.splice(currentStartIndex.value, 0, ...imported)
            else channel.programs.push(...imported)
            if (sourceSupported && followed.length) {
                for (const config of followed) stageFollow(channel._sourceEditor, config)
                tab.value = 'sources'
            }
            refreshDuration()
            libraryVisible.value = false
        }
        function updateCurrentStartIndex(viewport = programListViewport.value) {
            if (!viewport) return
            const firstRow = viewport.querySelector && viewport.querySelector('[data-program-index]')
            const measuredHeight = firstRow && firstRow.getBoundingClientRect
                ? firstRow.getBoundingClientRect().height : 0
            if (measuredHeight > 0) programRowHeight.value = measuredHeight
            else if (typeof document !== 'undefined' && typeof getComputedStyle === 'function') {
                const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
                if (Number.isFinite(rem)) programRowHeight.value = 1.5 * rem
            }
            currentStartIndex.value = findCurrentProgramIndex(viewport)
            programScrollVersion.value++
        }
        function showPlexLibrary() {
            updateCurrentStartIndex()
            libraryVisible.value = true
        }
        function importFallback(programs) {
            if (Array.isArray(programs) && programs.length) {
                channel.fallback = clone(programs.slice(0, 1))
                channel.fallback[0].commercials = []
            }
            fallbackVisible.value = false
            recordEdit('Change fallback')
        }
        function reorderFallback(from, to) {
            const [item] = channel.fallback.splice(from, 1)
            channel.fallback.splice(to, 0, item)
            recordEdit('Reorder fallback')
        }
        function mutatePrograms(action) {
            const tools = props.commonProgramTools
            if (action === 'wipe') {
                channel.programs = []
                refreshDuration()
                return
            }
            if (!tools) return
            const current = channel.programs
            const offline = current.filter(program => program.isOffline && program.type !== 'redirect')
            const regular = current.filter(program => !program.isOffline || program.type === 'redirect')
            if (action === 'sort') channel.programs = tools.sortShows(regular)
            else if (action === 'date') channel.programs = tools.sortByDate(regular)
            else if (action === 'duplicates') channel.programs = tools.removeDuplicates(current)
            else if (action === 'flex') channel.programs = regular
            else if (action === 'specials') channel.programs = tools.removeSpecials(current)
            else if (action === 'random') channel.programs = tools.shuffle(current.slice())
            else if (action === 'wipe') channel.programs = []
            else if (action === 'remove-flex') channel.programs = regular.concat(offline)
            refreshDuration()
        }
        function toggleTools() {
            showTools.value = !showTools.value
            if (typeof localStorage !== 'undefined') localStorage.setItem('channel-tools', showTools.value ? 'on' : 'off')
        }
        function toggleAdvancedTools() {
            advancedTools.value = !advancedTools.value
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem('channel-programming-advanced-tools', advancedTools.value ? 'show' : 'hide')
            }
        }
        function removeShows(showIds) {
            if (showIds && props.editorContext && !calculating) return previewAction('Remove shows', () => removeShows(showIds))
            if (showIds === null) {
                showRemover.value = false
                return
            }
            const removed = new Set(showIds || [])
            channel.programs = channel.programs.filter(program => {
                const data = resolveShowInfo(program, props.getShowData)
                return !data.hasShow || !removed.has(data.showId)
            })
            showRemover.value = false
            refreshDuration()
        }
        function collectShows() {
            const seen = new Set()
            removablePrograms.value = channel.programs.map(program => resolveShowInfo(program, props.getShowData))
                .filter(info => info.hasShow && !seen.has(info.showId) && seen.add(info.showId))
                .map(info => ({ id: info.showId, displayName: info.showDisplayName }))
            deletedProgramNames.value = []
            showRemover.value = true
        }
        function addFlex(seconds = 600) {
            selectedProgram.value = null
            selectedOffline.value = { durationSeconds: seconds }
        }
        function addRedirect() {
            selectedProgram.value = null
            redirectTitle.value = 'Add Redirect'
            selectedRedirect.value = { isOffline: true, type: 'redirect', duration: HOUR }
        }
        function savePositions() {
            const memory = { saved: true }
            channel.programs.forEach(program => {
                const data = resolveShowInfo(program, props.getShowData)
                if (data.hasShow && memory[data.showId] === undefined) memory[data.showId] = data.order
            })
            episodeMemory.value = memory
        }
        function cyclicShuffle() {
            if (!props.commonProgramTools) return
            channel.programs = cyclicShufflePrograms(
                channel.programs,
                props.getShowData,
                items => props.commonProgramTools.shuffle(items)
            )
            refreshDuration()
        }
        function recoverPositions() {
            if (!episodeMemory.value.saved) return
            const groups = new Map()
            const counts = new Map()
            channel.programs.forEach(program => {
                const data = resolveShowInfo(program, props.getShowData)
                if (!data.hasShow) return
                const key = `${data.showId}|${data.order}`
                const index = counts.get(key) || 0
                counts.set(key, index + 1)
                if (!groups.has(data.showId)) groups.set(data.showId, [])
                groups.get(data.showId).push({ index, order: data.order, program })
            })
            const next = new Map()
            groups.forEach((items, showId) => {
                items.sort((a, b) => a.index - b.index || a.order - b.order)
                let position = items.findIndex(item => item.order == episodeMemory.value[showId])
                if (position < 0) position = 0
                next.set(showId, position)
            })
            channel.programs = channel.programs.map(program => {
                const info = resolveShowInfo(program, props.getShowData)
                if (!info.hasShow) return program
                const items = groups.get(info.showId)
                const position = next.get(info.showId)
                next.set(info.showId, (position + 1) % items.length)
                return items[position].program
            })
            refreshDuration()
        }
        function blockShuffle(blockCount, randomize) {
            if (typeof props.getShowData !== 'function') return
            const shows = new Map()
            const movies = []
            channel.programs.forEach(program => {
                const info = resolveShowInfo(program, props.getShowData)
                if (!info.hasShow) return
                if (info.showId === 'movie.') movies.push(program)
                else {
                    if (!shows.has(info.showId)) shows.set(info.showId, [])
                    shows.get(info.showId).push(program)
                }
            })
            const keys = Array.from(shows.keys())
            const result = []
            let index = 0
            while (keys.length) {
                const key = keys[index]
                const group = shows.get(key)
                result.push(...group.splice(0, Math.max(1, Math.floor(Number(blockCount) || 1))))
                if (!group.length) keys.splice(index, 1)
                else if (!randomize) index++
                if (keys.length) {
                    if (randomize) {
                        const next = Math.floor(Math.random() * (keys.length - (group.length && keys.length > 1 ? 1 : 0)))
                        index = group.length && keys.length > 1 && next >= index ? next + 1 : next
                    } else index %= keys.length
                }
            }
            channel.programs = result.concat(movies)
            refreshDuration()
        }
        function equalizeShows(weights = {}) {
            if (typeof props.getShowData !== 'function') return
            const source = props.commonProgramTools
                ? props.commonProgramTools.removeDuplicates(channel.programs.map(clone))
                : channel.programs
            const groups = new Map()
            source.forEach(program => {
                if (program.isOffline && program.type !== 'redirect') return
                const info = resolveShowInfo(program, props.getShowData)
                const id = info.hasShow ? info.showId : 'movie.'
                if (!groups.has(id)) groups.set(id, { total: 0, programs: [] })
                const group = groups.get(id)
                group.total += Number(program.duration || 0)
                group.programs.push(program)
            })
            let maximum = 0
            groups.forEach((group, id) => {
                group.total = Math.max(1, Math.ceil(group.total / (Number(weights[id]) || 3)))
                maximum = Math.max(maximum, group.total)
            })
            const factor = Array.from(groups.values()).every(group => Math.floor(maximum * 2 / group.total) % 2 === 0) ? 1 : 2
            const result = []
            let tooLarge = false
            groups.forEach(group => {
                const copies = Math.max(1, Math.floor(maximum * factor / group.total))
                if (copies * group.programs.length + result.length > sizeLimit.value) {
                    tooLarge = true
                    return
                }
                for (let i = 0; i < copies; i++) result.push(...group.programs.map(clone))
            })
            if (tooLarge) {
                error.value = { any: true, tab: 'programming', programs: 'Balanced lineup exceeds the program limit.' }
                return
            }
            channel.programs = result
            refreshDuration()
        }
        function replicate(count, shouldShuffle = false) {
            const repetitions = Math.max(1, Math.min(Math.floor(Number(count) || 1), maxReplicas()))
            const base = channel.programs.map(clone)
            if (shouldShuffle && props.commonProgramTools) props.commonProgramTools.shuffle(base)
            channel.programs = Array.from({ length: repetitions }, () => base.map(clone)).flat()
            if (shouldShuffle && props.commonProgramTools) {
                const chunk = base.length
                for (let i = 0; i < repetitions; i++) {
                    const start = i * chunk
                    const middle = start + Math.floor(chunk / 2)
                    props.commonProgramTools.shuffle(channel.programs, start, middle)
                    props.commonProgramTools.shuffle(channel.programs, middle, start + chunk)
                }
            }
            refreshDuration()
        }
        function addBreaks(afterMinutes, minDurationSeconds, maxDurationSeconds) {
            const programs = channel.programs
            if (!programs.length) return
            if (!Number.isFinite(Number(afterMinutes)) || Number(afterMinutes) <= 0 ||
                !Number.isFinite(Number(minDurationSeconds)) || Number(minDurationSeconds) <= 0 ||
                !Number.isFinite(Number(maxDurationSeconds)) || Number(maxDurationSeconds) < Number(minDurationSeconds)) {
                error.value = { any: true, tab: 'programming', programs: 'Enter valid break intervals and durations.' }
                return
            }
            const after = Number(afterMinutes) * MINUTE + 5000
            const result = []
            let elapsed = 0
            programs.forEach(program => {
                if (program.isOffline && program.type !== 'redirect') elapsed = 0
                else {
                    if (elapsed + program.duration >= after) {
                        elapsed = 0
                        const minimum = Number(minDurationSeconds)
                        const maximum = Number(maxDurationSeconds)
                        result.push({ isOffline: true, duration: 1000 * (minimum + Math.floor((maximum - minimum) * Math.random())) })
                    }
                    elapsed += Number(program.duration || 0)
                }
                result.push(program)
            })
            channel.programs = result
            refreshDuration()
        }
        function padTimes(minutes, allowFive = false) {
            const padded = padSchedulePrograms(channel.programs, channel.startTime, minutes, allowFive)
            channel.programs = padded.programs
            channel.startTime = padded.startTime
            refreshDuration()
        }
        function doReruns(startHour, blockHours, repeats) {
            if (!Number.isFinite(Number(startHour)) || Number(startHour) < 0 || Number(startHour) > 23 ||
                !Number.isFinite(Number(blockHours)) || Number(blockHours) <= 0 ||
                !Number.isInteger(Number(repeats)) || Number(repeats) < 1 ||
                channel.programs.length * Number(repeats) > sizeLimit.value) {
                error.value = { any: true, tab: 'programming', programs: 'Enter valid rerun settings within the program limit.' }
                return
            }
            const utcOffset = new Date().getTimezoneOffset() * MINUTE
            const day = DAY
            const blockSize = Number(blockHours) * HOUR
            const repeatCount = Number(repeats)
            const targetStart = (utcOffset + Number(startHour) * HOUR) % day
            let blocks = []
            let block = []
            let blockDuration = 0
            let cycleDuration = 0
            const flush = () => {
                let rounded = cycleDuration + blockDuration
                const remainder = rounded % blockSize
                if (remainder >= 1000) rounded += blockSize - remainder
                const padding = Math.max(0, rounded - cycleDuration - blockDuration)
                if (padding >= 1000) {
                    const last = block[block.length - 1]
                    if (last && last.isOffline && last.type !== 'redirect') last.duration += padding
                    else block.push({ isOffline: true, duration: padding })
                    blockDuration += padding
                }
                for (let i = 0; i < repeatCount; i++) blocks.push(...block.map(clone))
                cycleDuration += repeatCount * blockDuration
                block = []
                blockDuration = 0
            }
            channel.programs.forEach(program => {
                if (blockDuration + program.duration - 500 > blockSize) flush()
                block.push(program)
                blockDuration += Number(program.duration || 0)
            })
            if (blockDuration) flush()
            const aligned = channel.startTime.getTime() - (channel.startTime.getTime() % day) + targetStart
            channel.startTime = new Date(aligned)
            channel.programs = blocks
            refreshDuration()
        }
        function restrictHours(startHour, endHour, redirectChannel) {
            if (![startHour, endHour].every(hour => Number.isInteger(Number(hour)) && Number(hour) >= 0 && Number(hour) <= 23) ||
                Number(startHour) === Number(endHour)) {
                error.value = { any: true, tab: 'programming', programs: 'Choose different valid start and end hours.' }
                return
            }
            const day = DAY
            const offset = new Date().getTimezoneOffset() * MINUTE
            const start = (day + Number(startHour) * HOUR + offset) % day
            let end = (day + Number(endHour) * HOUR + offset) % day
            if (end < start) end += day
            const allowed = end - start
            const programs = []
            let time = channel.startTime.getTime()
            const position = value => {
                const hourOffset = value % day
                return hourOffset < start ? day + hourOffset - start : hourOffset - start
            }
            time -= position(time)
            channel.startTime = new Date(time)
            channel.programs.forEach(program => {
                let current = position(time)
                if (current && current + program.duration > allowed) {
                    if (allowed - 30000 > current) {
                        const duration = allowed - current
                        programs.push({ isOffline: true, duration })
                        time += duration
                        current = position(time)
                    }
                    const duration = day - current
                    programs.push({
                        isOffline: true,
                        duration,
                        channel: redirectChannel,
                        type: redirectChannel === undefined ? undefined : 'redirect',
                    })
                    time += duration
                }
                programs.push(program)
                time += Number(program.duration || 0)
            })
            const lastPosition = position(time)
            if (lastPosition) {
                let positionAtEnd = lastPosition
                if (allowed > positionAtEnd) {
                    programs.push({ isOffline: true, duration: allowed - positionAtEnd })
                    positionAtEnd = allowed
                }
                const duration = day - positionAtEnd
                programs.push({
                    isOffline: true,
                    duration,
                    channel: redirectChannel,
                    type: redirectChannel === undefined ? undefined : 'redirect',
                })
            }
            channel.programs = programs
            refreshDuration()
        }
        function slidePrograms(offset) {
            const duration = channel.duration
            if (!duration) return
            let start = channel.startTime.getTime() - Number(offset)
            while (start > Date.now()) start -= duration
            channel.startTime = new Date(start)
            refreshDuration()
        }
        function startFrequencyTweak() {
            const weights = new Map()
            channel.programs.forEach(program => {
                const info = resolveShowInfo(program, props.getShowData)
                if (!info.hasShow) return
                if (!weights.has(info.showId)) weights.set(info.showId, { duration: 0, displayName: info.showDisplayName })
                weights.get(info.showId).duration += Number(program.duration || 0)
            })
            const maximum = Math.max(0, ...Array.from(weights.values()).map(item => item.duration))
            frequencies.value = Array.from(weights.entries()).map(([id, item]) => ({
                name: id,
                displayName: item.displayName,
                weight: maximum ? Math.ceil(24 * item.duration / maximum) : 1,
                specialCategory: !id.startsWith('tv.'),
            }))
            frequencyMessage.value = frequencies.value.length <= 1
                ? 'Add more TV shows to the programming before using this option.' : ''
        }
        function applyFrequencies(items) {
            if (items && props.editorContext && !calculating) return previewAction('Apply show weights', () => applyFrequencies(items))
            if (!items) {
                frequencies.value = []
                return
            }
            const weights = {}
            items.forEach(item => { weights[item.name] = item.weight })
            equalizeShows(weights)
            frequencies.value = []
            frequencyMessage.value = 'TV Show weights have been applied.'
        }
        function applySchedule(result, mode) {
            if (result && !calculating && props.editorContext) {
                return previewAction('Apply generated schedule', () => applySchedule(result, mode))
            }
            scheduleMode.value = null
            scheduleInstant.value = false
            if (!result) {
                return
            }
            const programs = clone(result.programs)
            let startTime = new Date(result.startTime)
            const duration = Array.isArray(programs)
                ? programs.reduce((sum, program) => sum + Number(program && program.duration), 0) : NaN
            if (!Array.isArray(programs) || programs.length > sizeLimit.value || !Number.isFinite(duration) ||
                duration <= 0 || programs.some(program => !program || !Number.isFinite(Number(program.duration)) || Number(program.duration) <= 0) ||
                !Number.isFinite(startTime.getTime())) {
                error.value = { any: true, tab: 'programming', programs: 'The generated schedule is invalid.' }
                return
            }
            const backupKey = mode === 'time' ? 'scheduleBackup' : 'randomScheduleBackup'
            channel[backupKey] = clone(result.schedule)
            const now = Date.now()
            if (startTime.getTime() > now) {
                startTime = new Date(startTime.getTime() - Math.ceil((startTime.getTime() - now) / duration) * duration)
            }
            channel.programs = programs
            channel.startTime = startTime
            refreshDuration()
        }
        function openSchedule(mode, instant = false) {
            scheduleMode.value = mode
            scheduleInstant.value = instant
            const api = mode === 'time' ? timeSlotsApi.value : randomSlotsApi.value
            const programs = props.commonProgramTools
                ? props.commonProgramTools.removeDuplicates(channel.programs.map(clone))
                : channel.programs.map(clone)
            if (api && typeof api.startDialog === 'function') {
                api.startDialog(
                    programs,
                    sizeLimit.value,
                    clone(mode === 'time' ? channel.scheduleBackup : channel.randomScheduleBackup),
                    instant
                )
            }
        }

        function validate(allowEmpty) {
            return validateChannel(channel, channelsForSelect, isNewChannel.value, originalNumber.value, undefined, allowEmpty)
        }
        async function finish(result, confirmed = false, generatedDefinition) {
            if (saving.value || sourceBusy.value) return false
            if (result === undefined) {
                if (!confirmed) recordEdit('Edit channel')
                if (props.editorContext && dirty.value && !confirmed) {
                    editDialog.value = { kind: 'leave' }
                    return false
                }
                await props.onDone()
                emit('update:visible', false)
                return true
            }
            const validation = validate(Boolean(generatedDefinition))
            error.value = validation
            if (validation.any) {
                tab.value = validation.tab
                return false
            }
            let sourceEdits
            try { sourceEdits = editsForDraft(channel._sourceEditor) }
            catch (problem) {
                sourceAttempt.value++
                tab.value = Object.keys(problem.errors || {}).some(key => key === 'sources' || key.startsWith('cadence-')) ? 'sources' : 'recipe'
                return false
            }
            if (generatedDefinition && sourceEdits) throw new Error('Remove the unsaved followed-source changes before creating a generated channel.')
            const saved = channelForSave(channel)
            const unchangedProgramming = initialProgrammingSnapshot === programmingSnapshot(channel)
            const unchangedPausedFirstProgram = initiallyPaused && channel.onDemand.isOnDemand &&
                channel.onDemand.paused && channel.startTime.getTime() === anchoredStartTime &&
                initial.originalProgramming && initial.originalProgramming.programs.length > 0 &&
                channel.programs.length > 0 &&
                Number(props.channel.onDemand.playedOffset) >= 0 &&
                Number(props.channel.onDemand.playedOffset) < Number(initial.originalProgramming.programs[0].duration) &&
                programmingSnapshot({ startTime: channel.startTime, programs: [channel.programs[0]] }) ===
                programmingSnapshot({ startTime: channel.startTime, programs: [initial.originalProgramming.programs[0]] })
            if (!initial.isNew && initial.anchored && initial.originalProgramming &&
                ((unchangedProgramming && initialOnDemand === JSON.stringify(channel.onDemand)) ||
                    unchangedPausedFirstProgram)) {
                saved.startTime = initial.originalProgramming.startTime.toJSON()
                if (unchangedProgramming) saved.programs = clone(initial.originalProgramming.programs)
                const original = { startTime: new Date(saved.startTime), programs: saved.programs }
                decoratePrograms(original)
                saved.programs = original.programs.map(({ $index, ...program }) => program)
            } else if (initiallyPaused && !channel.onDemand.isOnDemand &&
                channel.startTime.getTime() === anchoredStartTime) {
                saved.startTime = new Date(anchoredStartTime + Date.now() - openedAt).toJSON()
                const shifted = { startTime: new Date(saved.startTime), programs: saved.programs }
                decoratePrograms(shifted)
                saved.programs = shifted.programs.map(({ $index, ...program }) => program)
            }
            if (!initial.isNew && Number(saved.number) !== Number(originalNumber.value)) {
                saved._originalChannelNumber = originalNumber.value
            }
            const json = JSON.stringify(saved)
            if (json.length > 50 * 1000 * 1000) {
                error.value = { any: true, tab: 'programming', programs: "Channel is too large, can't save." }
                tab.value = 'programming'
                return false
            }
            try {
                saving.value = true
                recordEdit('Edit channel')
                await props.onDone(JSON.parse(json), sourceEdits, generatedDefinition)
                dirty.value = false
                await clearDraft().catch(problem => {
                    console.error('Channel saved, but its local draft could not be removed.', problem)
                })
                emit('update:visible', false)
                return true
            } catch (saveError) {
                conflict.value = Boolean(saveError && (saveError.status === 409 || saveError.response && saveError.response.status === 409))
                error.value = { any: true, tab: sourceEdits ? tab.value : 'programming', programs: conflict.value
                    ? 'A newer saved version exists. Your edits are retained; compare before saving.'
                    : 'Unable to save channel. Your edits are retained.' }
                if (sourceEdits) sourceMessage.value = conflict.value ? error.value.programs :
                    'Unable to save channel and source recipe. Your draft is retained. Retry with the same choices; no separate Follow save is required.'
                if (props.editorContext) persistDraft().catch(() => {})
                if (generatedDefinition) throw saveError
                console.error(saveError)
                return false
            } finally {
                saving.value = false
                if (disposed.value && draftStore) draftStore.close()
            }
        }
        function formatDate(date) {
            const value = date instanceof Date ? date : new Date(date)
            if (Number.isNaN(value.getTime())) return ''
            return value.toLocaleString()
        }
        function programTitle(program) {
            if (program.type === 'redirect') return `Redirect to channel ${program.channel}`
            if (program.isOffline) return 'Flex'
            const tools = props.commonProgramTools
            if (tools && typeof tools.getProgramDisplayTitle === 'function') {
                try {
                    const title = tools.getProgramDisplayTitle(program)
                    if (title) return title
                } catch (_) {
                    // Legacy metadata can omit fields expected by the shared formatter.
                }
            }
            let title = program.title || program.showTitle || 'Program'
            if (program.type === 'episode' && program.showTitle) {
                const season = program.season == null ? '' : `S${String(program.season).padStart(2, '0')}`
                const episode = program.episode == null ? '' : `E${String(program.episode).padStart(2, '0')}`
                title = [program.showTitle, season + episode || program.title].filter(Boolean).join(' - ')
            }
            if (program.customShowId != null && program.customShowName) {
                const order = Number.isFinite(Number(program.customOrder)) && program.customOrder != null
                    ? ` X${String(Number(program.customOrder) + 1).padStart(2, '0')}` : ''
                title = `${program.customShowName}${order} (${title})`
            }
            return title
        }
        function optionList(options, value, onChange, label) {
            return h('label', { class: 'form-group' }, [
                h('span', label),
                h('select', {
                    class: 'form-control',
                    value,
                    onChange: event => onChange(event.target.value),
                }, options.map(item => h('option', { value: item.id, key: String(item.id) }, item.description || item.name))),
            ])
        }
        function input(label, value, onInput, attrs = {}) {
            return h('label', { class: 'form-group' }, [
                h('span', label),
                h('input', {
                    class: 'form-control',
                    ...attrs,
                    value: value == null ? '' : value,
                    onInput: event => onInput(event.target.value),
                }),
            ])
        }
        function check(label, value, onChange) {
            return h('label', { class: 'form-check' }, [
                h('input', {
                    type: 'checkbox',
                    checked: Boolean(value),
                    onChange: event => onChange(event.target.checked),
                }),
                ` ${label}`,
            ])
        }
        function errorFor(key) {
            return error.value[key] ? h('small', { class: 'text-danger' }, error.value[key]) : null
        }
        function tabButton(name, id) {
            return h('button', {
                type: 'button',
                class: `nav-link ${tab.value === id ? 'active' : ''}`,
                onClick: () => setTab(id),
            }, [error.value.tab === id ? '⚠ ' : '', name])
        }
        function programRows(programs, fallback = false, offset = 0) {
            return h('div', { class: `list-group list-group-root ${fallback ? '' : 'programming-programs'}` }, programs.map((program, index) => {
                const itemIndex = fallback ? index : offset + index
                const tools = props.commonProgramTools
                const style = tools && tools.programSquareStyle ? tools.programSquareStyle(program) : {}
                return h('div', {
                    key: `${fallback ? 'fallback' : 'program'}-${itemIndex}`,
                    ...(fallback ? {} : { 'data-program-index': itemIndex }),
                    class: ['list-group-item flex-container program-row', {
                        'program-search-match': !fallback && searchMatches.value[matchIndex.value] === itemIndex,
                    }],
                    tabindex: -1,
                    draggable: true,
                    onDragstart: event => { event.dataTransfer.setData('text/plain', String(itemIndex)) },
                    onDragover: event => event.preventDefault(),
                    onDrop: event => {
                        event.preventDefault()
                        const from = Number(event.dataTransfer.getData('text/plain'))
                        if (fallback) reorderFallback(from, index)
                        else moveProgram(from, itemIndex)
                    },
                    onClick: () => !fallback && openProgram(itemIndex),
                }, [
                    h('span', { class: 'program-start' }, fallback ? `${Math.floor(program.duration / 1000)}s` : formatDate(program.start)),
                    h('span', { style }),
                    h('span', { class: 'title' }, `${programTitle(program)}${program.duration ? ` (${Math.round(program.duration / MINUTE)} min)` : ''}`),
                    h('span', { class: 'flex-pull-right' }),
                    h('button', {
                        class: 'btn btn-sm btn-link',
                        type: 'button',
                        onClick: event => {
                            event.stopPropagation()
                            if (fallback) { channel.fallback.splice(index, 1); recordEdit('Remove fallback') }
                            else removeProgram(itemIndex)
                        },
                    }, '×'),
                ])
            }))
        }
        function basicTab() {
            return h('div', { class: 'modal-body' }, [
                input('Channel Number:', channel.number, value => { channel.number = value }, { type: 'number', id: 'channelNumber' }),
                errorFor('number'),
                input('Channel Name:', channel.name, value => { channel.name = value }, { id: 'channelName' }),
                errorFor('name'),
                input('Channel Group:', channel.groupTitle, value => { channel.groupTitle = value }),
                input('Channel Icon URL:', channel.icon, value => { channel.icon = value }, { type: 'url' }),
                errorFor('icon'),
                h('input', { type: 'file', accept: 'image/*', onChange: event => uploadImage(event, 'icon') }),
                channel.icon ? h('img', { src: channel.icon, alt: channel.name, style: { maxHeight: '120px' } }) : h('span', channel.name),
            ])
        }
        function programmingTab() {
            void programScrollVersion.value
            const tools = props.commonProgramTools
            const viewport = programListViewport.value
            const programWindow = getProgramWindow(
                viewport ? viewport.scrollTop : 0,
                viewport && viewport.clientHeight ? viewport.clientHeight : programListHeight.value * 16,
                channel.programs.length,
                programRowHeight.value
            )
            const buttons = [
                ['Show Plex Library', showPlexLibrary],
                ['Block Shuffle', () => blockShuffle(blockCount.value, randomizeBlockShuffle.value)],
                ['Sort TV Shows', () => mutatePrograms('sort')],
                ['Sort Release Dates', () => mutatePrograms('date')],
                ['Remove Duplicates', () => mutatePrograms('duplicates')],
                ['Remove Flex', () => { channel.programs = channel.programs.filter(p => !p.isOffline || p.type === 'redirect'); refreshDuration() }],
                ['Remove Specials', () => mutatePrograms('specials')],
                ['Remove Shows…', collectShows],
                ['Remove All', () => mutatePrograms('wipe')],
                ['Balance Shows', () => equalizeShows()],
                ['Tweak Weights…', startFrequencyTweak],
                ['Replicate', () => replicate(replicaCount.value)],
                ['Replicate & Shuffle', () => replicate(randomReplicaCount.value, true)],
                ['Add Flex…', () => addFlex()],
                ['Add Redirect…', addRedirect],
                ['Random Shuffle', () => { if (tools) { channel.programs = tools.shuffle(channel.programs.slice()); refreshDuration() } }],
                ['Cyclic Shuffle', cyclicShuffle],
                ['Save Episode Positions', savePositions],
                ['Recover Episode Positions', recoverPositions],
                ['Pad Times', () => {
                    const selected = PAD_TIME_OPTIONS.find(option => option.key === paddingMode.value)
                    if (selected && selected.id !== -1) padTimes(selected.id, selected.allow5)
                }],
                ['Add Breaks', () => addBreaks(breakAfter.value, minBreakSize.value, maxBreakSize.value)],
                ['Reruns', () => doReruns(rerunStart.value, rerunBlockSize.value, rerunRepeats.value)],
                ['Restrict Hours', () => restrictHours(nightStart.value, nightEnd.value)],
                ['Channel at Night', () => {
                    if (knownChannels.value.some(item => Number(item.id) === atNightChannelNumber.value)) {
                        restrictHours(atNightEnd.value, atNightStart.value, atNightChannelNumber.value)
                    }
                }],
                ['Rewind', () => slidePrograms(-slideDuration.value)],
                ['Forward', () => slidePrograms(slideDuration.value)],
                ['Time Slots…', () => openSchedule('time')],
                ['Random Slots…', () => openSchedule('random')],
                ['Re-evaluate Time Slots', () => openSchedule('time', true)],
                ['Re-evaluate Random Slots', () => openSchedule('random', true)],
            ]
            const advancedButtonTitles = new Set([
                'Block Shuffle', 'Balance Shows', 'Tweak Weights…', 'Replicate', 'Replicate & Shuffle',
                'Pad Times', 'Add Breaks', 'Reruns', 'Restrict Hours', 'Channel at Night',
            ])
            const visibleButtons = new Map(buttons.filter(([title]) => advancedTools.value || !advancedButtonTitles.has(title)))
            const previewed = new Set([
                'Block Shuffle', 'Sort TV Shows', 'Sort Release Dates', 'Remove Duplicates', 'Remove Flex',
                'Remove Specials', 'Remove All', 'Balance Shows', 'Replicate', 'Replicate & Shuffle',
                'Random Shuffle', 'Cyclic Shuffle', 'Recover Episode Positions', 'Pad Times', 'Add Breaks',
                'Reruns', 'Restrict Hours', 'Channel at Night', 'Rewind', 'Forward',
            ])
            const toolOptions = advancedTools.value ? {
                'Block Shuffle': [
                    input('Episodes per show block', blockCount.value, value => { blockCount.value = Number(value) }, { type: 'number', min: 1, max: 10 }),
                    check('Randomize block order', randomizeBlockShuffle.value, value => { randomizeBlockShuffle.value = value }),
                ],
                'Replicate': [
                    input('Replicas', replicaCount.value, value => { replicaCount.value = Number(value) }, { type: 'number', min: 2, max: maxReplicas() }),
                ],
                'Replicate & Shuffle': [
                    input('Shuffled replicas', randomReplicaCount.value, value => { randomReplicaCount.value = Number(value) }, { type: 'number', min: 2, max: maxReplicas() }),
                ],
                'Pad Times': [
                    optionList(PAD_TIME_OPTIONS.map(option => ({ id: option.key, description: option.description })),
                        paddingMode.value, value => { paddingMode.value = value }, 'Padding interval'),
                ],
                'Add Breaks': [
                    input('After (min)', breakAfter.value, value => { breakAfter.value = Number(value) }, { type: 'number', min: 1 }),
                    input('Min break (sec)', minBreakSize.value, value => { minBreakSize.value = Number(value) }, { type: 'number', min: 1 }),
                    input('Max break (sec)', maxBreakSize.value, value => { maxBreakSize.value = Number(value) }, { type: 'number', min: 1 }),
                ],
                'Reruns': [
                    input('Start hour', rerunStart.value, value => { rerunStart.value = Number(value) }, { type: 'number', min: 0, max: 23 }),
                    input('Block (hours)', rerunBlockSize.value, value => { rerunBlockSize.value = Number(value) }, { type: 'number', min: 4, max: 12 }),
                    input('Repeats', rerunRepeats.value, value => { rerunRepeats.value = Number(value) }, { type: 'number', min: 2 }),
                ],
                'Restrict Hours': [
                    input('Start hour', nightStart.value, value => { nightStart.value = Number(value) }, { type: 'number', min: 0, max: 23 }),
                    input('End hour', nightEnd.value, value => { nightEnd.value = Number(value) }, { type: 'number', min: 0, max: 23 }),
                ],
                'Channel at Night': [
                    optionList([{ id: -1, description: 'Start' }, ...Array.from({ length: 24 }, (_, id) => ({ id, description: `${id}:00` }))],
                        atNightStart.value, value => { atNightStart.value = Number(value) }, 'Start'),
                    optionList([{ id: -1, description: 'End' }, ...Array.from({ length: 24 }, (_, id) => ({ id, description: `${id}:00` }))],
                        atNightEnd.value, value => { atNightEnd.value = Number(value) }, 'End'),
                    optionList([{ id: -1, description: 'No redirect' }, ...knownChannels.value],
                        atNightChannelNumber.value, value => { atNightChannelNumber.value = Number(value) }, 'Target channel'),
                ],
                'Rewind': [
                    optionList([
                        { id: MINUTE, description: '1 minute' }, { id: 10 * MINUTE, description: '10 minutes' },
                        { id: 30 * MINUTE, description: '30 minutes' }, { id: HOUR, description: '1 hour' },
                        { id: 12 * HOUR, description: '12 hours' }, { id: DAY, description: '1 day' },
                    ], slideDuration.value, value => { slideDuration.value = Number(value) }, 'Slide amount'),
                ],
            } : {}
            const toolSections = [
                ['Add', [
                    [['Show Plex Library', 'Add Flex…', 'Add Redirect…']],
                    [['Replicate'], ['Replicate & Shuffle']],
                ]],
                ['Arrange', [
                    [['Random Shuffle', 'Cyclic Shuffle', 'Sort TV Shows', 'Sort Release Dates']],
                    [['Block Shuffle'], ['Balance Shows', 'Tweak Weights…']],
                    [['Save Episode Positions', 'Recover Episode Positions']],
                ]],
                ['Timing', [
                    [['Pad Times'], ['Rewind', 'Forward']],
                    [['Add Breaks']],
                    [['Reruns']],
                    [['Restrict Hours']],
                    [['Channel at Night']],
                    [['Time Slots…', 'Random Slots…', 'Re-evaluate Time Slots', 'Re-evaluate Random Slots']],
                ]],
                ['Remove', [
                    [['Remove Duplicates', 'Remove Flex', 'Remove Specials', 'Remove Shows…', 'Remove All']],
                ]],
            ]
            const panes = [
                h('div', {
                    class: 'programming-panes',
                    key: 'program-list',
                    ref: element => { programListViewport.value = element },
                    onScroll: event => updateCurrentStartIndex(event.currentTarget),
                    style: { maxHeight: `${programListHeight.value}rem`, overflow: 'auto' },
                }, [
                    h('div', { style: { height: `${programWindow.offsetTop}px` }, 'aria-hidden': 'true' }),
                    programRows(channel.programs.slice(programWindow.start, programWindow.end), false, programWindow.start),
                    h('div', { style: { height: `${programWindow.offsetBottom}px` }, 'aria-hidden': 'true' }),
                ]),
                showTools.value ? h('aside', { class: 'tools-pane', key: 'program-tools', 'aria-label': 'Programming tools' },
                    toolSections.map(([section, rows]) =>
                        h('section', { class: 'channel-tool-section', key: section, 'aria-label': section }, [
                            h('h6', section),
                            ...rows.map(groups => {
                                const visibleGroups = groups.filter(titles => titles.some(title => visibleButtons.has(title)))
                                return visibleGroups.length ? h('div', {
                                    class: 'channel-tool-row', key: groups[0][0],
                                }, visibleGroups.map(titles => h('div', {
                                    class: 'channel-tool', key: titles[0],
                                    role: toolOptions[titles[0]] ? 'group' : undefined,
                                    'aria-label': toolOptions[titles[0]] ? titles.join(' / ') : undefined,
                                }, [
                                    ...(toolOptions[titles[0]] || []),
                                    ...titles.filter(title => visibleButtons.has(title)).flatMap(title => [
                                        h('button', {
                                            class: `btn btn-sm ${title === 'Remove All' ? 'btn-outline-danger' : 'btn-outline-secondary'}`,
                                            type: 'button',
                                            disabled: (title === 'Pad Times' &&
                                                PAD_TIME_OPTIONS.find(option => option.key === paddingMode.value).id === -1) ||
                                                (title === 'Channel at Night' &&
                                                    (loadingChannels.value || atNightStart.value < 0 || atNightEnd.value < 0 ||
                                                        atNightStart.value === atNightEnd.value ||
                                                        !knownChannels.value.some(item => Number(item.id) === atNightChannelNumber.value))),
                                            onClick: props.editorContext && previewed.has(title)
                                                ? () => previewAction(title, visibleButtons.get(title)) : visibleButtons.get(title),
                                        }, title),
                                        title !== 'Recover Episode Positions' && title !== 'Forward'
                                            ? h(ToolHelp, { tool: title, visible: showHelp.value }) : null,
                                    ]),
                                ]))) : null
                            }),
                        ]))) : null,
            ]
            if (toolsPosition.value === 'left') panes.reverse()
            return h('div', { class: 'modal-body channel-programming-body', key: 'programming' }, [
                h('div', { class: 'form-row programming-dates' }, [
                    input('Programming Start:', dateInputValue(channel.startTime), value => {
                        channel.startTime = parseDateInput(value)
                        refreshDuration()
                    }, { type: 'datetime-local' }),
                    h('label', { class: 'form-group' }, ['Programming End:', h('input', {
                        class: 'form-control', type: 'datetime-local', disabled: true, value: dateInputValue(endTime.value),
                    })]),
                    errorFor('startTime'),
                ]),
                h('div', { class: 'flex-container editor-toolbar' }, [
                    h('b', `Total: ${channel.programs.length}`),
                    hasFlex.value ? h('span', `Flex Lists: ${channel.fillerCollections.length}; Fallback: ${channel.offlineMode}`) : null,
                    h('span', { class: 'flex-pull-right' }),
                    h('button', { type: 'button', class: 'btn btn-secondary', onClick: toggleTools }, 'Tools'),
                    showTools.value ? check('Show tool help', showHelp.value, value => { showHelp.value = value }) : null,
                    showTools.value ? h('button', {
                        type: 'button',
                        class: 'btn btn-outline-info',
                        onClick: async () => {
                            const viewport = programListViewport.value
                            const scrollTop = viewport ? viewport.scrollTop : 0
                            toolsPosition.value = toolsPosition.value === 'left' ? 'right' : 'left'
                            if (typeof localStorage !== 'undefined') localStorage.setItem('channel-tools-position', toolsPosition.value)
                            await nextTick()
                            if (viewport && viewport === programListViewport.value) {
                                // Moving the keyed scroller can reset its native scroll offset.
                                viewport.scrollTop = scrollTop
                                updateCurrentStartIndex(viewport)
                            }
                        },
                    }, `Tools: ${toolsPosition.value}`) : null,
                    h('button', { type: 'button', class: 'btn btn-primary', onClick: showPlexLibrary }, '+'),
                ]),
                errorFor('programs'),
                h('div', {
                    class: 'programming-workspace',
                    style: { '--programming-list-height': `${programListHeight.value}rem` },
                }, panes),
                h('div', { class: 'action-group programming-list-controls' }, [
                    h('button', { type: 'button', class: 'btn btn-sm btn-outline-secondary', onClick: () => {
                        programListHeight.value = Math.min(64, programListHeight.value + 1)
                        if (typeof localStorage !== 'undefined') localStorage.setItem('channel-programming-list-height', String(programListHeight.value))
                    } }, 'Taller'),
                    h('button', { type: 'button', class: 'btn btn-sm btn-outline-secondary', onClick: () => {
                        programListHeight.value = Math.max(2, programListHeight.value - 1)
                        if (typeof localStorage !== 'undefined') localStorage.setItem('channel-programming-list-height', String(programListHeight.value))
                    } }, 'Shorter'),
                    h('button', { type: 'button', class: 'btn btn-sm btn-outline-secondary', disabled: !showTools.value, onClick: toggleAdvancedTools },
                        advancedTools.value ? 'Less Tools' : 'More Tools'),
                    showTools.value ? h(ToolHelp, { tool: 'More Tools', visible: showHelp.value }) : null,
                ]),
                slots.programmingTools ? slots.programmingTools({ channel, refreshDuration, mutatePrograms }) : null,
            ])
        }
        function flexTab() {
            const current = channel.fillerRepeatCooldown / MINUTE
            return h('div', { class: 'modal-body' }, [
                h('div', { class: 'text-info' }, hasFlex.value ? '' : 'Use programming tools to add Flex time slots.'),
                optionList([{ id: 'pic', description: 'Picture' }, { id: 'clip', description: 'Clip from Library' }],
                    channel.offlineMode, value => { channel.offlineMode = value }, 'Fallback Mode:'),
                channel.offlineMode === 'pic' ? h('div', [
                    input('Fallback Picture:', channel.offlinePicture, value => { channel.offlinePicture = value }, { type: 'url' }),
                    errorFor('picture'),
                    input('Sound Track:', channel.offlineSoundtrack, value => { channel.offlineSoundtrack = value }, { type: 'url' }),
                    errorFor('sound'),
                ]) : h('div', [
                    programRows(channel.fallback, true),
                    h('button', { type: 'button', class: 'btn btn-warning', onClick: () => { fallbackVisible.value = true } }, 'Pick fallback'),
                    errorFor('fallback'),
                ]),
                input('Minimum time before replaying a filler (Minutes):', current,
                    value => { channel.fillerRepeatCooldownMinutes = Number(value); channel.fillerRepeatCooldown = Number(value) * MINUTE },
                    { type: 'number', min: 0, max: 10080 }),
                check('Disable channel watermark when playing filler', channel.disableFillerOverlay,
                    value => { channel.disableFillerOverlay = value }),
                h('h5', 'Filler Lists'),
                channel.fillerCollections.map((filler, index) => h('div', { class: 'form-row', key: index }, [
                    optionList([...fillerOptions.value.filter(option => option.id === filler.id ||
                        !channel.fillerCollections.some((other, otherIndex) => otherIndex !== index && other.id === option.id)),
                    ...(filler.id !== 'none' && !fillerOptions.value.some(option => option.id === filler.id)
                        ? [{ id: filler.id, name: String(filler.id) }] : []),
                    { id: 'none', name: 'Add a filler list...' }],
                        filler.id, value => { filler.id = value; refreshFillerOptions() }, 'List'),
                    input('Cooldown (minutes):', filler.cooldownMinutes == null ? (filler.cooldown || 0) / MINUTE : filler.cooldownMinutes,
                        value => { filler.cooldownMinutes = Number(value); filler.cooldown = Number(value) * MINUTE },
                        { type: 'number', min: 0, max: 10080 }),
                    input('Weight:', filler.weight, value => { filler.weight = Number(value); updateFillerPercentages() },
                        { type: 'range', min: 1, max: 600 }),
                    h('span', filler.percentage || ''),
                    h('button', { type: 'button', onClick: () => { channel.fillerCollections.splice(index, 1); refreshFillerOptions() } }, '−'),
                ])),
                props.editorContext?.id && !props.editorContext.recoveryId && props.dizquetv.getFillerDecision
                    ? h(FillerDecision, { number: originalNumber.value, identity: props.editorContext, dizquetv: props.dizquetv })
                    : null,
                props.editorContext?.id && !props.editorContext.recoveryId && props.dizquetv.saveHardBreaks
                    ? h(HardBreakSettings, { number: originalNumber.value, identity: props.editorContext, dizquetv: props.dizquetv,
                        onSaved: (revision, previous) => {
                            if (props.editorContext.revision === previous) props.editorContext.revision = revision
                        } })
                    : null,
            ])
        }
        function generatedTab() {
            const creating = isNewChannel.value && props.editorContext && !props.editorContext.recoveryId
            return h('div', { class: 'modal-body', style: { display: tab.value === 'generated' ? undefined : 'none' } }, [
                h('h6', 'Scrolling guide, weather and Plex music'),
                creating || (props.editorContext?.id && !props.editorContext.recoveryId)
                    ? h(GeneratedSettings, { number: originalNumber.value, identity: props.editorContext, dizquetv: props.dizquetv,
                        create: creating ? definition => finish(channel, false, definition) : undefined,
                        onSaved: (revision, previous) => {
                            if (props.editorContext.revision === previous) props.editorContext.revision = revision
                        } })
                    : h('p', 'Save and reopen this channel before changing its generated source.'),
            ])
        }
        function epgTab() {
            return h('div', { class: 'modal-body' }, [
                check('Stealth Mode', channel.stealth, value => { channel.stealth = value }),
                input('Placeholder program title:', channel.guideFlexPlaceholder, value => { channel.guideFlexPlaceholder = value }),
                input('Minimum program duration to appear in the TV guide (seconds):',
                    channel.guideMinimumDurationSeconds, value => { channel.guideMinimumDurationSeconds = Number(value) },
                    { type: 'number', min: 0, max: 36288000 }),
            ])
        }
        function ffmpegTab() {
            const watermark = channel.watermark
            return h('div', { class: 'modal-body' }, [
                h('small', { class: 'text-info' }, 'These features require ffmpeg transcoding to be enabled in FFmpeg settings'),
                h('h6', 'Channel Watermark'),
                check('Enable Watermark', watermark.enabled, value => { watermark.enabled = value }),
                watermark.enabled ? h('div', [
                    input('Watermark Picture URL:', watermark.url, value => { watermark.url = value }, { type: 'url' }),
                    h('input', { type: 'file', accept: 'image/*', onChange: event => uploadImage(event, 'watermark.url') }),
                    optionList([
                        { id: 'top-left', description: 'Top Left' }, { id: 'top-right', description: 'Top Right' },
                        { id: 'bottom-left', description: 'Bottom Left' }, { id: 'bottom-right', description: 'Bottom Right' },
                    ], watermark.position, value => { watermark.position = value }, 'Position:'),
                    input('Width %:', watermark.width, value => { watermark.width = Number(value) }, { type: 'number', min: 0, max: 100, disabled: watermark.fixedSize }),
                    input('Horizontal Margin %:', watermark.horizontalMargin, value => { watermark.horizontalMargin = Number(value) }, { type: 'number', min: 0, max: 100 }),
                    input('Vertical Margin %:', watermark.verticalMargin, value => { watermark.verticalMargin = Number(value) }, { type: 'number', min: 0, max: 100 }),
                    check('Disable Image Scaling', watermark.fixedSize, value => { watermark.fixedSize = value }),
                    check('Animated Image', watermark.animated, value => { watermark.animated = value }),
                    input('Overlay Duration (seconds) (0 = permanent):', watermark.duration, value => { watermark.duration = Number(value) }, { type: 'number', min: 0 }),
                    h(WatermarkPreview, {
                        watermark, icon: channel.icon || '',
                        resolution: channel.transcoding.targetResolution || '', screen,
                    }),
                    errorFor('watermark'),
                ]) : null,
                h('hr'),
                h('h6', 'Transcoding settings'),
                optionList(resolutions.value, channel.transcoding.targetResolution,
                    value => { channel.transcoding.targetResolution = value }, 'Channel Resolution:'),
                input('Video Bitrate (K):', channel.transcoding.videoBitrate,
                    value => { channel.transcoding.videoBitrate = value === '' ? undefined : Number(value) },
                    { type: 'number', min: 0 }),
                input('Video Buffer Size (K):', channel.transcoding.videoBufSize,
                    value => { channel.transcoding.videoBufSize = value === '' ? undefined : Number(value) },
                    { type: 'number', min: 0 }),
            ])
        }
        function onDemandTab() {
            const moduloOptions = [
                { id: 1, description: 'Instant' }, { id: 300000, description: '5 minutes' },
                { id: 600000, description: '10 minutes' }, { id: 900000, description: '15 minutes' },
                { id: 1800000, description: '30 minutes' }, { id: 3600000, description: '1 hour' },
            ]
            return h('div', { class: 'modal-body' }, [
                check('On-Demand', channel.onDemand.isOnDemand, value => { channel.onDemand.isOnDemand = value }),
                channel.onDemand.isOnDemand ? optionList(moduloOptions, channel.onDemand.modulo,
                    value => { channel.onDemand.modulo = Number(value) }, 'Segment Length:') : null,
            ])
        }
        function updateFillerPercentages() {
            const total = channel.fillerCollections.filter(item => item.id !== 'none')
                .reduce((sum, item) => sum + Number(item.weight || 0), 0)
            channel.fillerCollections.forEach(item => {
                if (item.id !== 'none') item.percentage = total ? `${(item.weight * 100 / total).toFixed(2)}%` : '0.00%'
            })
        }
        async function refreshFillerOptions() {
            if (disposed.value || !props.dizquetv.getAllFillersInfo) return
            try {
                const result = await props.dizquetv.getAllFillersInfo()
                if (disposed.value) return
                fillerOptions.value = result.map(item => ({ id: item.id, name: item.name }))
                const used = new Set()
                channel.fillerCollections.forEach(item => {
                    item.options = fillerOptions.value.filter(option => !used.has(option.id) || option.id === item.id)
                    if (item.id !== 'none') used.add(item.id)
                    if (item.cooldownMinutes === undefined) item.cooldownMinutes = Number(item.cooldown || 0) / MINUTE
                })
                if (channel.fillerCollections.length === 0 ||
                    channel.fillerCollections[channel.fillerCollections.length - 1].id !== 'none') {
                    channel.fillerCollections.push({ id: 'none', weight: 300, cooldown: 0, cooldownMinutes: 0 })
                }
                updateFillerPercentages()
            } catch (refreshError) {
                console.error('Unable to get filler info', refreshError)
            }
        }
        async function loadAuxiliaryData() {
            const tasks = []
            if (props.dizquetv.getChannelNumbers && props.dizquetv.getChannelDescription) {
                tasks.push((async () => {
                    const numbers = await props.dizquetv.getChannelNumbers()
                    const descriptions = await Promise.all(numbers.map(number => props.dizquetv.getChannelDescription(number)))
                    if (!disposed.value) {
                        knownChannels.value = descriptions
                            .filter(item => item.number !== channel.number)
                            .map(item => ({ id: item.number, description: `${item.number} - ${item.name}` }))
                            .sort((a, b) => a.id - b.id)
                        loadingChannels.value = false
                    }
                })())
            } else loadingChannels.value = false
            if (props.resolutionOptions && typeof props.resolutionOptions.get === 'function') {
                tasks.push(Promise.resolve().then(() => props.resolutionOptions.get()).then(result => {
                    if (!disposed.value) resolutions.value = [{ id: '', description: '(Use global setting)' }, ...result]
                }))
            } else if (Array.isArray(props.resolutionOptions)) {
                resolutions.value = [{ id: '', description: '(Use global setting)' }, ...props.resolutionOptions]
            }
            if (props.dizquetv.getFfmpegSettings) {
                tasks.push(props.dizquetv.getFfmpegSettings().then(settings => {
                    if (!disposed.value && settings.targetResolution) {
                        const match = String(settings.targetResolution).match(/(\d+)[x×](\d+)/)
                        if (match) {
                            screen.width = Number(match[1])
                            screen.height = Number(match[2])
                        }
                        resolutions.value[0] = {
                            id: '',
                            description: `Use global setting (${settings.targetResolution})`,
                        }
                    }
                }))
            }
            tasks.push(refreshFillerOptions())
            await Promise.all(tasks.map(task => Promise.resolve(task).catch(error => {
                console.error('Could not load channel editor options', error)
            })))
        }
        async function uploadImage(event, key) {
            const file = event.target.files && event.target.files[0]
            if (!file || !props.dizquetv.uploadImage) return
            const formData = new FormData()
            formData.append('image', file)
            try {
                const response = await props.dizquetv.uploadImage(formData)
                if (key === 'icon') channel.icon = response.data.fileUrl
                else channel.watermark.url = response.data.fileUrl
                recordEdit('Upload channel image')
            } catch (uploadError) {
                error.value = { any: true, tab: key === 'icon' ? 'basic' : 'ffmpeg', [key === 'icon' ? 'icon' : 'watermark']: 'Unable to upload image.' }
            }
        }
        function childComponents() {
            return [
                child('programConfig', {
                    visible: selectedPrograms.value !== null,
                    program: selectedPrograms.value,
                }, { done: finishChildProgram }),
                child('flexConfig', {
                    visible: selectedOffline.value !== null,
                    offlineTitle: selectedProgram.value != null ? 'Modify Flex Time' : 'Add Flex Time',
                    program: selectedOffline.value,
                }, { done: selectedProgram.value != null ? finishOffline : finishAddingOffline }),
                child('frequencyTweak', {
                    visible: frequencies.value.length > 0,
                    programs: frequencies.value,
                    message: frequencyMessage.value,
                    modified: false,
                }, { done: applyFrequencies }),
                child('removeShows', {
                    visible: showRemover.value,
                    programInfos: showRemover.value ? removablePrograms.value : null,
                    deleted: deletedProgramNames.value,
                }, { done: removeShows }),
                child('plexLibrary', {
                    plex: props.plex, dizquetv: props.dizquetv, commonProgramTools: props.commonProgramTools,
                    limit: libraryLimit.value, height: 300, visible: libraryVisible.value, positionChoice: true,
                    allowFollow: sourceSupported && !sourceDisabled.value,
                }, { finish: importPrograms }),
                child('plexLibrary', {
                    plex: props.plex, dizquetv: props.dizquetv, commonProgramTools: props.commonProgramTools,
                    limit: 1, height: 300, visible: fallbackVisible.value, positionChoice: false,
                }, { finish: importFallback }),
                child('channelRedirect', {
                    visible: Boolean(selectedRedirect.value),
                    formTitle: redirectTitle.value,
                    program: selectedRedirect.value,
                    dizquetv: props.dizquetv,
                }, { done: finishRedirect }),
                child('timeSlotsScheduleEditor', {
                    dizquetv: props.dizquetv,
                    getShowData: props.getShowData,
                    linker: api => { timeSlotsApi.value = api },
                }, { done: result => applySchedule(result, 'time') }),
                child('randomSlotsScheduleEditor', {
                    dizquetv: props.dizquetv,
                    getShowData: props.getShowData,
                    linker: api => { randomSlotsApi.value = api },
                }, { done: result => applySchedule(result, 'random') }),
            ]
        }
        function recoveryToolbar() {
            if (!props.editorContext) return null
            void historyVersion.value
            return h('div', { class: 'channel-recovery-toolbar' }, [
                h('div', { class: 'action-group' }, [
                    h('button', { type: 'button', class: 'btn btn-sm btn-outline-secondary', disabled: !editHistory.undo.length,
                        onClick: () => undoEdit(true) }, 'Undo'),
                    h('button', { type: 'button', class: 'btn btn-sm btn-outline-secondary', disabled: !editHistory.redo.length,
                        onClick: () => undoEdit(false) }, 'Redo'),
                    h('small', editHistory.undo.length ? editHistory.undo.at(-1).label : 'No earlier edits in this session'),
                    undoUnavailable ? h('small', { class: 'text-danger' }, 'This channel exceeds the undo memory budget. Export a draft before editing.') : null,
                    props.editorContext.id ? h('button', {
                        type: 'button', class: 'btn btn-sm btn-outline-secondary', onClick: savedVersions,
                    }, 'Saved versions') : null,
                    availableDrafts.value.length ? h('button', {
                        type: 'button', class: 'btn btn-sm btn-outline-secondary',
                        onClick: () => { editDialog.value = { kind: 'drafts' } },
                    }, `Recover drafts (${availableDrafts.value.length})`) : null,
                ]),
                tab.value === 'programming' ? h('div', { class: 'action-group channel-program-search' }, [
                    h('label', { for: `channel-search-${owner}` }, 'Find in programming'),
                    h('input', { id: `channel-search-${owner}`, class: 'form-control', type: 'search',
                        value: query.value, placeholder: 'Title, show or episode',
                        onInput: event => { query.value = event.target.value; updateSearch() } }),
                    h('button', { type: 'button', class: 'btn btn-sm btn-outline-secondary', disabled: !searchMatches.value.length,
                        onClick: () => jumpMatch(-1) }, 'Previous'),
                    h('button', { type: 'button', class: 'btn btn-sm btn-outline-secondary', disabled: !searchMatches.value.length,
                        onClick: () => jumpMatch(1) }, 'Next'),
                    h('small', { role: 'status' }, query.value
                        ? searchMatches.value.length ? `${matchIndex.value + 1} of ${searchMatches.value.length}` : 'No matches'
                        : 'All programs'),
                ]) : null,
                h('div', { class: 'action-group' }, [
                    h('small', { role: 'status' }, draftStatus.value || (dirty.value ? 'Unsaved changes' : 'Changes stay local until Save')),
                    availableDrafts.value.length ? h('small', 'Another browser draft exists. Compare it before replacing edits; saves are checked for newer revisions.') : null,
                    h('button', { type: 'button', class: 'btn btn-sm btn-link', onClick: exportDraft }, 'Export draft'),
                    conflict.value ? h('button', { type: 'button', class: 'btn btn-sm btn-outline-secondary', onClick: compareLatest }, 'Compare latest saved version') : null,
                ]),
            ])
        }
        function recoveryDialog() {
            const model = editDialog.value
            if (!model) return null
            const button = (text, onClick, attrs = {}) => h('button', {
                type: 'button', class: 'btn btn-secondary', onClick, ...attrs,
            }, text)
            let title, content, actions
            if (model.kind === 'leave') {
                title = 'Keep your unsaved changes?'
                content = [
                    h('p', 'Keep a draft in this browser, or explicitly discard your edits. Neither option changes live programming.'),
                    model.message ? h('p', { role: 'alert', class: 'text-danger' }, model.message) : null,
                    !draftStore ? h('p', 'Draft storage is unavailable. Export your work before leaving.') : null,
                ]
                actions = [
                    button('Discard changes', () => leaveEditor('discard'), { class: 'btn btn-outline-danger channel-discard' }),
                    button('Return to editing', cancelDialog, { autofocus: true }),
                    button('Keep draft', () => leaveEditor('keep'), { class: 'btn btn-primary', disabled: !draftStore }),
                ]
            } else if (model.kind === 'versions') {
                title = 'Saved versions'
                content = [
                    h('p', 'Up to 20 versions per channel, within a 64 MiB history budget. Opening a version creates a draft; it does not change the live channel.'),
                    sourceSupported ? h('p', 'Source and recipe choices stay as currently edited. Saved queues and aired positions are not rewound.') : null,
                    ...model.versions.map((version, index) => h('div', { class: 'channel-version-row', key: version.revision }, [
                        h('span', `${new Date(version.savedAt).toLocaleString()} - ${version.name} - ${version.programs} programs`),
                        button('Compare', () => compareVersion(version)),
                        index ? button('Remove recovery version', async () => {
                            await props.dizquetv.removeChannelVersion(props.editorContext.id, version.revision)
                                .then(savedVersions, problem => { dialogFailure(`Unable to remove recovery version: ${problem.message}`) })
                        }) : null,
                    ])),
                    !model.versions.length ? h('p', 'No saved versions yet. The first Save creates recovery history.') : null,
                ]
            } else if (model.kind === 'drafts') {
                title = 'Browser drafts'
                content = [
                    h('p', 'Drafts are local to this browser and instance. Separate tabs keep separate drafts. Nothing is restored automatically.'),
                    ...availableDrafts.value.map(draft => h('div', { class: 'channel-version-row', key: draft.key }, [
                        h('span', `${new Date(draft.updatedAt).toLocaleString()} - ${draft.name} - ${draft.programs} programs`),
                        button('Compare draft', () => recoverDraft(draft)),
                        button('Discard draft', async () => {
                            try {
                                await draftStore.remove(draft.key, draft.updatedAt)
                                availableDrafts.value = availableDrafts.value.filter(item => item.key !== draft.key)
                                if (!availableDrafts.value.length) editDialog.value = null
                            } catch (problem) { dialogFailure(`Unable to discard draft: ${problem.message}`) }
                        }, { class: 'btn btn-outline-danger' }),
                    ])),
                ]
            } else {
                title = model.label
                const summary = (label, state) => {
                    const minutes = Math.round(state.items.reduce((sum, item) => sum + Number(item.value.duration || 0), 0) / MINUTE)
                    return h('section', [
                        h('h2', label), h('strong', `${state.items.length} programs`),
                        h('p', `${Math.floor(minutes / 60)}h ${minutes % 60}m`),
                        h('p', `${state.metadata.number} - ${state.metadata.name}`),
                    ])
                }
                const changes = []
                const settingChanges = [...new Set([...Object.keys(model.before.metadata), ...Object.keys(model.after.metadata)])]
                    .filter(key => !['_revision', '_channelId'].includes(key) &&
                        JSON.stringify(model.before.metadata[key]) !== JSON.stringify(model.after.metadata[key]))
                const length = Math.max(model.before.items.length, model.after.items.length)
                for (let index = 0; index < length && changes.length < 6; index++) {
                    const before = model.before.items[index], after = model.after.items[index]
                    if (!before || !after || before.signature !== after.signature) changes.push(h('li', { key: index },
                        `${index + 1}: ${before ? programTitle(before.value) : '(empty)'} -> ${after ? programTitle(after.value) : '(removed)'}`))
                }
                content = [
                    h('p', 'Live programming is unchanged until you explicitly Save. Apply uses this exact computed result and can be undone within the history budget.'),
                    model.stale ? h('p', { class: 'text-danger' }, 'This draft is based on an older saved version. After opening it, compare against the latest version before saving.') : null,
                    h('div', { class: 'channel-edit-comparison' }, [
                        summary(model.latest ? 'Newer saved version' : 'Current draft', model.before),
                        summary('After applying', model.after),
                    ]),
                    h('h2', 'First changed entries'),
                    changes.length ? h('ol', changes) : h('p', 'Program order is unchanged; channel settings may differ.'),
                    settingChanges.length ? h('details', [
                        h('summary', `Changed channel settings (${settingChanges.length})`),
                        h('dl', settingChanges.flatMap(key => [
                            h('dt', key),
                            h('dd', [
                                h('strong', model.latest ? 'Saved: ' : 'Before: '),
                                JSON.stringify(model.before.metadata[key]) || '(not set)',
                                h('br'),
                                h('strong', 'Draft: '), JSON.stringify(model.after.metadata[key]) || '(not set)',
                            ]),
                        ])),
                    ]) : null,
                    editHistory.memory([model.before, model.after]) > editHistory.bytes
                        ? h('p', { class: 'text-danger' }, 'This operation exceeds the undo memory budget. Export the current draft first; applying may clear earlier undo history.') : null,
                ]
                actions = [
                    button('Keep editing', cancelDialog, { autofocus: true }),
                    button(model.latest ? 'Keep these edits against latest' : 'Apply to draft', () => {
                        if (!editHistory.same(model.latest ? model.after : model.before, editHistory.capture(channel))) {
                            dialogFailure('The draft changed while this review was open. Keep editing and review the operation again.')
                            return
                        }
                        if (model.latest) { Object.assign(props.editorContext, model.latest); conflict.value = false; error.value = {} }
                        if (model.draft) {
                            recoveredDraft = model.draft
                            if (model.stale) {
                                props.editorContext.revision = model.draft.base.revision
                                conflict.value = true
                            }
                            availableDrafts.value = availableDrafts.value.filter(item => item.key !== model.draft.key)
                        }
                        applyEditState(model.after, model.label)
                        if (model.latest || model.draft) scheduleDraft()
                    }, { class: 'btn btn-primary' }),
                ]
            }
            if (model.message && model.kind !== 'leave') content.unshift(h('p', { role: 'alert', class: 'text-danger' }, model.message))
            return h(EditDialog, { key: model.kind + (model.label || ''), title, onClose: cancelDialog }, {
                default: () => content,
                actions: () => actions || [button('Keep editing', cancelDialog, { autofocus: true })],
            })
        }
        function editorKeys(event) {
            if (editDialog.value || !(event.ctrlKey || event.metaKey) || event.altKey ||
                event.target.closest('input,textarea,select,[contenteditable="true"]')) return
            if (event.key.toLowerCase() === 'z') { event.preventDefault(); undoEdit(!event.shiftKey) }
        }
        function modal() {
            const body = tab.value === 'basic' ? basicTab()
                : tab.value === 'programming' ? programmingTab()
                    : ['sources', 'recipe'].includes(tab.value) ? h(SourceEditor, {
                        draft: channel._sourceEditor, status: sourceStatus.value, message: sourceMessage.value,
                        busy: sourceBusy.value, disabled: sourceDisabled.value, view: tab.value, attempt: sourceAttempt.value,
                        onChange: recordEdit, onBrowse: showPlexLibrary, onRefresh: refreshSources, onCheck: checkSource,
                    })
                    : tab.value === 'flex' ? flexTab()
                        : tab.value === 'epg' ? epgTab()
                            : tab.value === 'generated' ? null
                            : tab.value === 'ffmpeg' ? ffmpegTab() : onDemandTab()
            return h('div', { class: 'modal', style: { display: props.visible ? 'block' : 'none', backgroundColor: 'rgba(0,0,0,.5)' } }, [
                h('div', { class: `modal-dialog modal-xl channel-editor-dialog ${showTools.value ? 'channel-editor-modal-big' : ''}` }, [
                    h('div', {
                        class: 'modal-content', inert: saving.value ? '' : undefined, 'aria-busy': saving.value,
                        onChange: () => recordEdit('Change channel settings'), onKeydown: editorKeys,
                        onInput: event => {
                            if (!props.editorContext || event.target.closest('.channel-recovery-toolbar,.tools-pane')) return
                            dirty.value = true
                            draftStatus.value = 'Unsaved changes - draft pending'
                            clearTimeout(fieldTimer)
                            fieldTimer = setTimeout(() => recordEdit('Edit channel field'), 500)
                        },
                    }, [
                        h('div', { class: 'modal-header' }, [
                            h('ul', { class: 'nav nav-tabs' }, [
                                tabButton('Properties', 'basic'), tabButton('Programming', 'programming'),
                                ...(sourceSupported ? [tabButton('Sources', 'sources'), tabButton('Recipe', 'recipe')] : []),
                                tabButton('Flex', 'flex'), tabButton('EPG', 'epg'),
                                ...(props.dizquetv.saveGeneratedChannel ? [tabButton('Generated TV', 'generated')] : []),
                                tabButton('FFmpeg', 'ffmpeg'), tabButton('On-demand', 'ondemand'),
                            ]),
                            h('h5', { class: 'modal-title' }, isNewChannel.value
                                ? 'Create Channel'
                                : `${channel.number == null ? '?' : channel.number} - ${channel.name || 'Unnamed'}`),
                        ]),
                        recoveryToolbar(),
                        body,
                        (tab.value === 'generated' || (isNewChannel.value && generatedVisited.value)) ? generatedTab() : null,
                        h('div', { class: 'modal-footer' }, [
                            error.value.any ? h('span', { class: 'text-danger' }, 'There were errors. Please review the form.') : null,
                            !channel.programs.length && !['programming', 'generated'].includes(tab.value)
                                ? h('span', { class: 'text-info' }, 'Use the Programming tab to add programs.') : null,
                            h('div', { class: 'action-group editor-actions' }, [
                                h('button', { class: 'btn btn-sm btn-link', type: 'button', onClick: () => finish() }, 'Cancel'),
                                isNewChannel.value && tab.value === 'generated' ? null : h('button', {
                                    class: 'btn btn-sm btn-primary',
                                    type: 'button',
                                    disabled: saving.value || sourceBusy.value || !channel.programs.length,
                                    onClick: () => finish(channel),
                                }, isNewChannel.value ? 'Add Channel' : 'Update Channel'),
                            ]),
                        ]),
                    ]),
                ]),
                ...childComponents(),
                recoveryDialog(),
            ])
        }

        onMounted(() => {
            showTools.value = typeof localStorage !== 'undefined' && localStorage.getItem('channel-tools') === 'on'
            advancedTools.value = typeof localStorage !== 'undefined' &&
                localStorage.getItem('channel-programming-advanced-tools') === 'show'
            toolsPosition.value = typeof localStorage !== 'undefined' &&
                localStorage.getItem('channel-tools-position') === 'left' ? 'left' : 'right'
            const height = typeof localStorage !== 'undefined'
                ? Number.parseFloat(localStorage.getItem('channel-programming-list-height')) : NaN
            programListHeight.value = Number.isFinite(height) ? Math.min(64, Math.max(1, height)) : 30
            loadAuxiliaryData()
            loadDrafts()
            refreshSources()
            if (typeof window !== 'undefined') {
                window.addEventListener('beforeunload', warnBeforeLeave)
                window.addEventListener('dizquetv-before-navigate', guardNavigation)
            }
        })
        function warnBeforeLeave(event) {
            recordEdit('Edit channel field')
            if (dirty.value) { event.preventDefault(); event.returnValue = '' }
        }
        function guardNavigation(event) {
            recordEdit('Change channel settings')
            if (!dirty.value || !props.editorContext) return
            event.preventDefault()
            pendingNavigation = event.detail
            editDialog.value = { kind: 'leave' }
        }
        onBeforeUnmount(() => {
            disposed.value = true
            if (draftEvents) { draftEvents.close(); draftEvents = null }
            clearTimeout(draftTimer)
            clearTimeout(fieldTimer)
            if (typeof window !== 'undefined') {
                window.removeEventListener('beforeunload', warnBeforeLeave)
                window.removeEventListener('dizquetv-before-navigate', guardNavigation)
            }
            if (!saving.value) {
                const pending = leaving ? Promise.resolve() : persistDraft().catch(() => {})
                pending.finally(() => { if (draftStore) draftStore.close() })
            }
        })

        return () => modal()
    },
}

module.exports.clone = clone
module.exports.defaultWatermark = defaultWatermark
module.exports.makeDefaultChannel = makeDefaultChannel
module.exports.normalizeChannel = normalizeChannel
module.exports.decoratePrograms = decoratePrograms
module.exports.channelForSave = channelForSave
module.exports.validateChannel = validateChannel
module.exports.validURL = validURL
module.exports.dateInputValue = dateInputValue
module.exports.PAD_TIME_OPTIONS = PAD_TIME_OPTIONS
module.exports.padSchedulePrograms = padSchedulePrograms
module.exports.cyclicShufflePrograms = cyclicShufflePrograms
module.exports.findCurrentProgramIndex = findCurrentProgramIndex
module.exports.getProgramWindow = getProgramWindow
module.exports.CHANNEL_CONFIG_DEPENDENCIES = CHANNEL_CONFIG_DEPENDENCIES
