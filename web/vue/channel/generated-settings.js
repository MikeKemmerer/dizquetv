const { h, onBeforeUnmount, onMounted, reactive, ref, useId } = require('vue')

module.exports = {
    props: ['number', 'identity', 'dizquetv', 'create'],
    emits: ['saved'],
    setup(props, { emit }) {
        const draft = reactive({ ready: Boolean(props.create), saving: false, type: props.create ? 'guide' : '', visual: 'waveform', server: '', profile: '', playlist: '',
            servers: [], profiles: [], playlists: [], loadingProfiles: false, loadingPlaylists: false, locations: [], weatherstarZip: '',
            playbackOrder: 'linear', provider: '', error: '', status: '' })
        let next = 0, request = 0
        const prefix = `generated-channel-${useId()}`
        const locationRow = fields => ({ id: next++, name: '', latitude: '', longitude: '', ...fields })
        const searchId = `${prefix}-location-search`
        const weatherstarHelp = `${prefix}-weatherstar-help`
        const searchInput = ref(null)
        const lookup = reactive({ query: '', pending: false, results: [], status: '' })
        let lookupAttempt = 0
        function resetLookup() {
            lookupAttempt++
            lookup.pending = false
            lookup.results = []
            lookup.status = ''
        }
        onBeforeUnmount(() => { resetLookup(); request++ })
        async function searchLocations(event) {
            event.preventDefault()
            if (lookup.pending || draft.saving || draft.locations.length >= 8) return
            const attempt = ++lookupAttempt
            lookup.pending = true
            lookup.results = []
            lookup.status = 'Searching for forecast locations.'
            try {
                const results = await props.dizquetv.searchWeatherLocations(lookup.query.trim())
                if (attempt !== lookupAttempt) return
                lookup.results = results
                lookup.status = results.length ? `Choose from ${results.length} ${results.length === 1 ? 'match' : 'matches'}.`
                    : 'No matches. Try another city or ZIP code, or enter coordinates manually.'
            } catch (error) {
                if (attempt === lookupAttempt) lookup.status = error.data?.error ||
                    'Location lookup is unavailable. Try again or enter coordinates manually.'
            } finally {
                if (attempt === lookupAttempt) lookup.pending = false
            }
        }
        function addFoundLocation(result) {
            if (draft.locations.length >= 8) return
            draft.locations.push(locationRow(result))
            draft.error = ''
            lookup.query = ''
            resetLookup()
            lookup.status = `Added ${result.name}.`
            searchInput.value?.focus()
        }
        function resetPlaylist() {
            draft.playlist = ''
            draft.playlists = []
            draft.loadingPlaylists = false
            draft.provider = ''
        }
        const homeSelected = () => draft.servers.some(item => item.id === draft.server && item.homeProfiles)
        async function selectServer(server, savedProfile = '', savedPlaylist = '') {
            const attempt = ++request
            draft.server = server
            draft.profile = ''
            draft.profiles = []
            draft.loadingProfiles = false
            resetPlaylist()
            if (!server) return
            if (!homeSelected()) {
                if (savedProfile && savedProfile !== 'connected') {
                    draft.profile = savedProfile
                    draft.provider = 'Enable Plex Home on this server to use the saved profile.'
                    return
                }
                return playlists('connected', savedPlaylist)
            }
            draft.loadingProfiles = true
            try {
                const profiles = await props.dizquetv.generatedMusicProfiles(server)
                if (attempt !== request) return
                draft.profiles = profiles
                if (savedProfile && draft.profiles.some(item => item.id === savedProfile && !item.unavailable)) {
                    return playlists(savedProfile, savedPlaylist)
                }
                if (savedProfile) draft.provider = 'The saved profile is unavailable. Choose a different profile or leave the channel unchanged.'
            } catch {
                if (attempt !== request) return
                draft.profiles = [{ id: 'connected', name: 'Connected Plex account' }]
                draft.provider = 'Plex Home profiles could not be loaded.'
                if (savedProfile === 'connected') return playlists(savedProfile, savedPlaylist)
            } finally {
                if (attempt === request) draft.loadingProfiles = false
            }
        }
        async function playlists(profile, selected = '') {
            const attempt = ++request
            draft.profile = profile
            draft.loadingProfiles = false
            resetPlaylist()
            draft.loadingPlaylists = Boolean(profile)
            if (!profile) return
            try {
                const items = profile === 'connected' ? await props.dizquetv.generatedMusic(draft.server) :
                    await props.dizquetv.generatedProfilePlaylists(draft.server, profile)
                if (attempt !== request) return
                draft.playlists = items
                if (items.some(item => item.id === selected)) draft.playlist = selected
                if (!items.length) draft.provider = 'This Plex server connection has no accessible audio playlists.'
                else if (selected && !draft.playlist) draft.provider = 'The saved playlist is no longer available. Choose a replacement.'
            } catch {
                if (attempt === request) draft.provider = 'Audio playlists are unavailable for this Plex server connection.'
            } finally {
                if (attempt === request) draft.loadingPlaylists = false
            }
        }
        onMounted(async () => {
            try {
                let saved
                if (!props.create) {
                    const snapshot = await props.dizquetv.getChannelEditor(props.number)
                    if (!snapshot.channel || snapshot.revision !== props.identity.revision || snapshot.id !== props.identity.id ||
                        snapshot.instance !== props.identity.instance) throw new Error('Reopen the channel to load the latest settings.')
                    saved = snapshot.channel._generatedChannel
                }
                if (saved) {
                    draft.type = saved.type
                    draft.visual = saved.visual || 'waveform'
                    draft.playbackOrder = saved.playbackOrder || 'linear'
                    draft.locations = (saved.locations || []).map(locationRow)
                    draft.weatherstarZip = saved.zip || ''
                }
                draft.ready = true
                try {
                    draft.servers = await props.dizquetv.generatedMusic()
                    if (saved?.music) await selectServer(saved.music.id, saved.music.profile || 'connected', saved.music.playlist)
                    else if (!draft.servers.length) draft.provider = 'Connect a Plex server in Settings > Plex to use a music playlist.'
                } catch { draft.provider = 'Plex server connections are unavailable.' }
            } catch (error) {
                draft.error = error.message || 'Could not load generated channel settings.'
            }
        })
        async function save(event) {
            event.preventDefault()
            if (!draft.ready || draft.saving) return
            draft.error = draft.status = ''
            if (draft.type && (draft.type === 'music' || draft.server) &&
                (!draft.profile || !draft.playlist || draft.loadingProfiles || draft.loadingPlaylists)) {
                draft.error = 'Choose an available Plex profile and audio playlist.'
                return
            }
            if (draft.type === 'weather' && !draft.locations.length) {
                draft.error = 'Add a US forecast location.'
                return
            }
            const definition = draft.type ? { type: draft.type,
                ...(draft.type === 'music' ? { visual: draft.visual } : {}),
                ...(draft.type === 'music' || (draft.playlist && draft.playbackOrder === 'shuffle')
                    ? { playbackOrder: draft.playbackOrder } : {}),
                ...(draft.type === 'weather' ? { locations: draft.locations.map(({ name, latitude, longitude }) =>
                    ({ name, latitude: Number(latitude), longitude: Number(longitude) })) } : {}),
                ...(draft.type === 'weatherstar' ? { zip: draft.weatherstarZip } : {}),
                ...(draft.server ? { music: { id: draft.server, playlist: draft.playlist,
                    ...(draft.profile !== 'connected' ? { profile: draft.profile } : {}) } } : {}),
            } : null
            const expected = { ...props.identity }
            draft.saving = true
            try {
                if (props.create) {
                    await props.create(definition)
                    return
                }
                const saved = await props.dizquetv.saveGeneratedChannel(props.number, expected, definition)
                emit('saved', saved.revision, expected.revision)
                draft.status = definition ? 'Generated channel saved.' : 'Saved programming restored.'
            } catch (error) { draft.error = error.data?.error || error.message || 'Could not save. Your edits are unchanged.' }
            finally { draft.saving = false }
        }
        const field = (tag, name, label, value, set, attrs = {}, children) => {
            const id = `${prefix}-${name}`
            return h('div', { class: 'form-group' }, [
                h('label', { for: id }, label),
                h(tag, { id, name, value, class: 'form-control', ...attrs,
                    [tag === 'select' ? 'onChange' : 'onInput']: event => { draft.error = ''; set(event.target.value) } }, children),
            ])
        }
        const option = (value, label, attrs) => h('option', { value, ...attrs }, label)
        const coordinates = max => ({ type: 'number', min: -max, max, step: 'any', required: true })
        return () => h('div', { onInput: event => event.stopPropagation(), onChange: event => event.stopPropagation() }, [
            draft.type === 'weather' ? h('form', { id: searchId, onSubmit: searchLocations }) : null,
            h('form', { 'aria-label': 'Generated channel', onSubmit: save }, [
                h('p', props.create ? 'Set the name and number in Properties, then choose a source. No programs are required.'
                    : 'Choose what airs on this channel. Switching back to saved programming restores the existing lineup.'),
                h('fieldset', { disabled: !draft.ready || draft.saving }, [
                    h('legend', { class: 'h6' }, 'Channel source'),
                    field('select', 'type', 'Source', draft.type, value => {
                        draft.type = value
                        lookup.query = ''
                        resetLookup()
                    }, {}, [
                        props.create ? null : option('', 'Saved programming'), option('guide', 'Scrolling guide'),
                        option('weather', 'US weather'), option('weatherstar', 'WeatherStar (WS4KP)'), option('music', 'Plex music'),
                        option('sports', 'Sports (unavailable)', { disabled: true }),
                    ]),
                    h('p', 'Sports is unavailable because no supported, authorized sports feed is configured.'),
                    draft.type === 'weatherstar' ? [
                        field('input', 'weatherstar-zip', 'WeatherStar US ZIP code', draft.weatherstarZip,
                            value => { draft.weatherstarZip = value }, { type: 'text', inputmode: 'numeric',
                                autocomplete: 'postal-code', pattern: '[0-9]{5}', maxlength: 5, required: true,
                                'aria-describedby': weatherstarHelp }),
                        h('p', { id: weatherstarHelp }, 'Enter five digits. The first tune may take up to about a minute while WS4KP loads the local forecast.'),
                    ] : null,
                    draft.type === 'weather' ? [
                        h('search', { 'aria-label': 'Forecast location lookup', class: 'mb-3' }, [
                            field('input', 'city-or-zip', 'US city or ZIP code', lookup.query, value => {
                                lookup.query = value
                                resetLookup()
                            }, { form: searchId, ref: searchInput, type: 'search', required: true, minlength: 2,
                                maxlength: 80, enterkeyhint: 'search', 'aria-describedby': `${searchId}-help` }),
                            h('button', { type: 'submit', form: searchId, class: 'btn btn-outline-secondary',
                                'aria-disabled': lookup.pending || draft.locations.length >= 8 ? 'true' : undefined },
                            lookup.pending ? 'Searching locations' : 'Find locations'),
                            h('p', { id: `${searchId}-help`, class: 'mt-2 mb-2' }, [
                                'Search sends the city or ZIP code to ',
                                h('a', { href: 'https://open-meteo.com/en/docs/geocoding-api', target: '_blank', rel: 'noreferrer' }, 'Open-Meteo'),
                                ' (',
                                h('a', { href: 'https://www.geonames.org/', target: '_blank', rel: 'noreferrer' }, 'GeoNames'),
                                ' data).',
                            ]),
                            h('p', { role: 'status', class: 'mb-2' }, draft.locations.length === 8
                                ? 'All 8 locations are filled. Remove one to add another.' : lookup.status),
                            lookup.results.length ? h('ul', { class: 'list-unstyled' }, lookup.results.map(result =>
                                h('li', { key: `${result.name}:${result.latitude}:${result.longitude}`, class: 'mb-2' }, [
                                    h('button', { type: 'button', class: 'btn btn-outline-secondary',
                                        disabled: draft.locations.length >= 8, onClick: () => addFoundLocation(result) },
                                    `Add ${result.name}`),
                                ]))) : null,
                        ]),
                        ...draft.locations.map((location, index) => h('fieldset', { key: location.id, class: 'mb-3' }, [
                            h('legend', { class: 'h6' }, `Location ${index + 1}`),
                            field('input', `name-${location.id}`, 'Location name', location.name,
                                value => { location.name = value }, { required: true, maxlength: 64 }),
                            field('input', `lat-${location.id}`, 'Latitude', location.latitude,
                                value => { location.latitude = value }, coordinates(90)),
                            field('input', `lon-${location.id}`, 'Longitude', location.longitude,
                                value => { location.longitude = value }, coordinates(180)),
                            h('button', { type: 'button', class: 'btn btn-outline-secondary',
                                onClick: () => draft.locations.splice(index, 1) }, `Remove location ${index + 1}`),
                        ])),
                        h('button', { type: 'button', class: 'btn btn-outline-secondary mb-3', disabled: draft.locations.length >= 8,
                            onClick: () => draft.locations.push(locationRow()) }, 'Enter coordinates manually'),
                    ] : null,
                    draft.type ? h('fieldset', { class: 'mb-3' }, [
                        h('legend', { class: 'h6' }, draft.type === 'music' ? 'Playlist source' : 'Background music (optional)'),
                        field('select', 'server', 'Plex server connection',
                            draft.server, selectServer, { required: draft.type === 'music' }, [
                                option('', draft.type === 'music' ? 'Choose a server' : 'No background music'),
                                ...draft.servers.map(item => option(item.id, item.name)),
                            ]),
                        homeSelected() ? field('select', 'profile', 'Plex Home profile', draft.profile, playlists,
                            { required: true, disabled: draft.loadingProfiles }, [
                                option('', draft.loadingProfiles ? 'Loading profiles' : 'Choose a profile', { disabled: true }),
                                ...draft.profiles.map(item => option(item.id, item.unavailable
                                    ? `${item.name} (${item.reason || 'No server access'})` : item.name, { disabled: item.unavailable })),
                            ]) : null,
                        draft.type === 'music' || draft.server ? field('select', 'playlist', 'Audio playlist', draft.playlist,
                            value => { draft.playlist = value }, { required: true, disabled: !draft.profile || draft.loadingPlaylists }, [
                                option('', !draft.server ? 'Choose a Plex server first' : !draft.profile ? 'Choose a Plex Home profile first' : draft.loadingPlaylists
                                    ? 'Loading playlists' : 'Choose a playlist'),
                                ...draft.playlists.map(item => option(item.id, item.name)),
                            ]) : null,
                        h('p', { 'aria-live': 'polite' }, draft.provider),
                    ]) : null,
                    draft.type && (draft.type === 'music' || draft.playlist) ?
                        h('fieldset', { class: 'mb-3' }, [
                            h('legend', { class: 'h6' }, 'Playback order'),
                            ...[['linear', 'Playlist order'], ['shuffle', 'Shuffle each loop']].map(([value, label]) => {
                                const id = `${prefix}-order-${value}`
                                return h('div', { class: 'd-flex align-items-center mb-1', key: value }, [
                                    h('input', { id, name: `${prefix}-playback-order`, type: 'radio', value,
                                        class: 'mr-2', checked: draft.playbackOrder === value,
                                        onChange: () => { draft.playbackOrder = value; draft.error = '' } }),
                                    h('label', { for: id, class: 'mb-0 py-2' }, label),
                                ])
                            }),
                        ]) : null,
                    draft.type === 'music' ?
                        field('select', 'display', 'Music display', draft.visual, value => { draft.visual = value },
                            {}, [option('artwork', 'Album artwork'), option('waveform', 'Waveform'), option('black', 'Black screen')]) : null,
                    h('button', { type: 'submit', class: 'btn btn-primary' }, draft.saving ? 'Saving channel source'
                        : props.create ? 'Add generated channel' : 'Save channel source'),
                ]),
                h('p', { class: 'text-danger', 'aria-live': 'polite' }, draft.error),
                h('p', { role: 'status' }, draft.status),
            ]),
        ])
    },
}
