const { createApp, h, ref } = require('vue')

module.exports = function (dizquetv) {
    return {
        restrict: 'E',
        link: function (scope, element) {
            const app = createApp({
                setup: function () {
                    const version = ref('')
                    const ffmpegVersion = ref('')
                    const nodejs = ref('')

                    dizquetv.getVersion().then(function (result) {
                        version.value = result.dizquetv
                        ffmpegVersion.value = result.ffmpeg
                        nodejs.value = result.nodejs
                    }, function () {
                        // Keep the loading indicators visible on request failure.
                    })

                    function versionCell(value) {
                        return h('td', [
                            !version.value ? h('div', { class: 'loader' }) : null,
                            value
                        ])
                    }

                    return function () {
                        return h('div', { class: 'container' }, [
                            h('h5', 'Version Info'),
                            h('table', { class: 'table' }, [
                                h('tr', [h('th', { width: '120' }, 'Component'), h('th', { width: '120' }, 'Version')]),
                                h('tr', [h('td', 'dizqueTV-backend'), versionCell(version.value)]),
                                h('tr', [h('td', 'dizqueTV-ui'), h('td', { id: 'uiversion' }, [h('div', { class: 'loader' })])]),
                                h('tr', [h('td', 'FFMPEG'), versionCell(ffmpegVersion.value)]),
                                h('tr', [h('td', 'nodejs'), versionCell(nodejs.value)])
                            ])
                        ])
                    }
                }
            })
            app.mount(element[0])
            scope.$on('$destroy', function () { app.unmount() })
        }
    }
}
