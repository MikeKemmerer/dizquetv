const assert = require('node:assert/strict')
const { UpdateChecker } = require('../src/services/update-checker')

async function run() {
    let time = 0, calls = [], failing = false, active = 0, maximum = 0
    const request = async url => {
        calls.push(url); active++; maximum = Math.max(maximum, active)
        try {
            await new Promise(resolve => setImmediate(resolve))
            if (failing) throw new Error('Offline fixture')
            if (url.includes('github.com')) {
                assert(url.includes('/MikeKemmerer/dizquetv/'))
                const stable = { tag_name: 'v1.5.6', prerelease: false }
                return url.includes('/latest') ? stable : [
                    stable, { tag_name: '2.0.0-beta.9', prerelease: true },
                    { tag_name: '2.0.0-rc.8', prerelease: true },
                    { tag_name: '9.0.0', draft: true }, { tag_name: 'invalid' },
                ]
            }
            if (url.includes('nodejs.org')) return [{ version: 'v24.12.0', lts: 'Test' }, { version: 'v99.0.0', lts: false }]
            return { versions: { '1.2.0': {}, '1.3.0': {}, '2.0.0': {}, '3.0.0-beta.1': {} }, 'dist-tags': { latest: '2.0.0' } }
        } finally { active-- }
    }
    const pkg = { dependencies: { ranged: '^1.2.0', pinned: '1.2.0', overridden: '^1.0.0', unknown: '^1.0.0' },
        overrides: { overridden: '1.2.0' }, engines: { node: '>=22' } }
    const checker = new UpdateChecker({ request, pkg, now: () => time, current: '2.0.0-beta.8',
        installed: name => name === 'unknown' ? null : '1.2.0', managedNode: false, managedFfmpeg: true, nodeVersion: '22.18.0' })
    const [first, concurrent] = await Promise.all([checker.check(), checker.check(true)])
    assert.deepEqual(first, concurrent)
    const row = name => first.rows.find(item => item.name === name)
    assert.equal(row('dizqueTV').latest, '2.0.0-beta.9')
    assert.equal(row('ranged').latest, '1.3.0')
    assert.equal(row('ranged').newest, '2.0.0')
    assert.equal(row('pinned').status, 'managed')
    assert.equal(row('overridden').status, 'managed')
    assert.equal(row('unknown').status, 'unknown')
    assert.equal(row('Node.js').status, 'update')
    assert.equal(row('FFmpeg').status, 'managed')
    assert.equal(calls.filter(url => url.includes('registry.npmjs.org')).length, 1)
    assert(maximum <= 4)
    const count = calls.length
    assert.equal((await checker.check(true)).limited, true)
    time += 120000
    await checker.check()
    assert.equal(calls.length, count)
    failing = true
    const stale = await checker.check(true)
    assert(stale.failed)
    assert.equal(stale.rows[0].stale, true)
    assert.equal(stale.rows[0].latest, '2.0.0-beta.9')
    assert.equal(stale.rows[0].checkedAt, 0)
    time += 120000
    const stillStale = await checker.check(true)
    assert.equal(stillStale.rows[0].latest, '2.0.0-beta.9')
    assert.equal(stillStale.rows[0].checkedAt, 0)
    failing = false
    const stable = new UpdateChecker({ request, pkg: { dependencies: {} }, current: '1.5.5', managedNode: true, managedFfmpeg: true })
    assert.equal((await stable.check()).rows[0].latest, '1.5.6')
    const custom = new UpdateChecker({ request: () => { throw Error('Must not fetch custom release metadata') },
        current: 'development', pkg: { dependencies: {} }, managedNode: true, managedFfmpeg: true })
    assert.equal((await custom.check()).rows[0].status, 'unknown')
    const incompatible = new UpdateChecker({ request, pkg, installed: () => '2.0.0', managedNode: true, managedFfmpeg: true })
    assert.equal((await incompatible.dependency('ranged', '^1.2.0')).status, 'unsupported')
    const overrides = new UpdateChecker({ request, pkg: {
        dependencies: { qualified: '^1.0.0', narrowed: '>=1.0.0', reference: '^1.0.0', fixed: '1.2.0' },
        overrides: { 'qualified@^1.0.0': { '.': '1.2.0' }, narrowed: '^1.0.0', reference: '$fixed' },
    }, installed: () => '1.2.0', managedNode: true, managedFfmpeg: true })
    const beforeOverrides = calls.length
    assert.equal((await overrides.dependency('qualified', '^1.0.0')).status, 'managed')
    assert.equal((await overrides.dependency('reference', '^1.0.0')).status, 'managed')
    assert.equal(calls.length, beforeOverrides, 'Effective fixed overrides must not trigger lookups')
    assert.equal((await overrides.dependency('qualified', '= 1.2.0')).status, 'managed')
    assert.equal((await overrides.dependency('narrowed', '>=1.0.0')).latest, '1.3.0')
    const offline = new UpdateChecker({ request: async () => { throw Error('Offline fixture') },
        pkg, current: '1.5.5', installed: () => '1.2.0', managedNode: true, managedFfmpeg: true })
    const failure = (await offline.check()).rows.find(item => item.name === 'ranged')
    assert.equal(failure.installed, '1.2.0')
    assert.equal(failure.status, 'failed')
    assert.equal(failure.stale, false)
    assert.equal(failure.checkedAt, null)
    console.log('Update eligibility, channels, cache, stale and provider checks passed')
}
run().catch(error => { console.error(error); process.exitCode = 1 })
