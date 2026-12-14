function toJson(value) {
    if (typeof value === 'undefined') return undefined;
    return JSON.stringify(value, (key, item) => {
        if (key.startsWith('$$')) return undefined;
        if (item && item.window === item) return '$WINDOW';
        if (item && typeof window !== 'undefined' && window.document === item) return '$DOCUMENT';
        if (item && item.$evalAsync && item.$watch) return '$SCOPE';
        return item;
    });
}

// request accepts an HTTP config and returns a promise for {data, status}.
function createClient(request, defer) {
    const $http = (config) => request(config);
    $http.get = (url) => request.get ? request.get(url) : request({ method: 'GET', url });
    const $q = {
        defer: defer || (() => {
            let resolve, reject;
            const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
            return { promise, resolve, reject };
        })
    };
    return {
        getVersion: () => {
            return $http.get('/api/version').then((d) => { return d.data })
        },
        getNowNext: (channel, signal) => (channel === undefined ? $http.get('/api/guide/now-next') :
            $http.get(`/api/guide/now-next?channel=${encodeURIComponent(channel)}`, { signal }))
            .then(response => response.data),
        checkChannelMedia: (number, offset = 0) => $http({
            method: 'POST', url: `/api/channel-editor/${encodeURIComponent(number)}/media-check`,
            data: toJson({ offset }), headers: { 'Content-Type': 'application/json' },
        }).then(response => response.data),
        getInstanceInfo: () => $http.get('/api/instance').then(d => d.data),
        removeDeletedChannelRecovery: id => $http.delete(`/api/channel-recovery/${encodeURIComponent(id)}`).then(d => d.data),
        getVersionUpdates: refresh => $http.get(`/api/version/updates${refresh ? '?refresh=1' : ''}`).then(d => d.data),
        getChannelEditor: number => $http.get(`/api/channel-editor/${number}`).then(d => d.data),
        generatedMusic: profile => $http.get(`/api/generated-channels/music${profile ? `?profile=${encodeURIComponent(profile)}` : ''}`).then(d => d.data),
        generatedMusicProfiles: server => $http.get(`/api/generated-channels/music?server=${encodeURIComponent(server)}`).then(d => d.data),
        generatedProfilePlaylists: (server, profile) => $http.get(`/api/generated-channels/music?server=${encodeURIComponent(server)}&homeProfile=${encodeURIComponent(profile)}`).then(d => d.data),
        searchWeatherLocations: query => $http({
            method: 'POST', url: '/api/generated-channels/weather/locations',
            data: toJson({ query }), headers: { 'Content-Type': 'application/json; charset=utf-8' },
        }).then(d => d.data),
        saveGeneratedChannel: (number, expected, definition) => $http({
            method: 'PUT', url: `/api/channel-editor/${encodeURIComponent(number)}/generated`,
            data: toJson({ expected, definition }), headers: { 'Content-Type': 'application/json; charset=utf-8' },
        }).then(d => d.data),
        saveHardBreaks: (number, expected, rules) => $http({
            method: 'PUT', url: `/api/channel-editor/${encodeURIComponent(number)}/hard-breaks`,
            data: toJson({ expected, rules }), headers: { 'Content-Type': 'application/json; charset=utf-8' },
        }).then(d => d.data),
        getFillerDecision: number => $http.get(`/api/channel-editor/${encodeURIComponent(number)}/filler-decision`).then(d => d.data),
        saveChannelEditor: (channel, expected, sourceEdits, generatedDefinition) => $http({
            method: 'PUT', url: '/api/channel-editor', data: toJson({ channel, expected, sourceEdits, generatedDefinition }),
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
        }).then(d => d.data),
        getChannelSources: number => $http.get(`/api/channel-sources/${encodeURIComponent(number)}`).then(d => d.data),
        checkChannelSource: (number, sourceId, expected) => $http({
            method: 'POST', url: `/api/channel-sources/${encodeURIComponent(number)}/${encodeURIComponent(sourceId)}/check`,
            data: toJson({ expected }), headers: { 'Content-Type': 'application/json; charset=utf-8' },
        }).then(d => d.data),
        deleteChannelEditor: (number, expected) => $http({
            method: 'DELETE', url: '/api/channel-editor', data: toJson({ number, expected }),
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
        }).then(d => d.data),
        getDeletedChannels: () => $http.get('/api/channel-recovery').then(d => d.data),
        getChannelVersions: id => $http.get(`/api/channel-recovery/${encodeURIComponent(id)}`).then(d => d.data),
        getChannelVersion: (id, revision) => $http.get(`/api/channel-recovery/${encodeURIComponent(id)}/${encodeURIComponent(revision)}`).then(d => d.data),
        removeChannelVersion: (id, revision) => $http({
            method: 'DELETE', url: `/api/channel-recovery/${encodeURIComponent(id)}/${encodeURIComponent(revision)}`,
        }).then(d => d.data),
        getPlexServers: () => {
            return $http.get('/api/plex-servers').then((d) => { return d.data })
        },
        addPlexServer: (plexServer) => {
            return $http({
                method: 'PUT',
                url: '/api/plex-servers',
                data: plexServer,
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
            }).then((d) => { return d.data })
        },
        updatePlexServer: (plexServer) => {
            return $http({
                method: 'POST',
                url: '/api/plex-servers',
                data: plexServer,
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
            }).then((d) => { return d.data })
        },
        checkExistingPlexServer: async (serverName) => {
            let d = await $http({
                method: 'POST',
                url: '/api/plex-servers/status',
                data: { name: serverName },
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
            })
            return d.data;
        },
        checkNewPlexServer: async (server) => {
            let d = await $http({
                method: 'POST',
                url: '/api/plex-servers/foreignstatus',
                data: server,
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
            })
            return d.data;
        },
        removePlexServer: async (serverName) => {
            let d = await $http({
                method: 'DELETE',
                url: '/api/plex-servers',
                data: { name: serverName },
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
            });
            return d.data;
        },
        getPlexSettings: () => {
            return $http.get('/api/plex-settings').then((d) => { return d.data })
        },
        updatePlexSettings: (config) => {
            return $http({
                method: 'PUT',
                url: '/api/plex-settings',
                data: toJson(config),
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
            }).then((d) => { return d.data })
        },
        resetPlexSettings: (config) => {
            return $http({
                method: 'POST',
                url: '/api/plex-settings',
                data: toJson(config),
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
            }).then((d) => { return d.data })
        },
        getFfmpegSettings: () => {
            return $http.get('/api/ffmpeg-settings').then((d) => { return d.data })
        },
        updateFfmpegSettings: (config) => {
            return $http({
                method: 'PUT',
                url: '/api/ffmpeg-settings',
                data: toJson(config),
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
            }).then((d) => { return d.data })
        },
        resetFfmpegSettings: (config) => {
            return $http({
                method: 'POST',
                url: '/api/ffmpeg-settings',
                data: toJson(config),
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
            }).then((d) => { return d.data })
        },
        getXmltvSettings: () => {
            return $http.get('/api/xmltv-settings').then((d) => { return d.data })
        },
        updateXmltvSettings: (config) => {
            return $http({
                method: 'PUT',
                url: '/api/xmltv-settings',
                data: toJson(config),
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
            }).then((d) => { return d.data })
        },
        resetXmltvSettings: (config) => {
            return $http({
                method: 'POST',
                url: '/api/xmltv-settings',
                data: toJson(config),
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
            }).then((d) => { return d.data })
        },
        getHdhrSettings: () => {
            return $http.get('/api/hdhr-settings').then((d) => { return d.data })
        },
        updateHdhrSettings: (config) => {
            return $http({
                method: 'PUT',
                url: '/api/hdhr-settings',
                data: toJson(config),
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
            }).then((d) => { return d.data })
        },
        resetHdhrSettings: (config) => {
            return $http({
                method: 'POST',
                url: '/api/hdhr-settings',
                data: toJson(config),
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
            }).then((d) => { return d.data })
        },
        getChannels: () => {
            return $http.get('/api/channels').then((d) => { return d.data })
        },

        getChannel: (number) => {
            return $http.get(`/api/channel/${number}`).then( (d) => { return d.data })
        },

        getChannelDescription: (number) => {
            return $http.get(`/api/channel/description/${number}`).then( (d) => { return d.data } )
        },

        getChannelProgramless: (number) => {
            return $http.get(`/api/channel/programless/${number}`).then( (d) => { return d.data })
        },
        getChannelPrograms: (number) => {
            return $http.get(`/api/channel/programs/${number}`).then( (d) => { return d.data } )
        },


        getChannelNumbers: () => {
            return $http.get('/api/channelNumbers').then( (d) => { return d.data } )
        },

        addChannel: (channel) => {
            return $http({
                method: 'POST',
                url: '/api/channel',
                data: toJson(channel),
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
            }).then((d) => { return d.data })
        },
        uploadImage: (file) => {
            return $http({
                method: 'POST',
                url: '/api/upload/image',
                data: file,
                headers: { 'Content-Type': undefined }
            }).then((d) => { return d.data })
        },
        addChannelWatermark: (file) => {
            return $http({
                method: 'POST',
                url: '/api/channel/watermark',
                data: file,
                headers: { 'Content-Type': undefined }
            }).then((d) => { return d.data })
        },
        updateChannel: (channel) => {
            return $http({
                method: 'PUT',
                url: '/api/channel',
                data: toJson(channel),
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
            }).then((d) => { return d.data })
        },
        removeChannel: (channel) => {
            return $http({
                method: 'DELETE',
                url: '/api/channel',
                data: toJson(channel),
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
            }).then((d) => { return d.data })
        },

        /*======================================================================
        * Filler stuff
        */
        getAllFillersInfo: async () => {
            let f = await $http.get('/api/fillers');
            return f.data;
        },

        getFiller: async (id) => {
            let f = await $http.get(`/api/filler/${id}`);
            const revision = f.headers?.['x-filler-revision'];
            return revision ? { ...f.data, revision } : f.data;
        },

        updateFiller: async(id, filler, revision) => {
            return (await $http({
                method: "POST",
                url : `/api/filler/${id}`,
                data: toJson(filler),
                headers: { 'Content-Type': 'application/json; charset=utf-8', ...(revision ? { 'X-Filler-Revision': revision } : {}) }
            }) ).data;
        },

        createFiller: async(filler) => {
            return (await $http({
                method: "PUT",
                url : `/api/filler`,
                data: toJson(filler),
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
            }) ).data;
        },

        deleteFiller: async(id) => {
            return ( await $http({
                method: "DELETE",
                url : `/api/filler/${id}`,
                data: {},
                headers: { 'Content-Type': 'application/json; charset=utf-8' }
            }) ).data;
        },

        getChannelsUsingFiller: async(fillerId)  => {
            return (await $http.get( `/api/filler/${fillerId}/channels` )).data;
        },

        /*======================================================================
        * Custom Show stuff
        */
        getAllShowsInfo: async () => {
        let f = await $http.get('/api/shows');
            return f.data;
        },

        getShow: async (id) => {
            let f = await $http.get(`/api/show/${id}`);
            return f.data;
        },

        updateShow: async(id, show) => {
        return (await $http({
            method: "POST",
            url : `/api/show/${id}`,
            data: toJson(show),
            headers: { 'Content-Type': 'application/json; charset=utf-8' }
        }) ).data;
        },

        createShow: async(show) => {
        return (await $http({
            method: "PUT",
            url : `/api/show`,
            data: toJson(show),
            headers: { 'Content-Type': 'application/json; charset=utf-8' }
        }) ).data;
        },

        deleteShow: async(id) => {
        return ( await $http({
            method: "DELETE",
            url : `/api/show/${id}`,
            data: {},
            headers: { 'Content-Type': 'application/json; charset=utf-8' }
        }) ).data;
        },


        /*======================================================================
        * TV Guide endpoints
        */
        getGuideStatus: async () => {
            let d = await $http( {
                method: 'GET',
                url : '/api/guide/status',
                headers: { 'Content-Type': 'application/json; charset=utf-8' },
            } );
            return d.data;
        },

        getChannelLineup: async (channelNumber, dateFrom, dateTo) => {
            let a = dateFrom.toISOString();
            let b = dateTo.toISOString();
            let d = await $http( {
                method: 'GET',
                url : `/api/guide/channels/${channelNumber}?dateFrom=${a}&dateTo=${b}`,
                headers: { 'Content-Type': 'application/json; charset=utf-8' },
            } );
            return d.data;
        },

        /*======================================================================
        * Channel Tool Services
        */
        calculateTimeSlots: async( programs, schedule) => {
            let d = await $http( {
                method: "POST",
                url : "/api/channel-tools/time-slots",
                data: {
                    programs: programs,
                    schedule: schedule,
                },
                headers: { 'Content-Type': 'application/json; charset=utf-8' },
            } );
            return d.data;
        },

        calculateRandomSlots: async( programs, schedule) => {
            let d = await $http( {
                method: "POST",
                url : "/api/channel-tools/random-slots",
                data: {
                    programs: programs,
                    schedule: schedule,
                },
                headers: { 'Content-Type': 'application/json; charset=utf-8' },
            } );
            return d.data;
        },

        /*======================================================================
        * Settings
        */
        getAllSettings: async () => {
            var deferred = $q.defer();
            $http({
                method: "GET",
                url : "/api/settings/cache",
                headers: { 'Content-Type': 'application/json; charset=utf-8' },
            }).then((response) => {
                if(response.status === 200) {
                    deferred.resolve(response.data);
                } else {
                    deferred.reject();
                }
            });

            return deferred.promise;
        },
        putSetting: async (key, value) => {
            console.warn(key, value);
            var deferred = $q.defer();
            $http({
                method: "PUT",
                url : `/api/settings/cache/${key}`,
                data: {
                    value
                },
                headers: { 'Content-Type': 'application/json; charset=utf-8' },
            }).then((response) => {
                if(response.status === 200) {
                    deferred.resolve(response.data);
                } else {
                    deferred.reject();
                }
            });

            return deferred.promise;
        }

    }
}

module.exports = { createClient };