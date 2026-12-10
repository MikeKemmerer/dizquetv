const path = require('path');
var fs = require('fs');
const { atomicJson } = require('../services/channel-recovery');
 
class ChannelDB {

    constructor(folder) {
        this.folder = folder;
    }

    async getChannel(number) {
        let f = path.join(this.folder, `${number}.json` );
        try {
            return await new Promise( (resolve, reject) => {
                fs.readFile(f, (err, data) => {
                    if (err) {
                        return reject(err);
                    }
                    try {
                        resolve( JSON.parse(data) )
                    } catch (err) {
                        reject(err);
                    }
                })
            });
        } catch (err) {
            if (err.code === 'ENOENT') return null;
            throw err;
        }
    }
    
    async saveChannel(number, json) {
        await this.validateChannelJson(number, json);
        let f = path.join(this.folder, `${json.number}.json` );
        await atomicJson(f, json);
    }

    saveChannelSync(number, json) {
        this.validateChannelJson(number, json);
        
        let data = JSON.stringify(json);
        let f = path.join(this.folder, `${json.number}.json` );
        fs.writeFileSync( f, data );
    }

    validateChannelJson(number, json) {
        json.number = number;
        if (typeof(json.number) === 'undefined') {
            throw Error("Expected a channel.number");
        }
        if (typeof(json.number) === 'string') {
            try {
                json.number = parseInt(json.number);
            } catch (err) {
                console.error("Error parsing channel number.", err);
            }
        }
        if ( isNaN(json.number)) {
            throw Error("channel.number must be a integer");
        }
    }

    async deleteChannel(number) {
        let f = path.join(this.folder, `${number}.json` );
        await new Promise( (resolve, reject) => {
            fs.unlink(f, function (err) {
                if (err) {
                    return reject(err);
                }
                resolve();
            });
        });
    }
    
    async getAllChannelNumbers() {
        return await new Promise( (resolve, reject) => {
            fs.readdir(this.folder, function(err, items) {
                if (err) {
                    return reject(err);
                }
                let channelNumbers = [];
                for (let i = 0; i < items.length; i++) {
                    let name = path.basename( items[i] );
                    if (path.extname(name) === '.json') {
                        let numberStr = name.slice(0, -5);
                        if (!isNaN(numberStr)) {
                            channelNumbers.push( parseInt(numberStr) );
                        }
                    }
                }
                resolve (channelNumbers);
            });
        });
    }
    
    async getAllChannels() {
        let numbers = await this.getAllChannelNumbers();
        return await Promise.all( numbers.map( async (c) => this.getChannel(c) ) );
    }
    
}










module.exports = ChannelDB;