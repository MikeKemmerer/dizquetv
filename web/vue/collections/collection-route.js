const getShowDataFactory = require('../../services/get-show-data');
const createCommonProgramTools = require('../../services/common-program-tools');
const FillerGenerator = require('./filler-generator');

const durationHour = 60 * 60 * 1000;

function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function sortedInfo(items) {
    return items.slice().sort((a, b) => {
        if (a.name < b.name) return -1;
        if (a.name > b.name) return 1;
        return 0;
    });
}

function reorder(items, from, to) {
    if (from < 0 || from >= items.length || to < 0 || to >= items.length || from === to) return items;
    const result = items.slice();
    const [item] = result.splice(from, 1);
    result.splice(to, 0, item);
    return result;
}

function editorPayload(name, id, content) {
    const payload = {
        name,
        content: content.map((item) => {
            const copy = clone(item);
            delete copy.$index;
            return copy;
        }),
        id,
    };
    return payload;
}

function appendPrograms(content, selectedPrograms) {
    const appended = selectedPrograms.map((program) => ({
        ...clone(program),
        commercials: [],
    }));
    return content.concat(appended);
}

function fillerProgramStyle(program, dash) {
    let ems = Math.pow(Math.min(durationHour, program.duration), 0.7);
    ems /= Math.pow(60 * 1000, 0.7);
    ems = Math.max(0.25, ems);
    const top = Math.max(0, (1.75 - ems) / 2);
    const interpolate = (x) => {
        const xValues = [0, durationHour / 6, durationHour / 3, 2 * durationHour / 3, 4 * durationHour / 3, 4 * durationHour];
        const yValues = [0, 1, 1.25, 1.5, 1.75, 2];
        for (let i = 0; i < xValues.length - 1; i++) {
            if (xValues[i] <= x && (x < xValues[i + 1] || i === xValues.length - 2)) {
                return yValues[i] + (yValues[i + 1] - yValues[i]) * ((x - xValues[i]) / (xValues[i + 1] - xValues[i]));
            }
        }
        return 2;
    };
    const width = Math.min(5, Math.max(0.3, (interpolate(program.duration) * 5) / interpolate(4 * durationHour)));
    return {
        width: `${width}%`,
        height: '1.3em',
        marginRight: `${5 - width + 0.01}%`,
        background: 'var(--ui-surface, white)',
        border: `1px ${dash ? 'dashed' : 'solid'} black`,
        marginTop: top === 0 ? '1px' : `${top}px`,
        marginBottom: '1px',
    };
}

function createCollectionRoute(kind) {
    const isFiller = kind === 'filler';
    const singular = isFiller ? 'Filler List' : 'Custom Show';
    const plural = isFiller ? 'Filler Lists' : 'Custom Shows';
    const showData = getShowDataFactory();
    const programTools = createCommonProgramTools(showData);

    return {
        name: isFiller ? 'FillerRoute' : 'CustomShowsRoute',
        components: isFiller ? { FillerGenerator } : {},
        props: {
            dizquetv: { type: Object, required: true },
            plex: { type: Object, default: null },
            getShowData: { type: Function, default: () => showData },
            commonProgramTools: { type: Object, default: () => programTools },
        },
        data() {
            return {
                items: [],
                loading: true,
                error: '',
                editorVisible: false,
                editorTitle: '',
                editorName: '',
                editorId: undefined,
                editorRevision: undefined,
                generatorLoaded: false,
                content: [],
                showTools: false,
                plexVisible: false,
                draggingIndex: -1,
                deletingItem: null,
                deletingChannels: [],
            };
        },
        mounted() {
            this.refreshCollection();
        },
        methods: {
            async refreshCollection() {
                this.loading = true;
                this.error = '';
                this.items = [{ id: '?', pending: true }];
                try {
                    const records = await this.dizquetv[isFiller ? 'getAllFillersInfo' : 'getAllShowsInfo']();
                    this.items = sortedInfo(records || []);
                } catch (error) {
                    console.error(`Could not refresh ${plural.toLowerCase()}.`, error);
                    this.items = [];
                    this.error = `Could not load ${plural.toLowerCase()}.`;
                } finally {
                    this.loading = false;
                }
            },
            async selectItem(index) {
                if (index !== -1 && (!this.items[index] || this.items[index].pending)) return;
                this.error = '';
                if (index === -1) {
                    this.editorId = undefined;
                    this.editorRevision = undefined;
                    this.editorName = '';
                    this.content = [];
                    this.editorTitle = `Create ${singular}`;
                    this.showTools = false;
                    this.editorVisible = true;
                    return;
                }
                const item = this.items[index];
                item.pending = true;
                try {
                    const record = await this.dizquetv[isFiller ? 'getFiller' : 'getShow'](item.id);
                    this.editorId = record.id;
                    this.editorRevision = record.revision;
                    this.editorName = record.name;
                    this.content = clone(record.content || []);
                    this.editorTitle = `Edit ${singular}`;
                    this.showTools = false;
                    this.editorVisible = true;
                } catch (error) {
                    console.error(`Could not fetch ${singular.toLowerCase()}.`, error);
                    this.error = `Could not open ${singular.toLowerCase()}.`;
                } finally {
                    item.pending = false;
                }
            },
            async finishEditor(cancelled) {
                if (cancelled) {
                    this.editorVisible = false;
                    return;
                }
                if (typeof this.editorName === 'undefined' || this.editorName.length === 0) {
                    this.error = 'Please enter a name';
                    return;
                }
                if (this.content.length === 0) {
                    this.error = 'Please add at least one clip.';
                    return;
                }
                const payload = editorPayload(this.editorName, this.editorId, this.content);
                const isNew = typeof payload.id === 'undefined';
                this.error = '';
                try {
                    if (isFiller) {
                        if (isNew) await this.dizquetv.createFiller(payload);
                        else await this.dizquetv.updateFiller(payload.id, payload, this.editorRevision);
                    } else if (isNew) {
                        await this.dizquetv.createShow(payload);
                    } else {
                        await this.dizquetv.updateShow(payload.id, payload);
                    }
                    this.editorVisible = false;
                    await this.refreshCollection();
                } catch (error) {
                    console.error(`Could not save ${singular.toLowerCase()}.`, error);
                    this.error = error.response?.status === 409
                        ? 'The saved filler list changed while this editor was open. Your edits are still here; reopen the list to see the latest saved clips.'
                        : `Could not save ${singular.toLowerCase()}.`;
                }
            },
            async prepareDelete(index) {
                const item = this.items[index];
                if (!item || item.pending) return;
                this.error = '';
                item.pending = true;
                try {
                    this.deletingChannels = isFiller
                        ? await this.dizquetv.getChannelsUsingFiller(item.id)
                        : [];
                    this.deletingItem = item;
                } catch (error) {
                    console.error('Could not start delete dialog.', error);
                    this.error = `Could not load ${singular.toLowerCase()} usage.`;
                } finally {
                    item.pending = false;
                }
            },
            async finishDelete(cancelled) {
                const item = this.deletingItem;
                this.deletingItem = null;
                this.deletingChannels = [];
                if (cancelled || !item) return;
                item.pending = true;
                try {
                    await this.dizquetv[isFiller ? 'deleteFiller' : 'deleteShow'](item.id);
                    await this.refreshCollection();
                } catch (error) {
                    console.error(`Could not delete ${singular.toLowerCase()}.`, error);
                    item.pending = false;
                    this.error = `Could not delete ${singular.toLowerCase()}.`;
                }
            },
            importPrograms(selectedPrograms) {
                if (!Array.isArray(selectedPrograms)) return;
                this.content = appendPrograms(this.content, selectedPrograms);
                this.plexVisible = false;
            },
            onPlexVisibilityChange(visible) {
                this.plexVisible = visible;
            },
            plexBrowserSlotProps() {
                return {
                    plex: this.plex,
                    dizquetv: this.dizquetv,
                    commonProgramTools: this.commonProgramTools,
                    visible: this.plexVisible,
                    height: 300,
                    positionChoice: false,
                    limit: 1000000000,
                    onFinish: this.importPrograms,
                    onVisibilityChange: this.onPlexVisibilityChange,
                };
            },
            moveProgram(from, to) {
                this.content = reorder(this.content, from, to);
                this.draggingIndex = -1;
            },
            onProgramDrop(index) {
                if (this.draggingIndex !== -1) this.moveProgram(this.draggingIndex, index);
            },
            sortFillerCorrectly() {
                this.content = this.commonProgramTools.sortShows(this.content);
            },
            sortFillerByLength() {
                this.content = this.content.slice().sort((a, b) => a.duration - b.duration);
            },
            removeFillerDuplicates() {
                const seen = new Set();
                this.content = this.content.filter((program) => {
                    const key = program.generatedClipId ? `generated|${program.generatedClipId}` : `${program.serverKey}|${program.plexFile}`;
                    if (seen.has(key)) return false;
                    seen.add(key);
                    return true;
                });
            },
            sortShows() {
                this.content = this.commonProgramTools.sortShows(this.content);
            },
            sortByDate() {
                this.content = this.commonProgramTools.sortByDate(this.content);
            },
            shuffleShows() {
                this.content = this.commonProgramTools.shuffle(this.content);
            },
            removeShowDuplicates() {
                this.content = this.commonProgramTools.removeDuplicates(this.content);
            },
            removeSpecials() {
                this.content = this.commonProgramTools.removeSpecials(this.content);
            },
            removeAllContent() {
                this.content = [];
            },
            removeProgram(index) {
                this.content.splice(index, 1);
            },
            getProgramTitle(program) {
                if (!isFiller) return this.commonProgramTools.getProgramDisplayTitle(program);
                const show = this.getShowData(program);
                return show.hasShow && show.showId !== 'movie.'
                    ? `${show.showDisplayName} - ${program.title}`
                    : program.title;
            },
            programStyle(program) {
                return isFiller
                    ? fillerProgramStyle(program, false)
                    : this.commonProgramTools.programSquareStyle(program);
            },
            durationString(duration) {
                const date = new Date(0);
                date.setSeconds(Math.floor(duration / 1000));
                return date.toISOString().substr(11, 8);
            },
        },
        template: `
<div class="container">
  <h5>
    ${plural}
    <button class="pull-right btn btn-sm btn-primary" type="button" aria-label="Add ${singular}" @click="selectItem(-1)">
      <span class="fa fa-plus"></span>
    </button>
  </h5>
  <div v-if="error" class="text-danger small" role="alert">{{ error }}</div>
  <table class="table">
    <thead><tr><th>Name</th><th style="width: 40px">Clips</th><th style="width: 2em"></th></tr></thead>
    <tbody>
      <tr v-if="!loading && items.length === 0">
        <td colspan="3"><p class="text-center text-danger">No ${plural.toLowerCase()} set. Click the <span class="fa fa-plus"></span> to add ${plural.toLowerCase()}.</p></td>
      </tr>
      <tr v-for="(item, index) in items" :key="item.id" class="${isFiller ? 'filler' : 'show'}-row" style="cursor: pointer; height: 3em" @click="selectItem(index)">
        <td style="height: 3em">
          <div class="loader" v-if="item.pending"></div>
          <span v-else>{{ item.name }}</span>
        </td>
        <td>{{ item.count }}</td>
        <td><button class="btn btn-link" type="button" title="Delete..." @click.stop="prepareDelete(index)"><i class="fas fa-trash-alt text-danger"></i></button></td>
      </tr>
    </tbody>
  </table>
  ${isFiller ? `<details class="filler-generator-entry" @toggle="generatorLoaded = generatorLoaded || $event.target.open">
    <summary>Filler generator</summary>
    <FillerGenerator v-if="generatorLoaded" :lists="items" @attached="refreshCollection" />
  </details>` : ''}

  <div v-if="editorVisible" class="collection-editor">
    <div class="modal" tabindex="-1" role="dialog" style="display: block; background-color: rgba(0, 0, 0, .5);">
      <div class="modal-dialog modal-dialog-scrollable modal-xl" role="document">
        <div class="modal-content">
          <div class="modal-header"><h5 class="modal-title">{{ editorTitle }}</h5></div>
          <div style="padding-left: 1rem; padding-right: 1rem">
            <div class="form-group">
              <label for="${kind}-name">${isFiller ? 'Filler' : 'Show'} Name:</label>
              <input id="${kind}-name" type="text" class="form-control" placeholder="${isFiller ? 'Filler' : 'Show'} Name" v-model="editorName">
            </div>
            <h6 style="margin-top: 10px">Clips</h6>
            <div class="flex-container">
              <div class="programming-counter small" v-show="content.length > 0"><span class="small"><b>Total:</b> {{ content.length }}</span></div>
              <div class="flex-pull-right"></div>
              <div><button class="btn btn-sm btn-secondary btn-programming-tools" type="button" v-show="content.length !== 0" @click="showTools = !showTools"><span class="fa" :class="showTools ? 'fa-chevron-down' : 'fa-chevron-right'"></span>&nbsp;&nbsp;Tools</button></div>
              <div><button class="btn btn-sm btn-primary" type="button" aria-label="Import clips from Plex" @click="plexVisible = true"><span class="fa fa-plus"></span></button></div>
            </div>
            <div v-if="showTools" class="tools-pane">
              <div class="row">
                <template v-if="${isFiller}">
                  <div class="input-group col-md-3" style="padding: 5px"><button class="btn btn-sm btn-warning form-control form-control-sm" type="button" @click="sortFillerCorrectly"><i class="fa fa-sort-alpha-down"></i> Sort Clips</button></div>
                  <div class="input-group col-md-3" style="padding: 5px"><button class="btn btn-sm btn-warning form-control form-control-sm" type="button" @click="sortFillerByLength"><i class="fa fa-sort-amount-down-alt"></i> Sort Lengths</button></div>
                  <div class="input-group col-md-3" style="padding: 5px"><button class="btn btn-sm btn-danger form-control form-control-sm" type="button" @click="removeFillerDuplicates"><i class="fa fa-trash-alt"></i> Remove Duplicates</button></div>
                  <div class="input-group col-md-3" style="padding: 5px"><button class="btn btn-sm btn-danger form-control form-control-sm" type="button" @click="removeAllContent"><i class="fa fa-trash-alt"></i> Remove All Filler</button></div>
                </template>
                <template v-else>
                  <div class="input-group col-xl-3 col-lg-6" style="padding: 5px"><button class="btn btn-sm btn-warning form-control form-control-sm" type="button" @click="sortShows"><i class="fa fa-sort-alpha-down"></i> Sort TV Shows</button></div>
                  <div class="input-group col-xl-3 col-lg-6" style="padding: 5px"><button class="btn btn-sm btn-warning form-control form-control-sm" type="button" @click="sortByDate"><i class="fa fa-sort-alpha-down"></i> Sort Release Dates</button></div>
                  <div class="input-group col-xl-6 col-lg-12" style="padding: 5px"><button class="btn btn-sm btn-warning form-control form-control-sm" type="button" @click="shuffleShows"><i class="fa fa-random"></i> Random Shuffle</button></div>
                  <div class="input-group col-xl-3 col-lg-6" style="padding: 5px"><button class="btn btn-sm btn-danger form-control form-control-sm" type="button" @click="removeShowDuplicates"><i class="fa fa-trash-alt"></i> Remove Duplicates</button></div>
                  <div class="input-group col-xl-3 col-lg-6" style="padding: 5px"><button class="btn btn-sm btn-danger form-control form-control-sm" type="button" @click="removeSpecials"><i class="fa fa-trash-alt"></i> Remove Specials</button></div>
                  <div class="input-group col-xl-6 col-lg-12" style="padding: 5px"><button class="btn btn-sm btn-danger form-control form-control-sm" type="button" @click="removeAllContent"><i class="fa fa-trash-alt"></i> Remove All</button></div>
                </template>
              </div>
            </div>
            <div v-if="content.length === 0"><p class="text-center text-info">Click the <span class="fa fa-plus"></span> to import ${isFiller ? 'filler' : 'show'} content from your Plex server(s).</p></div>
          </div>
          <div class="modal-body container list-group list-group-root ${isFiller ? 'filler-list' : 'show-list'}" v-if="content.length">
            <div v-for="(program, index) in content" :key="index" class="list-group-item flex-container ${isFiller ? 'filler' : 'show'}-row" style="cursor: default; height: 1.5em; overflow: hidden" draggable="true"
              @dragstart="draggingIndex = index" @dragover.prevent @drop.prevent="onProgramDrop(index)" @dragend="draggingIndex = -1">
              <div class="program-start">{{ ${isFiller ? 'durationString(program.duration)' : "'X' + String(index + 1).padStart(2, '0')"} }}</div>
              <div :style="programStyle(program)"></div>
              <div class="title">{{ getProgramTitle(program) }}</div>
              <div class="flex-pull-right"><button class="btn btn-sm btn-link" type="button" aria-label="Remove clip" @click="removeProgram(index)"><i class="text-danger fa fa-trash-alt"></i></button></div>
            </div>
          </div>
          <div class="modal-footer">
            <div class="text-danger small">{{ error }}</div>
            <button type="button" class="btn btn-sm btn-link" @click="finishEditor(true)">Cancel</button>
            <button type="button" class="btn btn-sm btn-primary" @click="finishEditor(false)">Done</button>
          </div>
        </div>
      </div>
    </div>
    <slot name="plex-browser" v-bind="plexBrowserSlotProps()">
      <div v-if="plexVisible" class="alert alert-info" role="status">Provide the shared Plex browser through the <code>plex-browser</code> slot.</div>
    </slot>
  </div>

  <div v-if="deletingItem" class="modal" tabindex="-1" role="dialog" style="display: block; background-color: rgba(0, 0, 0, .5);">
    <div class="modal-dialog modal-dialog-scrollable modal-xl" role="document"><div class="modal-content">
      <div class="modal-header"><h5 class="modal-title">Delete ${singular}</h5></div>
      <div class="modal-body">
        <p>Are you sure you want to delete ${isFiller ? 'Filler List' : 'Custom Show'}: {{ deletingItem.name }}?</p>
        <p v-if="${isFiller} && deletingChannels.length > 0">The filler is currently in use by these channels:</p>
        <p v-else-if="${!isFiller}">This will NOT delete the show's programs from channels that are using.</p>
        <div v-if="${isFiller}" class="list-group list-group-root">
          <div v-for="channel in deletingChannels" :key="channel.number" class="list-group-item flex-container"><div style="margin-left: 3rem"><span class="text-secondary">{{ channel.number }} - {{ channel.name }}</span></div></div>
        </div>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn btn-sm btn-link" @click="finishDelete(true)">Cancel</button>
        <button type="button" class="btn btn-sm btn-danger" @click="finishDelete(false)"><i class="fas fa-trash-alt"></i> Delete ${singular}</button>
      </div>
    </div></div>
  </div>
</div>`,
    };
}

module.exports = {
    FillerRoute: createCollectionRoute('filler'),
    CustomShowsRoute: createCollectionRoute('show'),
    helpers: { sortedInfo, reorder, editorPayload, appendPrograms },
};
