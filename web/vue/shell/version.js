const { h, ref } = require('vue')

module.exports = {
    name: 'VersionRoute',
    props: { dizquetv: { type: Object, required: true } },
    setup(props) {
        const version = ref('')
        const ffmpeg = ref('')
        const nodejs = ref('')
        props.dizquetv.getVersion().then(result => {
            version.value = result.dizquetv
            ffmpeg.value = result.ffmpeg
            nodejs.value = result.nodejs
        }, () => {})
        function cell(value) {
            return h('td', [!version.value ? h('div', { class: 'loader' }) : null, value])
        }
        return () => h('div', { class: 'container' }, [
            h('h5', 'Version Info'),
            h('table', { class: 'table' }, [
                h('tr', [h('th', { width: '120' }, 'Component'), h('th', { width: '120' }, 'Version')]),
                h('tr', [h('td', 'dizqueTV-backend'), cell(version.value)]),
                h('tr', [h('td', 'dizqueTV-ui'), h('td', { id: 'uiversion' }, [h('div', { class: 'loader' })])]),
                h('tr', [h('td', 'FFMPEG'), cell(ffmpeg.value)]),
                h('tr', [h('td', 'nodejs'), cell(nodejs.value)])
            ])
        ])
    }
}
