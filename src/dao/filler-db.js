const path = require('path');
const uuidv4 = require('../services/uuid');
const { createHash } = require('node:crypto');
let fs = require('fs');
 
class FillerDB {
    static revision(filler) {
        return createHash('sha256').update(JSON.stringify(filler)).digest('hex');
    }

    constructor(folder,  channelService) {
        this.folder = folder;
        this.cache = {};
        this.channelService = channelService;
        this.writes = Promise.resolve();
    }

    async $loadFiller(id) {
        let f = path.join(this.folder, `${id}.json` );
        try {
            return await new Promise( (resolve, reject) => {
                fs.readFile(f, (err, data) => {
                    if (err) {
                        return reject(err);
                    }
                    try {
                        let j = JSON.parse(data);
                        j.id = id;
                        resolve(j);
                    } catch (err) {
                        reject(err);
                    }
                })
            });
        } catch (err) {
            console.error(err);
            return null;
        }
    }

    async getFiller(id) {
        if (typeof(this.cache[id]) === 'undefined') {
            this.cache[id] = this.$loadFiller(id);
        }
        return this.cache[id];
    }

    mutate(operation) {
        const result = this.writes.then(operation);
        this.writes = result.catch(() => {});
        return result;
    }

    saveFiller(id, json, revision) {
        return this.mutate(async () => {
            if (revision !== undefined) {
                const current = await this.$loadFiller(id);
                if (!current || FillerDB.revision(current) !== revision) {
                    return false;
                }
            }
            await this.assertGeneratedClips?.(json.content);
            await this.writeFiller(id, json);
            return true;
        });
    }

    async writeFiller(id, json) {
        if (typeof(id) === 'undefined') {
            throw Error("Mising filler id");
        }
        let f = path.join(this.folder, `${id}.json` );
        const temporary = `${f}.${uuidv4()}.next`;
        try {
            const copy = { ...json };
            fixup(copy);
            delete copy.id;
            await fs.promises.writeFile(temporary, JSON.stringify(copy), { flag: 'wx' });
            await fs.promises.rename(temporary, f);
        } finally {
            delete this.cache[id];
            await fs.promises.rm(temporary, { force: true });
        }
    }

    attachGeneratedClip(id, clip) {
        return this.editFiller(id, current => {
            if (current.content.some(item => item.generatedClipId === clip.id)) return null;
            const content = [...current.content, {
                type: 'movie', title: clip.name, duration: clip.duration,
                generatedClipId: clip.id, key: `generated:${clip.id}`, commercials: [],
            }];
            return { ...current, content };
        });
    }

    withGeneratedClipUsage(id, operation) {
        return this.mutate(() => {
            const inspect = async () => {
                const matches = item => item?.generatedClipId === id;
                const listEdits = [];
                for (const listId of (await this.getAllFillerIds()).sort()) {
                    const list = await this.$loadFiller(listId);
                    if (!list || !Array.isArray(list.content)) throw new Error('Cannot read filler list.');
                    const content = list.content.filter(item => !matches(item));
                    if (content.length !== list.content.length) listEdits.push({ list, content });
                }

                const channelEdits = [];
                const channels = [];
                const affectedLists = new Set(listEdits.map(({ list }) => list.id));
                const numbers = await this.channelService.channelDB.getAllChannelNumbers();
                for (const number of [...numbers].sort((a, b) => a - b)) {
                    const channel = await this.channelService.channelDB.getChannel(number);
                    if (!channel) throw new Error('Cannot read channel.');
                    const fallback = (channel.fallback ?? []).filter(item => !matches(item));
                    const direct = (channel.programs ?? []).filter(matches).length;
                    const fallbackCount = (channel.fallback ?? []).length - fallback.length;
                    const activeBreak = matches(channel._hardBreaks?.clip);
                    const assignedLists = (channel.fillerCollections ?? []).filter(list => affectedLists.has(list.id))
                        .map(list => list.id).sort();
                    if (direct || fallbackCount || activeBreak || assignedLists.length) {
                        channels.push({ number, name: channel.name, fallback: fallbackCount, programming: direct,
                            activeBreak, lists: assignedLists, id: channel._channelId });
                    }
                    if (direct || fallbackCount || activeBreak) {
                        const next = { ...channel, fallback };
                        if (fallbackCount && !fallback.length && next.offlineMode === 'clip') next.offlineMode = 'pic';
                        if (direct) next.programs = channel.programs.map(item => matches(item)
                            ? { isOffline: true, duration: item.duration } : item);
                        channelEdits.push({ next, activeBreak });
                    }
                }

                const lists = listEdits.map(({ list, content }) => ({
                    id: list.id, name: list.name, count: list.content.length - content.length,
                }));
                return operation({ lists, channels }, async () => {
                    for (const { next, activeBreak } of channelEdits) {
                        await this.channelService.saveGeneratedClipRemoval(next, activeBreak);
                    }
                    for (const { list, content } of listEdits) {
                        await this.writeFiller(list.id, { ...list, content });
                    }
                    for (const channel of channels) this.channelService.clearFillerDecision(channel.number);
                });
            };
            const recovery = this.channelService.recovery;
            return recovery ? recovery.run(inspect) : inspect();
        });
    }

    editFiller(id, edit) {
        return this.mutate(async () => {
            const current = await this.$loadFiller(id);
            if (!current) return false;
            const record = edit(current);
            if (record) await this.writeFiller(id, record);
            return true;
        });
    }

    async createFiller(json) {
        let id = uuidv4();
        fixup(json);
        await this.saveFiller(id, json);
        return id;
    }

    async getFillerChannels(id) {
        let numbers = await this.channelService.getAllChannelNumbers();
        let channels = [];
        await Promise.all( numbers.map( async(number) => {
            let ch = await this.channelService.getChannel(number);
            let name = ch.name;
            let fillerCollections = ch.fillerCollections;
            for (let i = 0 ; i < fillerCollections.length; i++) {
                if (fillerCollections[i].id === id) {
                    channels.push( {
                        number: number,
                        name : name,
                    } );
                    break;
                }
            }
            ch = null;

        } ) );
        return channels;
    }

    deleteFiller(id) {
        return this.mutate(() => this.removeFiller(id));
    }

    async removeFiller(id) {
        try {
            let channels = await this.getFillerChannels(id);
            await Promise.all( channels.map( async(channel) => {
                console.log(`Updating channel ${channel.number} , remove filler: ${id}`);
                let json = await this.channelService.getChannel(channel.number);
                json.fillerCollections = json.fillerCollections.filter( (col) => {
                    return col.id != id;
                } );
                await this.channelService.saveChannel( channel.number, json );
            } ) );

            let f = path.join(this.folder, `${id}.json` );
            await new Promise( (resolve, reject) => {
                fs.unlink(f, function (err) {
                    if (err) {
                        return reject(err);
                    }
                    resolve();
                });
            });
        } finally {
            delete this.cache[id];
        }
    }

    
    async getAllFillerIds() {
        return await new Promise( (resolve, reject) => {
            fs.readdir(this.folder, function(err, items) {
                if (err) {
                    return reject(err);
                }
                let fillerIds = [];
                for (let i = 0; i < items.length; i++) {
                    let name = path.basename( items[i] );
                    if (path.extname(name) === '.json') {
                        let id = name.slice(0, -5);
                        fillerIds.push(id);
                    }
                }
                resolve (fillerIds);
            });
        });
    }
    
    async getAllFillers() {
        let ids = await this.getAllFillerIds();
        return await Promise.all( ids.map( async (c) => this.getFiller(c) ) );
    }

    async getAllFillersInfo() {
        //returns just name and id
        let fillers = await this.getAllFillers();
        return fillers.map( (f) =>  {
            return {
                'id'  : f.id,
                'name': f.name,
                'count': f.content.length,
            }
        } );
    }

    async getFillersFromChannel(channel) {
        let f = [];
        if (typeof(channel.fillerCollections) !== 'undefined') {
            f = channel.fillerContent;
        }
        let loadChannelFiller = async(fillerEntry) => {
            let content = [];
            try {
                let filler = await this.getFiller(fillerEntry.id);
                content = filler.content;
            } catch(e) {
                console.error(`Channel #${channel.number} - ${channel.name} references an unattainable filler id: ${fillerEntry.id}`);
            }
            return {
                id: fillerEntry.id,
                content: content,
                weight: fillerEntry.weight,
                cooldown: fillerEntry.cooldown,
            }
        };
        return await Promise.all(
            channel.fillerCollections.map(loadChannelFiller)
        );
    }


}

function fixup(json) {
    if (typeof(json.content) === 'undefined') {
        json.content = [];
    }
    if (typeof(json.name) === 'undefined') {
        json.name = "Unnamed Filler";
    }
}

module.exports = FillerDB;