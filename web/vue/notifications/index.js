const { h, onMounted, onUnmounted, ref } = require('vue')

const FADE_IN_START = 100
const FADE_IN_END = 1000
const FADE_OUT_START = 10000
const TOTAL_DURATION = 11000
const RESET_INTERVAL = 10000

module.exports = {
    name: 'ToastNotifications',
    setup() {
        const toasts = ref([])
        let eventSource = null
        let resetHandle = null
        let refreshHandle = null
        let disposed = false
        let nextId = 0

        function updateToasts() {
            if (refreshHandle !== null) clearTimeout(refreshHandle)
            refreshHandle = null
            if (disposed) return

            const now = Date.now()
            let wait = Infinity
            toasts.value = toasts.value.filter((toast) => {
                const age = now - toast.time
                if (age >= TOTAL_DURATION) return false
                let phase
                let next
                if (age < FADE_IN_START) {
                    phase = 'about-to-fade-in'
                    next = FADE_IN_START
                } else if (age < FADE_IN_END) {
                    phase = 'fade-in'
                    next = FADE_IN_END
                } else if (age < FADE_OUT_START) {
                    next = FADE_OUT_START
                } else {
                    phase = 'fade-out'
                    next = TOTAL_DURATION
                }
                toast.clazz = { [toast.deco]: true }
                if (phase) toast.clazz[phase] = true
                wait = Math.min(wait, next - age)
                return true
            })
            if (wait !== Infinity) refreshHandle = setTimeout(updateToasts, wait)
        }

        function setResetTimer() {
            if (resetHandle !== null) clearTimeout(resetHandle)
            resetHandle = setTimeout(connect, RESET_INTERVAL)
        }

        function connect() {
            if (disposed) return
            if (eventSource !== null) eventSource.close()
            setResetTimer()
            const source = new EventSource('api/events')
            eventSource = source

            source.addEventListener('heartbeat', () => {
                if (!disposed && source === eventSource) setResetTimer()
            })
            for (const [type, title] of [
                ['settings-update', 'Settings Update'],
                ['xmltv', 'TV Guide'],
                ['lifecycle', 'Server']
            ]) {
                source.addEventListener(type, (event) => {
                    if (disposed || source !== eventSource) return
                    const data = JSON.parse(event.data)
                    toasts.value.push({
                        id: nextId++,
                        title,
                        text: data.message,
                        deco: 'bg-' + data.level,
                        time: Date.now()
                    })
                    updateToasts()
                })
            }
        }

        function destroy(toast) {
            toasts.value = toasts.value.filter((item) => item.id !== toast.id)
            updateToasts()
        }

        onMounted(connect)
        onUnmounted(() => {
            disposed = true
            if (resetHandle !== null) clearTimeout(resetHandle)
            if (refreshHandle !== null) clearTimeout(refreshHandle)
            if (eventSource !== null) eventSource.close()
            eventSource = null
        })

        return () => h('div', {
            style: { position: 'fixed', top: '30px', right: '30px', width: '400px', zIndex: 1000000 }
        }, toasts.value.map((toast) => h('div', {
            key: toast.id,
            class: ['dizque-toast', toast.clazz],
            onClick: () => destroy(toast)
        }, [
            h('div', { class: 'flex-container' }, [
                h('div', [h('strong', String(toast.title))]),
                h('div', { class: 'flex-pull-right' }, [
                    h('button', {
                        type: 'button',
                        class: 'ml-2 mb-1 close',
                        'data-dismiss': 'toast',
                        'aria-label': 'Close'
                    }, [h('span', { 'aria-hidden': 'true' }, '×')])
                ])
            ]),
            h('div', toast.text == null ? '' : String(toast.text))
        ])))
    }
}
