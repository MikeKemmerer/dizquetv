const assert = require('assert')
global.Document = class Document {}
global.ShadowRoot = class ShadowRoot {}
const { createRenderer, h, nextTick } = require('vue')
const {
    programConfig,
    flexConfig,
    channelRedirect,
    frequencyTweak,
    removeShows,
} = require('../web/vue/channel-children')

function node(type, text = '') {
    return {
        type, text, props: {}, children: [], parent: null,
        addEventListener() {},
        removeEventListener() {},
        getRootNode() { return this },
    }
}

const renderer = createRenderer({
    createElement: type => {
        const element = node(type)
        if (type === 'select') {
            Object.defineProperty(element, 'options', {
                get() { return this.children.filter(child => child.type === 'option') },
            })
        }
        return element
    },
    createText: text => node('#text', text),
    createComment: text => node('#comment', text),
    setText(target, text) { target.text = text },
    setElementText(target, text) { target.text = text; target.children = [] },
    patchProp(target, key, previous, next) { target.props[key] = next },
    insert(child, parent, anchor = null) {
        if (child.parent) {
            const oldChildren = child.parent.children
            oldChildren.splice(oldChildren.indexOf(child), 1)
        }
        child.parent = parent
        const index = anchor ? parent.children.indexOf(anchor) : -1
        if (index === -1) parent.children.push(child)
        else parent.children.splice(index, 0, child)
    },
    remove(child) {
        if (!child.parent) return
        const children = child.parent.children
        children.splice(children.indexOf(child), 1)
        child.parent = null
    },
    parentNode: target => target.parent,
    nextSibling(target) {
        if (!target.parent) return null
        return target.parent.children[target.parent.children.indexOf(target) + 1] || null
    },
})

async function mount(component, props) {
    const root = node('root')
    const results = []
    const vnode = h(component, { ...props, onDone: result => results.push(result) })
    renderer.render(vnode, root)
    await nextTick()
    return { vm: vnode.component.proxy, results, root }
}

async function run() {
    const inputProgram = {
        type: 'episode', title: 'Synthetic episode', showTitle: 'Synthetic show',
        season: 1, episode: 2, summary: 'Fixture summary', customField: { keep: true },
    }
    const program = await mount(programConfig, { visible: true, program: inputProgram })
    program.vm.edited.title = ''
    program.vm.finished()
    assert.strictEqual(program.results.length, 0, 'invalid program titles do not save')
    assert.strictEqual(program.vm.error.title, 'You must set a program title.')
    program.vm.edited.title = 'Synthetic episode'
    program.vm.edited.showTitle = ''
    program.vm.finished()
    assert.strictEqual(program.vm.error.showTitle, 'You must set a show title when the program type is an episode.')
    program.vm.edited.showTitle = 'Synthetic show'
    program.vm.edited.season = null
    program.vm.finished()
    assert.strictEqual(program.vm.error.season, 'You must set a season number when the program type is an episode.')
    program.vm.edited.season = 0
    program.vm.finished()
    assert.strictEqual(program.vm.error.season, 'Season number must be greater than 0')
    program.vm.edited.season = 1
    program.vm.edited.episode = null
    program.vm.finished()
    assert.strictEqual(program.vm.error.episode, 'You must set an episode number when the program type is an episode.')
    program.vm.edited.episode = 0
    program.vm.finished()
    assert.strictEqual(program.vm.error.episode, 'Episode number must be greater than 0')
    program.vm.edited.episode = 2
    program.vm.edited.title = 'Edited episode'
    program.vm.finished()
    assert.strictEqual(program.results[0].title, 'Edited episode')
    assert.deepStrictEqual(program.results[0].customField, { keep: true })
    assert.strictEqual(inputProgram.title, 'Synthetic episode', 'editing is isolated until save')
    const canceledProgram = await mount(programConfig, { visible: true, program: inputProgram })
    canceledProgram.vm.edited.title = 'Unsaved change'
    canceledProgram.vm.cancel()
    assert.strictEqual(canceledProgram.results[0], null)
    assert.strictEqual(inputProgram.title, 'Synthetic episode')

    const flexInput = { durationSeconds: 30, customField: 'preserve' }
    const flex = await mount(flexConfig, { visible: true, offlineTitle: 'Modify Flex Time', program: flexInput })
    flex.vm.edited.durationSeconds = -1
    flex.vm.finished()
    assert.strictEqual(flex.results.length, 0, 'negative Flex durations do not save')
    assert.strictEqual(flex.vm.error.duration, 'Duration must be a positive integer')
    flex.vm.edited.durationSeconds = Number.NaN
    flex.vm.finished()
    assert.strictEqual(flex.results.length, 0, 'non-numeric Flex durations do not save')
    for (const invalid of ['', 0, 1.5, Infinity]) {
        flex.vm.edited.durationSeconds = invalid
        flex.vm.finished()
        assert.strictEqual(flex.results.length, 0)
    }
    flex.vm.edited.durationSeconds = 45
    flex.vm.finished()
    assert.deepStrictEqual(flex.results[0], { durationSeconds: 45, customField: 'preserve' })
    assert.strictEqual(flexInput.durationSeconds, 30)
    const canceledFlex = await mount(flexConfig, { visible: true, program: flexInput })
    canceledFlex.vm.cancel()
    assert.strictEqual(canceledFlex.results[0], null)

    const redirectInput = { type: 'redirect', channel: 7, duration: 15001, customField: true }
    const channelApi = {
        getChannelNumbers: async () => [9, 7],
        getChannelDescription: async number => ({ name: `Synthetic ${number}` }),
    }
    const redirect = await mount(channelRedirect, { visible: true, formTitle: 'Edit Redirect', program: redirectInput, dizquetv: channelApi })
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepStrictEqual(redirect.vm.options.map(option => option.id), [7, 9])
    assert.strictEqual(redirect.vm.durationSeconds, 16, 'redirect seconds are rounded up from milliseconds')
    redirect.vm.edited.channel = undefined
    redirect.vm.finished()
    assert.strictEqual(redirect.results.length, 0)
    assert.strictEqual(redirect.vm.error, 'Channel must be a number.')
    redirect.vm.edited.channel = 9
    redirect.vm.durationSeconds = 'not a number'
    redirect.vm.finished()
    assert.strictEqual(redirect.results.length, 0)
    assert.strictEqual(redirect.vm.error, 'Duration must be a number.')
    redirect.vm.durationSeconds = -1
    redirect.vm.finished()
    assert.strictEqual(redirect.results.length, 0)
    redirect.vm.durationSeconds = '25'
    redirect.vm.edited.channel = 1234
    redirect.vm.finished()
    assert.strictEqual(redirect.results.length, 0)
    assert.strictEqual(redirect.vm.error, 'Please select an existing channel.')
    redirect.vm.edited.channel = 9
    redirect.vm.finished()
    assert.deepStrictEqual(redirect.results[0], { type: 'redirect', channel: 9, duration: 25000, customField: true })
    assert.deepStrictEqual(redirectInput, { type: 'redirect', channel: 7, duration: 15001, customField: true })
    const canceledRedirect = await mount(channelRedirect, { visible: true, program: redirectInput, dizquetv: channelApi })
    canceledRedirect.vm.cancel()
    assert.strictEqual(canceledRedirect.results[0], null)
    let fail = true
    const retriedRedirect = await mount(channelRedirect, {
        visible: true, program: redirectInput,
        dizquetv: {
            getChannelNumbers: async () => { if (fail) throw new Error('Synthetic error'); return [7] },
            getChannelDescription: async () => { throw new Error('Description unavailable') },
        },
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    assert(retriedRedirect.vm.loadError)
    retriedRedirect.vm.finished()
    assert.strictEqual(retriedRedirect.results.length, 0)
    fail = false
    await retriedRedirect.vm.refreshChannels()
    assert.strictEqual(retriedRedirect.vm.loadError, '')
    assert.strictEqual(retriedRedirect.vm.options[0].description, '7')
    retriedRedirect.vm.finished()
    assert.strictEqual(retriedRedirect.results[0].channel, 7)
    let resolveLoading
    const loadingRedirect = await mount(channelRedirect, {
        visible: true, program: redirectInput,
        dizquetv: {
            getChannelNumbers: () => new Promise(resolve => { resolveLoading = resolve }),
            getChannelDescription: async () => ({ name: 'Synthetic' }),
        },
    })
    loadingRedirect.vm.finished()
    assert.strictEqual(loadingRedirect.results.length, 0)
    resolveLoading([7])
    await new Promise(resolve => setTimeout(resolve, 0))
    loadingRedirect.vm.finished()
    assert.strictEqual(loadingRedirect.results[0].channel, 7)

    const frequencyInput = [
        { name: 'tv.synthetic', displayName: 'Synthetic show', weight: 5, customField: 1 },
        { name: 'tv.fixture', displayName: 'Fixture show', weight: 7 },
    ]
    const frequencies = await mount(frequencyTweak, {
        visible: true, programs: frequencyInput, modified: false, message: 'No changes yet',
    })
    frequencies.vm.edited[0].weight = 8
    frequencies.vm.setModified()
    frequencies.vm.cancel()
    assert.strictEqual(frequencies.results[0], null)
    assert.strictEqual(frequencyInput[0].weight, 5, 'cancel leaves input weights untouched')
    const appliedFrequencies = await mount(frequencyTweak, {
        visible: true, programs: frequencyInput, modified: false, message: '',
    })
    appliedFrequencies.vm.edited[0].weight = 9
    appliedFrequencies.vm.finished()
    assert.strictEqual(appliedFrequencies.results[0][0].weight, 9)
    assert.strictEqual(appliedFrequencies.results[0][0].customField, 1)
    assert.strictEqual(frequencyInput[0].weight, 5)

    const deletedInput = []
    const showInput = [{ id: 'tv.synthetic', displayName: 'Synthetic show' }]
    const shows = await mount(removeShows, {
        visible: true, programInfos: showInput, deleted: deletedInput,
    })
    shows.vm.toggleShowDeletion('tv.synthetic')
    shows.vm.cancel()
    assert.strictEqual(shows.results[0], null)
    assert.deepStrictEqual(deletedInput, [], 'cancel does not mutate the caller selection')
    const appliedShows = await mount(removeShows, {
        visible: true, programInfos: showInput, deleted: deletedInput,
    })
    appliedShows.vm.toggleShowDeletion('tv.synthetic')
    appliedShows.vm.finished()
    assert.deepStrictEqual(appliedShows.results[0], ['tv.synthetic'])
    assert.deepStrictEqual(deletedInput, [])

    renderer.render(null, program.root)
    renderer.render(null, canceledProgram.root)
    renderer.render(null, flex.root)
    renderer.render(null, canceledFlex.root)
    renderer.render(null, redirect.root)
    renderer.render(null, canceledRedirect.root)
    renderer.render(null, retriedRedirect.root)
    renderer.render(null, loadingRedirect.root)
    renderer.render(null, frequencies.root)
    renderer.render(null, appliedFrequencies.root)
    renderer.render(null, shows.root)
    renderer.render(null, appliedShows.root)
}

run().catch(error => {
    console.error(error)
    process.exitCode = 1
})
