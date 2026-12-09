const { h } = require('vue')

const TOOL_HELP = Object.freeze({
    'Block Shuffle': 'Alternates TV shows in blocks of episodes. You can pick the number of episodes per show in each block and if the order of shows in each block should be randomized. Movies are moved to the bottom.',
    'Random Shuffle': 'Completely randomizes the order of programs.',
    'Cyclic Shuffle': 'Like Random Shuffle, but tries to preserve the sequence of episodes for each TV show. If a TV show has multiple instances of its episodes, they are also cycled appropriately.',
    'Replicate': "Makes multiple copies of the schedule and plays them in sequence. Normally this isn't necessary, because dizqueTV will always play the schedule back from the beginning when it finishes. But creating replicas is a useful intermediary step sometimes before applying other transformations. Note that because very large channels can be problematic, the number of replicas will be limited to avoid creating really large channels.",
    'Replicate & Shuffle': 'Like "Replicate", it will make multiple copies of the programming. In addition it will shuffle the programs, but it will make sure not to have too small a distance between two identical programs.',
    'Sort TV Shows': 'Sorts the list by TV Show and the episodes in each TV show by their season/episode number. Movies are moved to the bottom of the schedule.',
    'Sort Release Dates': 'Sorts everything by its release date. This will only work correctly if the release dates in Plex are correct. In case any item does not have a release date specified, it will be moved to the bottom.',
    'Balance Shows': "Will replicate some TV shows or delete duplicates of other TV shows in an effort to make it so the total durations of all episodes of each episode are as similar as possible. It's usually impossible to make the shows perfectly balanced without creating a really high number of duplicates, but it will try to get close. Movies are treated as a single show.",
    'Tweak Weights…': 'Similar to Balance TV Shows, but this allows you to pick the weights for each of the shows, so you can decide that some shows should be less frequent than other shows. It has similar caveats as "Balance Shows".',
    'Add Flex…': "Programs a Flex time slot. Normally you'd use pad times, restrict times or add breaks to add a large quantity of Flex times at once, but this exists for more specific cases.",
    'Restrict Hours': "The channel's regular programming between the specified hours. Flex time will fill up the remaining hours.",
    'Pad Times': 'Adds Flex breaks after each TV episode or movie to ensure that the program starts at one of the allowed minute marks. For example, you can use this to ensure that all your programs start at either XX:00 times or XX:30 times. Removes any existing Flex periods before adding the new ones. This button might be disabled if the channel is already too large.',
    'Add Breaks': 'Adds Flex breaks between programs, attempting to avoid groups of consecutive programs that exceed the specified number of minutes. This button might be disabled if the channel is already too large.',
    'Reruns': 'Divides the programming in blocks of 6, 8 or 12 hours then repeats each of the blocks the specified number of times. For example, you can make a channel that plays exactly the same channels in the morning and in the afternoon. This button might be disabled if the channel is already too large.',
    'Save Episode Positions': 'The "Save" button saves the current episodes that are next to be played for each tv show. Then whenever you click the "Recover Episode Positions" button, episodes will be rearranged cyclically and they will start with the saved positions. So you can maintain episode sequences even after modifying the channel. If there are any new TV shows, they will start at their current positions. Movies and specials won\'t change positions.',
    'Add Redirect…': 'Adds a channel redirect. During this period of time, the channel will redirect to another channel.',
    'Channel at Night': 'Will redirect to another channel while between the selected hours.',
    'Rewind': 'Slides the whole schedule. The "Fast-Forward" button will advance the stream by the specified amount of time. The "Rewind" button does the opposite.',
    'Time Slots…': "This allows to schedule specific shows to run at specific time slots of the day or a week. It's recommended you first populate the channel with the episodes from the shows you want to play and/or other content like movies and redirects.",
    'Random Slots…': 'This is similar to Time Slots, but instead of time sections, you pick a probability to play each tv show and the length of the block. Once a channel has been configured with random slots, the reload button can re-evaluate them again, with the saved settings.',
    'Remove Duplicates': 'Removes repeated videos.',
    'Remove Flex': 'Removes any Flex periods from the schedule.',
    'Remove Specials': 'Removes any specials from the schedule. Specials are episodes with season "00".',
    'Remove Shows…': 'Allows you to pick specific shows to remove from the channel.',
    'Remove All': 'Wipes out the schedule so that you can start over.',
    'More Tools': 'Use this button to show or hide a bunch of additional tools that might be useful.',
})

const ToolHelp = {
    name: 'ChannelToolHelp',
    props: { tool: { type: String, required: true }, visible: { type: Boolean, default: false } },
    render() {
        return this.visible && TOOL_HELP[this.tool] ? h('p', TOOL_HELP[this.tool]) : null
    },
}

function resolutionSize(resolution, screen) {
    const match = typeof resolution === 'string' && resolution.match(/^\s*(\d+)\s*[x×]\s*(\d+)\s*$/i)
    if (match && Number(match[1]) > 0 && Number(match[2]) > 0) {
        return { width: Number(match[1]), height: Number(match[2]) }
    }
    if (screen && Number(screen.width) > 0 && Number(screen.height) > 0) {
        return { width: Number(screen.width), height: Number(screen.height) }
    }
    return { width: 1920, height: 1080 }
}

function rectangleStyle(width, height, p, q) {
    if (width * q === height * p) return { position: 'absolute', visibility: 'hidden' }
    const heightPercent = width * q * 100 / (p * height)
    const style = {
        width: '100%', paddingTop: '0', paddingLeft: '0', paddingRight: '0',
        paddingBottom: `${100 * q / p}%`, margin: '0', position: 'absolute',
    }
    if (heightPercent > 100) {
        const widthPercent = height / width * p * 100 / q
        style.width = `${widthPercent}%`
        style.left = `${(100 - widthPercent) / 2}%`
    } else {
        style.top = `${(100 - heightPercent) / 2}%`
    }
    return style
}

function imageStyle(watermark) {
    const style = { margin: '0', position: 'absolute' }
    if (!watermark.fixedSize) style.width = `${Math.max(0, Math.min(100, Number(watermark.width) || 0))}%`
    const vertical = `${watermark.verticalMargin}%`
    const horizontal = `${watermark.horizontalMargin}%`
    if (watermark.position === 'top-left' || watermark.position === 'top-right') style.top = vertical
    if (watermark.position === 'bottom-left' || watermark.position === 'bottom-right') style.bottom = vertical
    if (watermark.position === 'top-left' || watermark.position === 'bottom-left') style.left = horizontal
    if (watermark.position === 'top-right' || watermark.position === 'bottom-right') style.right = horizontal
    return style
}

const WatermarkPreview = {
    name: 'WatermarkPreview',
    props: {
        watermark: { type: Object, required: true },
        icon: { type: String, default: '' },
        resolution: { type: String, default: '' },
        screen: { type: Object, default: null },
    },
    render() {
        if (!this.watermark.enabled) return null
        const { width, height } = resolutionSize(this.resolution, this.screen)
        return h('div', [
            h('div', 'Preview'),
            h('div', { class: 'watermark-preview', style: {
                width: '100%', overflow: 'hidden', paddingTop: 0, paddingLeft: 0, paddingRight: 0,
                paddingBottom: `${100 * height / width}%`, position: 'relative',
            } }, [
                h('div', { class: 'alternate-aspect', style: rectangleStyle(width, height, 4, 3) }),
                h('div', { class: 'alternate-aspect', style: rectangleStyle(width, height, 16, 9) }),
                h('img', { src: this.watermark.url || this.icon, alt: 'Watermark preview', style: imageStyle(this.watermark) }),
            ]),
        ])
    },
}

module.exports = { TOOL_HELP, ToolHelp, WatermarkPreview, imageStyle, rectangleStyle, resolutionSize }
