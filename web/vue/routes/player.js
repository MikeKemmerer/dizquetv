const { h, onMounted, ref } = require('vue')
const BrowserTv = require('./browser-tv')

const endpointOptions = [
    { id: 'video', description: '/video - Channel mpegts' },
    { id: 'm3u8', description: '/m3u8 - Playlist of individual videos' },
    { id: 'radio', description: '/radio - Audio-only channel mpegts' }
]

const endpointHelp = {
    video: "The /video endpoint is the one used by IPTV player or Plex to play the channel's content. It creates a single mpegts stream for the channel out of all of the videos scheduled for it. For this reason, it needs the videos to be formatted to the same codec and resolution (normalized). Use this endpoint to debug issues with Plex/IPTV players or when the other endpoints don't work correctly in your player.",
    m3u8: 'The /m3u8 endpoint (misnomer) sends the channel as a playlist of videos, which allows some players to play the channel in sequence without the need for a single stream. Since there is no need for a single stream, it requires less normalization work.',
    radio: 'The /radio endpoint plays only the audio of the channel, effectively turning it into a radio station. If you only need the audio, this endpoint is much more efficient as it will not need to extract or transcode video at all.'
}

function playerHref(endpoint, channel) {
    if (typeof channel === 'undefined') return undefined
    if (endpoint === 'video') return `./media-player/${channel}.m3u`
    if (endpoint === 'm3u8') return `./media-player/fast/${channel}.m3u`
    if (endpoint === 'radio') return `./media-player/radio/${channel}.m3u`
}

function endpointUrl(endpoint, channel) {
    if (typeof channel === 'undefined') return '--'
    return new URL(`${endpoint}?channel=${encodeURIComponent(channel)}`, window.location.href).href
}

module.exports = {
    name: 'PlayerRoute',
    props: { dizquetv: { type: Object, required: true }, dedicated: Boolean },
    setup(props) {
        const loading = ref(true)
        const loadError = ref(false)
        const channelOptions = ref([{ id: undefined, description: 'Select a channel' }])
        const channelNumbers = ref([])
        const channel = ref(undefined)
        const selectedEndpoint = ref('video')

        onMounted(async function () {
            let numbers
            try {
                numbers = await props.dizquetv.getChannelNumbers()
            } catch (error) {
                console.error(error)
                loadError.value = true
                loading.value = false
                return
            }

            try {
                await Promise.all(numbers.map(async function (number) {
                    const description = await props.dizquetv.getChannelDescription(number)
                    channelOptions.value.push({ id: number, description: `${number} - ${description.name}` })
                }))
                const placeholder = channelOptions.value[0]
                const channels = channelOptions.value.slice(1).sort((a, b) => a.id - b.id)
                channelOptions.value = [placeholder, ...channels]
                channelNumbers.value = channels.map((option) => option.id)
                if (props.dedicated) channel.value = channelNumbers.value[0]
                loading.value = false
            } catch (error) {
                console.error(error)
                loadError.value = true
                loading.value = false
            }
        })

        function selectChannel(event) {
            const value = event.target.value
            channel.value = value === ''
                ? undefined
                : channelNumbers.value.find((number) => String(number) === value)
        }

        function selectEndpoint(event) {
            selectedEndpoint.value = event.target.value
        }

        return function () {
            const selectedChannel = channel.value
            const endpoint = selectedEndpoint.value
            const channelSelect = loading.value
                ? h('div', { class: 'loader' })
                : channelOptions.value.length === 1
                    ? h('input', {
                        id: 'channel',
                        class: 'form-control-plaintext',
                        readonly: true,
                        value: 'No channels found.'
                    })
                    : h('select', {
                        id: 'channel',
                        class: 'custom-select',
                        value: selectedChannel === undefined ? '' : String(selectedChannel),
                        onChange: selectChannel
                    }, channelOptions.value.map((option) => h('option', {
                        value: option.id === undefined ? '' : String(option.id)
                    }, option.description)))
            if (props.dedicated) return h(BrowserTv, {
                dedicated: true, channels: channelOptions.value, selected: selectedChannel, dizquetv: props.dizquetv,
            }, {
                tuner: () => h('div', { class: 'browser-tv-tuner' }, [
                    h('label', { for: 'channel' }, 'Channel:'),
                    loadError.value ? h('p', { role: 'alert' }, 'Channels could not be loaded. Reload to try again.') : channelSelect,
                    h('a', { href: '#!/player' }, 'Back to Player'),
                ]),
            })

            const endpointSelect = h('select', {
                id: 'endpoint',
                class: 'custom-select',
                value: endpoint,
                'aria-describedby': 'endpointHelp',
                onChange: selectEndpoint
            }, endpointOptions.map((option) => h('option', { value: option.id }, option.description)))

            const playButton = typeof selectedChannel === 'undefined'
                ? null
                : h('div', { class: 'form-group row' }, [
                    h('div', { class: 'col-auto' }, [
                        h('a', {
                            href: playerHref(endpoint, selectedChannel),
                            class: 'btn btn-primary player-button'
                        }, 'Open in external player')
                    ])
                ])

            return h('div', { class: 'container' }, [
                h('h5', 'Player'),
                h('div', { class: 'form-group row' }, [
                    h('label', { for: 'channel', class: 'col-form-label col-sm-2' }, 'Channel:'),
                    h('div', { class: 'col' }, [channelSelect])
                ]),
                h(BrowserTv, { channels: channelOptions.value, selected: selectedChannel, dizquetv: props.dizquetv }),
                h('p', [h('a', { href: '#!/browser-tv' }, 'Open dedicated Browser TV')]),
                h('h6', { class: 'mt-3' }, 'External player'),
                h('div', { class: 'form-group row' }, [
                    h('label', { for: 'endpoint', class: 'col-form-label col-sm-2' }, 'Endpoint:'),
                    h('div', { class: 'col' }, [
                        endpointSelect,
                        h('small', { id: 'endpointHelp', class: 'form-text text-muted' }, endpointHelp[endpoint])
                    ])
                ]),
                h('div', { class: 'form-group row' }, [
                    h('label', { for: 'player-url', class: 'col-form-label col-sm-2' }, 'URL to play:'),
                    h('div', { class: 'col' }, [
                        h('input', {
                            id: 'player-url',
                            readonly: true,
                            class: 'form-control-plaintext',
                            style: { fontFamily: 'monospace' },
                            value: endpointUrl(endpoint, selectedChannel)
                        })
                    ])
                ]),
                playButton,
            ])
        }
    }
}
