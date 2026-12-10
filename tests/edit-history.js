const assert = require('node:assert/strict')
const { EditHistory } = require('../web/vue/channel/edit-history')

const sample = () => ({
    number: 7, name: 'Synthetic history', startTime: new Date('2024-01-01T00:00:00Z'),
    programs: [{ title: 'Duplicate', duration: 1000 }, { title: 'Duplicate', duration: 2000 }],
    fillerCollections: [],
})
const channel = sample()
const history = new EditHistory(channel)
channel.fillerCollections.push({ id: 'none', weight: 300 })
channel.programs[0].start = new Date()
channel.programs[0].$index = 0
assert.equal(history.push(channel), false, 'Derived rendering state is not an edit')
channel.programs.reverse()
assert(history.push(channel, 'Reverse'))
channel.programs[0].duration = 3000
assert(history.push(channel, 'Duration'))
history.move(channel, true)
assert.equal(channel.programs[0].duration, 2000)
history.move(channel, true)
assert.equal(channel.programs[0].duration, 1000)
assert(channel.startTime instanceof Date)
assert.equal(channel.startTime.toISOString(), '2024-01-01T00:00:00.000Z')
history.move(channel, false)
assert.equal(channel.programs[0].duration, 2000)
channel.name = 'Replacement branch'
history.push(channel, 'Rename')
assert.equal(history.redo.length, 0)
for (let index = 0; index < 70; index++) { channel.name = `Edit ${index}`; history.push(channel) }
assert.equal(history.undo.length, 50)
const limited = new EditHistory(channel, { bytes: 1 })
channel.name = 'Too large'
limited.push(channel)
assert.equal(limited.undo.length, 0)

const large = sample()
large.programs = Array.from({ length: 50000 }, (_, index) => ({ title: `Synthetic ${index}`, duration: 1000, key: `/synthetic/${index}` }))
const start = performance.now()
const scale = new EditHistory(large)
const original = scale.current
large.programs.reverse()
scale.push(large, 'Reverse long schedule')
assert.equal(scale.current.items[0], original.items[49999], 'Reordering shares program payloads')
assert(scale.memory([original, scale.current]) < 64 * 1024 * 1024)
scale.move(large, true)
assert.equal(large.programs[0].title, 'Synthetic 0')
console.log(`Editor history and 50,000-program sharing checks passed (${Math.round(performance.now() - start)} ms)`)
