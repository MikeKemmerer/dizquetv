const assert = require('assert')
const { createRenderer, h, nextTick, reactive } = require('vue')
const { TOOL_HELP, ToolHelp, WatermarkPreview, imageStyle, rectangleStyle, resolutionSize } = require('../web/vue/channel-help')

async function run() {
    const requiredTools = [
        'Block Shuffle', 'Random Shuffle', 'Cyclic Shuffle', 'Replicate', 'Replicate & Shuffle',
        'Sort TV Shows', 'Sort Release Dates', 'Balance Shows', 'Tweak Weights…', 'Add Flex…',
        'Restrict Hours', 'Pad Times', 'Add Breaks', 'Reruns', 'Save Episode Positions',
        'Add Redirect…', 'Channel at Night', 'Rewind', 'Time Slots…', 'Random Slots…',
        'Remove Duplicates', 'Remove Flex', 'Remove Specials', 'Remove Shows…', 'Remove All', 'More Tools',
    ]
    assert.deepStrictEqual(Object.keys(TOOL_HELP).sort(), requiredTools.sort())
    assert(TOOL_HELP['Pad Times'].includes('Removes any existing Flex'))
    assert(TOOL_HELP['Cyclic Shuffle'].includes('sequence of episodes'))
    assert.deepStrictEqual(resolutionSize('720x480', { width: 1920, height: 1080 }), { width: 720, height: 480 })
    assert.deepStrictEqual(resolutionSize('', { width: 1280, height: 720 }), { width: 1280, height: 720 })
    assert.deepStrictEqual(resolutionSize('invalid', null), { width: 1920, height: 1080 })
    assert.deepStrictEqual(rectangleStyle(1920, 1080, 16, 9), { position: 'absolute', visibility: 'hidden' })
    assert.strictEqual(rectangleStyle(1920, 1080, 4, 3).width, '75%')
    assert.strictEqual(rectangleStyle(1920, 1080, 4, 3).left, '12.5%')
    assert.strictEqual(rectangleStyle(800, 600, 16, 9).top, '12.5%')
    for (const [position, vertical, horizontal] of [
        ['top-left', 'top', 'left'], ['top-right', 'top', 'right'],
        ['bottom-left', 'bottom', 'left'], ['bottom-right', 'bottom', 'right'],
    ]) {
        const style = imageStyle({ position, width: 120, horizontalMargin: 7, verticalMargin: 4 })
        assert.strictEqual(style.width, '100%')
        assert.strictEqual(style[vertical], '4%')
        assert.strictEqual(style[horizontal], '7%')
        assert.strictEqual(Object.keys(style).length, 5)
    }
    assert.strictEqual(imageStyle({ fixedSize: true }).width, undefined)
    assert.strictEqual(imageStyle({ width: -1 }).width, '0%')

    const host = {
        createElement: type => ({ type, props: {}, children: [] }),
        createText: text => ({ type: '#text', text }),
        createComment: text => ({ type: '#comment', text }),
        setText: (node, text) => { node.text = text },
        setElementText: (node, text) => { node.text = text; node.children = [] },
        patchProp: (node, key, _old, value) => { node.props[key] = value },
        insert(node, parent, anchor) {
            if (node.parent) this.remove(node)
            node.parent = parent
            const index = anchor ? parent.children.indexOf(anchor) : -1
            if (index < 0) parent.children.push(node)
            else parent.children.splice(index, 0, node)
        },
        remove(node) {
            if (!node.parent) return
            const index = node.parent.children.indexOf(node)
            if (index >= 0) node.parent.children.splice(index, 1)
            node.parent = null
        },
        parentNode: node => node.parent,
        nextSibling: node => {
            if (!node.parent) return null
            const siblings = node.parent.children
            return siblings[siblings.indexOf(node) + 1] || null
        },
    }
    const state = reactive({
        showHelp: false,
        tool: 'Pad Times',
        watermark: { enabled: true, url: '', width: 10, position: 'bottom-right', horizontalMargin: 2, verticalMargin: 3 },
        icon: 'https://fixture.invalid/icon.png',
        resolution: '',
        screen: { width: 1920, height: 1080 },
    })
    const root = { children: [] }
    const app = createRenderer(host).createApp({
        render: () => h('main', [
            h(ToolHelp, { visible: state.showHelp, tool: state.tool }),
            h(WatermarkPreview, {
                watermark: state.watermark, icon: state.icon, resolution: state.resolution, screen: state.screen,
            }),
        ]),
    })
    app.mount(root)
    const main = root.children[0]
    assert.strictEqual(main.children[0].type, '#comment')
    let preview = main.children[1].children[1]
    assert.strictEqual(preview.props.style.paddingBottom, '56.25%')
    assert.strictEqual(preview.children[2].props.src, state.icon)
    assert.strictEqual(preview.children[2].props.style.bottom, '3%')
    state.showHelp = true
    state.watermark.url = 'https://fixture.invalid/watermark.png'
    state.watermark.fixedSize = true
    state.watermark.position = 'top-left'
    state.resolution = '800x600'
    await nextTick()
    assert.strictEqual(main.children[0].text, TOOL_HELP['Pad Times'])
    preview = main.children[1].children[1]
    assert.strictEqual(preview.props.style.paddingBottom, '75%')
    assert.strictEqual(preview.children[0].props.style.visibility, 'hidden')
    assert.strictEqual(preview.children[2].props.src, state.watermark.url)
    assert.strictEqual(preview.children[2].props.style.width, undefined)
    assert.strictEqual(preview.children[2].props.style.top, '3%')
    assert.strictEqual(preview.children[2].props.style.left, '2%')
    state.showHelp = false
    state.watermark.enabled = false
    await nextTick()
    assert(main.children.every(node => node.type === '#comment'))
    app.unmount()
    console.log('Vue channel help tests passed')
}

run().catch(error => { console.error(error); process.exitCode = 1 })
