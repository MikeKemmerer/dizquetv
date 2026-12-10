const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const express = require('express')
const { router } = require('../src/api')
const ChannelDB = require('../src/dao/channel-db')
const ChannelService = require('../src/services/channel-service')
const FFMPEGInfo = require('../src/ffmpeg-info')
const cache = require('../src/channel-cache')

async function run() {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'dizquetv-recovery-api-'))
    let server
    const oldFfmpeg = FFMPEGInfo.prototype.getVersion
    try {
        const service = new ChannelService(new ChannelDB(folder))
        const app = express()
        app.use(express.json())
        app.use(router({ 'ffmpeg-settings': { find: () => [{}] } }, service, {}, {}, {}, {}, {}, {}, {}))
        server = await new Promise(resolve => {
            const listener = app.listen(0, '127.0.0.1', () => resolve(listener))
        })
        const origin = `http://127.0.0.1:${server.address().port}`
        const request = async (url, method = 'GET', body) => {
            const response = await fetch(origin + url, { method, headers: { 'Content-Type': 'application/json' },
                ...(body ? { body: JSON.stringify(body) } : {}) })
            const text = await response.text()
            return { status: response.status, value: response.headers.get('content-type').includes('application/json') ? JSON.parse(text) : text }
        }
        const empty = (await request('/api/channel-editor/7')).value
        assert.equal(empty.channel, null)
        const channel = { number: 7, name: 'Synthetic API fixture', startTime: '2024-01-01T00:00:00Z',
            programs: [{ title: 'Program', duration: 1000 }], fallback: [], onDemand: { isOnDemand: false } }
        assert.equal((await request('/api/channel-editor', 'PUT', { channel, expected: empty })).status, 200)
        const saved = (await request('/api/channel-editor/7')).value
        assert.equal((await request('/api/channel-editor', 'PUT', { channel, expected: empty })).status, 409)
        await service.saveChannel(7, { ...saved.channel, name: 'Legacy writer change' })
        assert.equal((await request('/api/channel-editor', 'PUT', { channel, expected: saved })).status, 409)
        const latest = (await request('/api/channel-editor/7')).value
        assert.equal((await request('/api/channel-editor', 'PUT', {
            channel: { ...latest.channel, number: 8, _originalChannelNumber: 7 }, expected: latest,
        })).status, 200)
        assert.equal((await request('/api/channel-editor/7')).value.channel, null)
        const renumbered = (await request('/api/channel-editor/8')).value
        assert.equal(renumbered.id, saved.id)
        assert.equal((await request('/api/channel-editor', 'DELETE', { number: 8, expected: renumbered })).status, 200)
        assert.equal((await request('/api/channel-recovery')).value[0].id, saved.id)
        const versions = (await request(`/api/channel-recovery/${saved.id}`)).value.versions
        const historical = await request(`/api/channel-recovery/${saved.id}/${versions[0].revision}`)
        assert.equal(historical.status, 200)
        assert.equal((await request('/api/channel-editor/8')).value.channel, null)
        const destination = (await request('/api/channel-editor/9')).value
        assert.equal((await request('/api/channel-editor', 'PUT', {
            channel: { ...historical.value, number: 9, _originalChannelNumber: 9 },
            expected: { ...destination, recoveryId: saved.id },
        })).status, 200)
        assert.equal((await request('/api/channel-editor/9')).value.id, saved.id)
        assert.equal((await request(`/api/channel-recovery/${saved.id}`, 'DELETE')).status, 409)
        const restored = (await request('/api/channel-editor/9')).value
        assert.equal((await request('/api/channel-editor', 'DELETE', { number: 9, expected: restored })).status, 200)
        assert.equal((await request(`/api/channel-recovery/${saved.id}`, 'DELETE')).status, 200)
        assert.equal((await request(`/api/channel-recovery/${saved.id}`)).status, 404)
        assert.equal((await request('/api/channel-recovery/__proto__')).status, 404)
        assert.equal((await request('/api/channel-editor/not-a-number')).status, 400)
        assert.equal((await request('/api/channel-editor', 'PUT', { channel })).status, 400)
        FFMPEGInfo.prototype.getVersion = async () => { throw Error('Synthetic FFmpeg failure') }
        const version = await request('/api/version')
        assert.equal(version.status, 200)
        assert.equal(version.value.nodejs, process.version)
        assert(version.value.dizquetv)
        assert(version.value.ffmpegError)
        console.log('Conditional editor API, legacy conflicts, renumber and recovery checks passed')
    } finally {
        FFMPEGInfo.prototype.getVersion = oldFfmpeg
        if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
        cache.clear()
        await fs.rm(folder, { recursive: true, force: true })
    }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
