const axios = require('axios')
const createDizquetv = require('../../services/dizquetv').createClient
const createPlex = require('../../services/plex').createClient
const createShowData = require('../../services/get-show-data')
const createProgramTools = require('../../services/common-program-tools')
const createResolutionOptions = require('../../services/resolution-options')

// The transport contract is an Angular-style config in, {status, data} out.
function createRequest(transport = axios) {
    return async function request(config) {
        try {
            return await transport(config)
        } catch (error) {
            if (error && error.response) {
                error.data = error.response.data
                error.status = error.response.status
            }
            throw error
        }
    }
}

function createClients(options = {}) {
    const request = createRequest(options.request)
    const dizquetv = createDizquetv(request)
    const headers = { 'Content-Type': 'application/json; charset=utf-8' }
    // The legacy deferred implementations never reject on transport failure.
    async function cache(config) {
        const response = await request(config)
        if (response.status !== 200) throw new Error(`Unexpected status ${response.status}`)
        return response.data
    }
    dizquetv.getAllSettings = () => cache({ method: 'GET', url: '/api/settings/cache', headers })
    dizquetv.putSetting = (key, value) => cache({
        method: 'PUT', url: `/api/settings/cache/${key}`, data: { value }, headers
    })
    const browserWindow = options.window || (typeof window !== 'undefined' ? window : undefined)
    const plex = createPlex({
        request,
        browserWindow,
        startInterval: options.startInterval || setInterval,
        cancelInterval: options.cancelInterval || clearInterval
    })
    const getShowData = createShowData()
    return {
        request, dizquetv, plex, getShowData,
        commonProgramTools: createProgramTools(getShowData),
        resolutionOptions: createResolutionOptions()
    }
}

module.exports = { createRequest, createClients }
