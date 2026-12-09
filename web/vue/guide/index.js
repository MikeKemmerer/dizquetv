const { h, onMounted, onUnmounted, ref } = require('vue')

const MINUTE = 60 * 1000
const ZOOM_LEVELS = {
    1: { duration: 50, interval: 10, before: 5 },
    2: { duration: 100, interval: 15, before: 10 },
    3: { duration: 190, interval: 30, before: 15 },
    4: { duration: 270, interval: 60, before: 15 },
    5: { duration: 380, interval: 90, before: 15 }
}

const timeFormatter = new Intl.DateTimeFormat('default', {
    hour12: true,
    hour: 'numeric',
    minute: 'numeric'
})

function hourMinute(date) {
    return timeFormatter.format(date)
}

function translate(key, values, fallback) {
    if (typeof window !== 'undefined' && window.i18next && typeof window.i18next.t === 'function') {
        const translated = window.i18next.t(key, values)
        if (translated !== key) return translated
    }
    return fallback
}

module.exports = {
    name: 'GuideRoute',
    props: { dizquetv: { type: Object, required: true } },
    setup(props) {
        const zoomLevel = ref(3)
        const duration = ref(190 * MINUTE)
        const interval = ref(30 * MINUTE)
        const before = ref(15 * MINUTE)
        const offset = ref(0)
        const channelNumbers = ref([])
        const channels = ref({})
        const times = ref([])
        const t0 = ref(0)
        const nowPosition = ref(0)
        const showNow = ref(false)
        const enableBack = ref(false)
        const enableNext = ref(false)
        const localeVersion = ref(0)
        const colspanPercent = ref(87 / 190)
        const channelColspan = ref(28)
        let lastUpdate = -1
        let refreshHandle = null
        let nowHandle = null
        let i18next = null
        let localeListener = null
        let disposed = false
        let refreshVersion = 0
        let guideStatusLoaded = false

        function updateBasics() {
            const channelWidth = 13
            colspanPercent.value = (100 - channelWidth) / (duration.value / MINUTE)
            channelColspan.value = Math.floor(channelWidth / colspanPercent.value)
        }

        function updateJustNow() {
            const now = Date.now()
            if (t0.value <= now && now < t0.value + duration.value) {
                const minutesFromStart = (now - t0.value) / MINUTE
                nowPosition.value = (channelColspan.value + minutesFromStart) * colspanPercent.value
                if (nowPosition.value >= 50 && offset.value >= 0) {
                    offset.value = 0
                    adjustZoom()
                }
                showNow.value = true
            } else {
                showNow.value = false
            }
        }

        function buildTimes() {
            const result = []
            let pending = 0
            const addDuration = (value) => {
                const remainder = (pending + value) % MINUTE
                const rounded = pending + value - remainder
                pending = remainder
                return Math.floor(rounded / MINUTE)
            }
            const deleteIfZero = () => {
                if (result.length > 0 && result[result.length - 1].duration < 1) result.pop()
            }

            let remaining = duration.value
            let time = t0.value
            if (time % interval.value !== 0) {
                const difference = interval.value - time % interval.value
                result.push({ duration: addDuration(difference) })
                deleteIfZero()
                time += difference
                remaining -= difference
            }
            while (remaining > 0) {
                const amount = Math.min(remaining, interval.value)
                result.push({ duration: addDuration(amount), label: hourMinute(new Date(time)) })
                time += amount
                remaining -= amount
            }
            times.value = result
        }

        function cancelRefreshTimer() {
            if (refreshHandle !== null) {
                clearTimeout(refreshHandle)
                refreshHandle = null
            }
        }

        function setupTimer() {
            cancelRefreshTimer()
            if (!disposed) refreshHandle = setTimeout(checkUpdates, 60000)
        }

        async function loadChannel(number, requestVersion) {
            const startTime = t0.value
            const endTime = startTime + duration.value
            const lineup = await props.dizquetv.getChannelLineup(
                number,
                new Date(startTime),
                new Date(endTime)
            )
            if (disposed || requestVersion !== refreshVersion) return

            const channel = {
                icon: lineup.icon,
                number: lineup.number,
                name: lineup.name,
                altTitle: `${lineup.number} - ${lineup.name}`,
                programs: []
            }
            let pending = 0
            let totalAdded = 0
            const addDuration = (value) => {
                totalAdded += value
                const remainder = (pending + value) % MINUTE
                const rounded = pending + value - remainder
                pending = remainder
                return Math.floor(rounded / MINUTE)
            }
            const deleteIfZero = () => {
                const last = channel.programs[channel.programs.length - 1]
                if (last && last.duration < 1) channel.programs.pop()
            }

            for (let index = 0; index < lineup.programs.length; index++) {
                const program = lineup.programs[index]
                const originalStart = new Date(program.start)
                const originalStop = new Date(program.stop)
                let start = originalStart.getTime()
                let stop = originalStop.getTime()
                let hasStart = true
                let hasStop = true
                if (start < startTime) {
                    start = startTime
                    hasStart = false
                    enableBack.value = true
                } else if (start > startTime && index === 0) {
                    channel.programs.push({
                        duration: addDuration(start - startTime),
                        showTitle: '',
                        start: false,
                        end: true
                    })
                    deleteIfZero()
                }
                if (stop > endTime) {
                    stop = endTime
                    hasStop = false
                    enableNext.value = true
                }

                let subTitle
                let episodeTitle
                let altTitle = `${hourMinute(originalStart)}-${hourMinute(originalStop)}`
                if (typeof program.title !== 'undefined') altTitle += ` · ${program.title}`
                if (typeof program.sub !== 'undefined') {
                    const season = String(program.sub.season).padStart(2, '0')
                    const episode = String(program.sub.episode).padStart(2, '0')
                    subTitle = `S${season} · E${episode}`
                    altTitle += ` ${subTitle}`
                    episodeTitle = program.sub.title
                } else if (typeof program.date === 'undefined') {
                    subTitle = '.'
                } else {
                    subTitle = program.date.slice(0, 4)
                }
                channel.programs.push({
                    duration: addDuration(stop - start),
                    altTitle,
                    showTitle: program.title,
                    subTitle,
                    episodeTitle,
                    start: hasStart,
                    end: hasStop
                })
                deleteIfZero()
            }

            if (totalAdded < duration.value) {
                channel.programs.push({
                    duration: addDuration(duration.value - totalAdded),
                    showTitle: '',
                    start: false,
                    end: true
                })
                deleteIfZero()
            }
            channels.value = { ...channels.value, [number]: channel }
        }

        async function refreshManaged(skipStatus) {
            if (skipStatus === true && !guideStatusLoaded) {
                buildTimes()
                return
            }

            const requestVersion = ++refreshVersion
            const updateWindow = () => {
                const now = Date.now()
                const roundedNow = now - now % MINUTE
                t0.value = roundedNow - before.value + offset.value
                updateJustNow()
                buildTimes()
            }
            updateWindow()

            if (skipStatus !== true) {
                channelNumbers.value = [0]
                channels.value = { 0: { loading: true } }
                const status = await props.dizquetv.getGuideStatus()
                if (disposed || requestVersion !== refreshVersion) return
                lastUpdate = new Date(status.lastUpdate).getTime()
                guideStatusLoaded = true
                channelNumbers.value = status.channelNumbers
                channels.value = {}
                updateWindow()
            }

            const numbers = channelNumbers.value.slice()
            const pendingChannels = { ...channels.value }
            for (const number of numbers) {
                pendingChannels[number] = { ...(pendingChannels[number] || {}), loading: true }
            }
            channels.value = pendingChannels
            enableBack.value = false
            enableNext.value = false
            await Promise.all(numbers.map((number) => loadChannel(number, requestVersion)))
            if (!disposed && requestVersion === refreshVersion) setupTimer()
        }

        async function refresh(skipStatus) {
            try {
                await refreshManaged(skipStatus)
            } catch (error) {
                console.error('Refresh failed?', error)
            }
        }

        async function checkUpdates() {
            if (disposed) return
            try {
                const status = await props.dizquetv.getGuideStatus()
                if (disposed) return
                const updateTime = new Date(status.lastUpdate).getTime()
                if (updateTime > lastUpdate) {
                    await refreshManaged()
                } else {
                    setupTimer()
                }
            } catch (error) {
                console.error(error)
                setupTimer()
            }
        }

        async function adjustZoom() {
            const settings = ZOOM_LEVELS[zoomLevel.value]
            duration.value = settings.duration * MINUTE
            interval.value = settings.interval * MINUTE
            before.value = settings.before * MINUTE
            updateBasics()
            await refresh(true)
        }

        async function zoomIn() {
            zoomLevel.value = Math.max(1, zoomLevel.value - 1)
            await adjustZoom()
        }

        async function zoomOut() {
            zoomLevel.value = Math.min(5, zoomLevel.value + 1)
            await adjustZoom()
        }

        async function back() {
            offset.value -= interval.value * 7 / 8
            await adjustZoom()
        }

        async function next() {
            offset.value += interval.value * 7 / 8
            await adjustZoom()
        }

        function zoomInEnabled() {
            return zoomLevel.value > 1
        }

        function zoomOutEnabled() {
            return zoomLevel.value < 5
        }

        function controlButton(icon, action, disabled, label) {
            return h('button', {
                class: 'btn btn-sm btn-outline-secondary',
                disabled,
                type: 'button',
                title: label,
                'aria-label': label,
                onClick: action
            }, [h('span', { class: `fa ${icon}`, 'aria-hidden': 'true' })])
        }

        function navigation() {
            return h('div', { class: 'guide-controls action-group', role: 'group', 'aria-label': 'Guide controls' }, [
                controlButton('fa-search-plus', zoomIn, !zoomInEnabled(), 'Zoom in'),
                controlButton('fa-search-minus', zoomOut, !zoomOutEnabled(), 'Zoom out'),
                controlButton('fa-arrow-left', back, !enableBack.value, 'Earlier'),
                controlButton('fa-arrow-right', next, !enableNext.value, 'Later')
            ])
        }

        function timeHeaders() {
            return times.value.map((time, index) => h('th', {
                class: `hour ${index % 2 === 1 ? 'even' : 'odd'}`,
                colspan: time.duration,
                key: `time-${index}`
            }, time.label || ''))
        }

        function headerRow(key) {
            return h('tr', { key }, [
                h('th', { colspan: channelColspan.value, class: 'even' }, 'Channel'),
                ...timeHeaders()
            ])
        }

        function channelRow(number, index) {
            const channel = channels.value[number] || {}
            const rowClass = index % 2 === 0 ? 'even' : 'odd'
            const cells = [
                h('td', { title: channel.altTitle, class: 'even channel-number', colspan: channelColspan.value }, [
                    h('div', { class: 'guide-identity' }, [
                        h('a', {
                            role: 'button',
                            href: `/media-player/${number}.m3u`,
                            title: translate(
                                'guide.attempt_to_play_channel',
                                { title: channel.altTitle || number },
                                `Attempt to play channel ${channel.altTitle || number}`
                            ),
                            class: 'btn btn-sm play-channel',
                            'aria-label': translate(
                                'guide.attempt_to_play_channel',
                                { title: channel.altTitle || number },
                                `Attempt to play channel ${channel.altTitle || number}`
                            )
                        }, [
                            h('span', String(channel.number === undefined ? number : channel.number)),
                            h('span', { class: 'fa fa-play', 'aria-hidden': 'true' })
                        ]),
                        h('div', { class: 'guide-logo' }, [
                            channel.icon ? h('img', {
                                src: channel.icon,
                                alt: channel.name || ''
                            }) : null
                        ])
                    ])
                ])
            ]
            if (channel.loading) {
                cells.push(h('td', { class: 'odd program', colspan: Math.floor(duration.value / MINUTE) }, [
                    h('div', { class: 'loader' })
                ]))
            } else {
                for (const [programIndex, program] of (channel.programs || []).entries()) {
                    const classes = ['program', program.end ? 'program-with-end' : '', program.start ? 'program-with-start' : '', programIndex % 2 === 1 ? 'even' : 'odd'].filter(Boolean).join(' ')
                    cells.push(h('td', {
                        colspan: program.duration,
                        title: program.altTitle,
                        class: classes,
                        key: `program-${number}-${programIndex}`
                    }, [
                        h('div', { class: 'guide-program' }, [
                            h('div', { class: 'show-title' }, program.showTitle || ''),
                            h('div', { class: 'sub-title' }, [
                                program.subTitle || '',
                                h('span', { class: 'episodeTitle' }, program.episodeTitle || '')
                            ])
                        ])
                    ]))
                }
            }
            return h('tr', {
                key: `channel-${number}`,
                class: `guide-channel-row ${rowClass}`
            }, cells)
        }

        onMounted(() => {
            updateBasics()
            if (typeof window !== 'undefined' && window.i18next &&
                typeof window.i18next.on === 'function' && typeof window.i18next.off === 'function') {
                i18next = window.i18next
                localeListener = () => { localeVersion.value++ }
                i18next.on('initialized', localeListener)
                i18next.on('languageChanged', localeListener)
            }
            refresh()
            nowHandle = setInterval(updateJustNow, 10000)
        })

        onUnmounted(() => {
            disposed = true
            refreshVersion++
            cancelRefreshTimer()
            if (nowHandle !== null) clearInterval(nowHandle)
            if (i18next && localeListener) {
                i18next.off('initialized', localeListener)
                i18next.off('languageChanged', localeListener)
            }
        })

        return () => {
            localeVersion.value
            return h('div', { class: 'guide-route' }, [
                h('div', { class: 'page-heading' }, [
                    h('h5', { id: 'guide-title' }, translate('guide.title', undefined, 'Guide')),
                    navigation()
                ]),
                h('div', {
                    class: 'guide-scroll', tabindex: 0, role: 'region',
                    'aria-labelledby': 'guide-title'
                }, [
                    h('div', { class: 'guide-grid' }, [
                        h('table', {
                            class: 'table tvguide',
                            style: { 'column-width': `${colspanPercent.value}%` }
                        }, [
                            h('thead', [headerRow('header-top')]),
                            h('tbody', channelNumbers.value.map(channelRow)),
                            h('tfoot', [headerRow('header-bottom')])
                        ]),
                        showNow.value
                            ? h('div', { class: 'tv-guide-now', style: { left: `${nowPosition.value}%` } })
                            : null
                    ])
                ]),
                navigation()
            ])
        }
    }
}
