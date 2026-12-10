const { h, ref } = require('vue')
const bundledVersion = require('../../../package.json').version

const labels = {
    update: 'Update available', current: 'Up to date', managed: 'Managed by project',
    unsupported: 'Unsupported installed version', unknown: 'Unknown', failed: 'Check failed',
}

module.exports = {
    name: 'VersionRoute',
    props: { dizquetv: { type: Object, required: true } },
    setup(props) {
        const installed = ref(null)
        const installError = ref('')
        const updates = ref(null)
        const checkError = ref('')
        const checking = ref(false)
        const loadingInstalled = ref(false)
        async function loadInstalled() {
            if (loadingInstalled.value) return
            loadingInstalled.value = true
            installError.value = ''
            try { installed.value = await props.dizquetv.getVersion() }
            catch (_) { installError.value = 'Installed versions could not be loaded. Try checking again.' }
            finally { loadingInstalled.value = false }
        }
        async function check(refresh = false) {
            if (checking.value || !props.dizquetv.getVersionUpdates) return
            checking.value = true
            checkError.value = ''
            try {
                const result = await props.dizquetv.getVersionUpdates(refresh)
                if (!result || !Array.isArray(result.rows) || !Number.isFinite(result.checkedAt)) throw new Error('Invalid update response')
                updates.value = result
            }
            catch (_) { checkError.value = 'Update check failed. Any previous results below are stale; try again later.' }
            finally { checking.value = false }
        }
        loadInstalled()
        check()
        const rowFor = name => updates.value && updates.value.rows.find(row => row.name === name)
        function status(row) {
            if (!row) return checking.value ? 'Checking...' : 'Unknown'
            return [
                h('span', { class: row.status === 'update' || row.status === 'unsupported' ? 'version-attention' : '' },
                    `${labels[row.status] || 'Unknown'}${row.latest ? `: ${row.latest}` : ''}${row.stale || checkError.value ? ' - stale' : ''}`),
                row.required ? h('small', `Project range: ${row.required}`) : null,
                row.newest && row.newest !== row.latest ? h('small', `Newest published: ${row.newest}`) : null,
                row.detail ? h('small', row.detail) : null,
                row.stale && row.checkedAt != null ? h('small', `Last successful check: ${new Date(row.checkedAt).toLocaleString()}`) : null,
                row.url ? h('a', { href: row.url, target: '_blank', rel: 'noopener noreferrer' }, `Details for ${row.name}`) : null,
            ]
        }
        function table(caption, rows) {
            return h('div', { class: 'version-table-scroll', tabindex: 0, role: 'region', 'aria-label': caption }, [
                h('table', { class: 'table version-table' }, [
                    h('caption', { class: 'sr-only' }, caption),
                    h('thead', [h('tr', ['Component', 'Installed', 'Update status'].map(text => h('th', { scope: 'col' }, text)))]),
                    h('tbody', rows.map(row => h('tr', { key: row.name }, [
                        h('th', { scope: 'row' }, row.name),
                        h('td', row.ui ? { id: 'bundled-ui-version' } : {},
                            row.version || (installError.value ? 'Unavailable' : installed.value ? 'Unknown' : 'Loading...')),
                        h('td', row.description || status(row.update)),
                    ]))),
                ]),
            ])
        }
        return () => {
            const rows = updates.value ? updates.value.rows : []
            const dependencies = rows.filter(row => !['dizqueTV', 'Node.js', 'FFmpeg'].includes(row.name) && row.status !== 'managed')
            const backend = installed.value && installed.value.dizquetv
            return h('div', { class: 'container version-route' }, [
                h('div', { class: 'page-heading' }, [
                    h('h1', 'Version Info'),
                    h('button', { type: 'button', class: 'btn btn-outline-secondary',
                        'aria-disabled': checking.value || loadingInstalled.value ? 'true' : undefined,
                        onClick: () => {
                            if (checking.value || loadingInstalled.value) return
                            loadInstalled()
                            check(true)
                        } }, checking.value || loadingInstalled.value ? 'Checking...' : 'Check now'),
                ]),
                h('p', { role: 'status' }, updates.value
                    ? `Last checked: ${new Date(updates.value.checkedAt).toLocaleString()}${updates.value.limited ? '. Checks are shared; wait a minute before refreshing again.' : ''}`
                    : checking.value ? 'Checking public release and registry metadata...' : 'No update information yet.'),
                h('p', 'Checks are cached for six hours. Nothing is installed automatically. Fixed project versions are excluded from dependency alerts.'),
                installError.value ? h('p', { role: 'alert', class: 'text-danger' }, installError.value) : null,
                checkError.value ? h('p', { role: 'alert', class: 'text-danger' }, checkError.value) : null,
                table('Installed components and updates', [
                    { name: 'dizqueTV-backend', version: backend, update: rowFor('dizqueTV') },
                    { name: 'dizqueTV-ui', version: bundledVersion, ui: true,
                        description: !backend ? 'Backend comparison unavailable' : bundledVersion === backend
                            ? 'Matches backend' : 'UI differs from backend. Reload this page; update the application if it still differs.' },
                    { name: 'FFMPEG', version: installed.value && installed.value.ffmpeg, update: rowFor('FFmpeg') },
                    { name: 'nodejs', version: installed.value && installed.value.nodejs, update: rowFor('Node.js') },
                ]),
                h('h2', 'Runtime dependencies'),
                h('p', 'Direct runtime dependencies with non-fixed requirements. Development and transitive dependencies are not checked; this is not a vulnerability scan.'),
                dependencies.length ? table('Eligible runtime dependency updates', dependencies.map(row => ({ name: row.name, version: row.installed || 'Unknown', update: row })))
                    : h('p', checking.value ? 'Checking eligible dependencies...' : updates.value
                        ? 'No eligible dependencies were found.' : 'Dependency update information is unavailable.'),
            ])
        }
    },
}
