const { toRaw } = require('vue')

const clone = value => JSON.parse(JSON.stringify(value))

class EditHistory {
    constructor(channel, { limit = 50, bytes = 64 * 1024 * 1024 } = {}) {
        this.limit = limit
        this.bytes = bytes
        this.cache = new WeakMap()
        this.undo = []
        this.redo = []
        this.current = this.capture(channel)
    }

    capture(channel) {
        const { programs, ...rest } = channel
        const metadata = clone(rest)
        delete metadata.duration
        metadata.fillerCollections = (metadata.fillerCollections || []).filter(filler => filler.id !== 'none')
        for (const filler of metadata.fillerCollections || []) {
            delete filler.options
            delete filler.percentage
        }
        const items = (programs || []).map(program => {
            const raw = toRaw(program)
            const { start, stop, $index, ...editable } = raw
            const signature = JSON.stringify(editable)
            const cached = this.cache.get(raw)
            if (cached && cached.signature === signature) return cached
            const entry = { signature, value: JSON.parse(signature) }
            this.cache.set(raw, entry)
            return entry
        })
        return { metadata, signature: JSON.stringify(metadata), items }
    }

    same(a, b) {
        return a.signature === b.signature && a.items.length === b.items.length &&
            a.items.every((entry, index) => entry.signature === b.items[index].signature)
    }

    memory(states) {
        const entries = new Set()
        let bytes = 0
        for (const state of states) {
            bytes += state.signature.length * 2 + state.items.length * 8
            for (const entry of state.items) {
                if (!entries.has(entry)) { entries.add(entry); bytes += entry.signature.length * 2 + 128 }
            }
        }
        return bytes
    }

    push(channel, label = 'Edit channel') {
        const next = this.capture(channel)
        if (this.same(this.current, next)) return false
        this.undo.push({ state: this.current, label })
        this.current = next
        this.redo = []
        while (this.undo.length > this.limit ||
            (this.undo.length && this.memory([this.current, ...this.undo.map(item => item.state)]) > this.bytes)) {
            this.undo.shift()
        }
        return true
    }

    restore(channel, state) {
        Object.keys(channel).forEach(key => { delete channel[key] })
        Object.assign(channel, clone(state.metadata))
        channel.startTime = new Date(channel.startTime)
        if (!(channel.fillerCollections || []).some(filler => filler.id === 'none')) {
            channel.fillerCollections = [...(channel.fillerCollections || []), { id: 'none', weight: 300, cooldown: 0, cooldownMinutes: 0 }]
        }
        channel.programs = state.items.map(entry => {
            const program = clone(entry.value)
            this.cache.set(program, entry)
            return program
        })
        this.current = this.capture(channel)
    }

    move(channel, backward) {
        const from = backward ? this.undo : this.redo
        const to = backward ? this.redo : this.undo
        const entry = from.pop()
        if (!entry) return false
        to.push({ state: this.current, label: entry.label })
        this.restore(channel, entry.state)
        return true
    }

    value(state = this.current) {
        return { ...clone(state.metadata), programs: state.items.map(entry => clone(entry.value)) }
    }
}

module.exports = { EditHistory }
