const assert = require('assert');
const { compile, createRenderer, h, nextTick, ref } = require('vue');
const { FillerRoute, CustomShowsRoute, helpers } = require('../web/vue/collections/collection-route');
const PlexLibrary = require('../web/vue/plex-library');
const getShowData = require('../web/services/get-show-data')();
const commonProgramTools = require('../web/services/common-program-tools')(getShowData);

function makeHost() {
    global.Document = global.Document || class Document {};
    global.ShadowRoot = global.ShadowRoot || class ShadowRoot {};
    const root = { children: [] };
    const renderer = createRenderer({
        createElement: tag => ({
            tag, props: {}, children: [], parent: null, style: {},
            getRootNode() { return this; },
            addEventListener() {},
            removeEventListener() {},
        }),
        createText: text => ({ text, parent: null }),
        createComment: text => ({ comment: text, parent: null }),
        setText(node, text) { node.text = text; },
        setElementText(node, text) { node.children = [{ text, parent: node }]; },
        patchProp(node, key, previous, next) { node.props[key] = next; },
        insert(node, parent, anchor) {
            if (node.parent) {
                const oldIndex = node.parent.children.indexOf(node);
                if (oldIndex !== -1) node.parent.children.splice(oldIndex, 1);
            }
            node.parent = parent;
            const index = anchor ? parent.children.indexOf(anchor) : -1;
            if (index === -1) parent.children.push(node);
            else parent.children.splice(index, 0, node);
        },
        remove(node) {
            if (!node.parent) return;
            const index = node.parent.children.indexOf(node);
            if (index !== -1) node.parent.children.splice(index, 1);
            node.parent = null;
        },
        parentNode: node => node.parent,
        nextSibling(node) {
            if (!node.parent) return null;
            return node.parent.children[node.parent.children.indexOf(node) + 1] || null;
        },
    });
    return { root, renderer };
}

function descendants(node) {
    return [node, ...(node.children || []).flatMap(descendants)];
}

function nodeText(node) {
    return node.text !== undefined ? node.text : (node.children || []).map(nodeText).join('');
}

function findButton(root, label, fromEnd = false) {
    const matches = descendants(root).filter(node => node.tag === 'button' &&
        (nodeText(node).trim() === label || node.props['aria-label'] === label));
    return matches[fromEnd ? matches.length - 1 : 0];
}

async function clickButton(root, label, fromEnd = false) {
    const button = findButton(root, label, fromEnd);
    assert.ok(button, `button "${label}" exists`);
    await button.props.onClick({ stopPropagation() {} });
    await nextTick();
    await Promise.resolve();
    await nextTick();
}

function findNode(root, predicate) {
    return descendants(root).find(predicate);
}

function context(component, overrides = {}) {
    const state = {
        dizquetv: {},
        commonProgramTools,
        getShowData,
        items: [],
        loading: false,
        error: '',
        editorVisible: false,
        editorTitle: '',
        editorName: '',
        editorId: undefined,
        content: [],
        showTools: false,
        plexVisible: false,
        draggingIndex: -1,
        deletingItem: null,
        deletingChannels: [],
        ...overrides,
    };
    Object.entries(component.methods).forEach(([name, method]) => {
        state[name] = method.bind(state);
    });
    return state;
}

async function testRenderedCollectionRoute(component, collection) {
    const calls = [];
    const api = collection === 'filler'
        ? {
            getAllFillersInfo: async () => [{ id: 'item-1', name: 'Synthetic Filler', count: 1 }],
            getFiller: async id => ({ id, name: 'Synthetic Filler', content: [{ title: 'Clip', duration: 60000 }] }),
            createFiller: async payload => { calls.push(['create', payload]); },
            updateFiller: async (id, payload) => { calls.push(['update', id, payload]); },
            getChannelsUsingFiller: async id => { calls.push(['usage', id]); return [{ number: 12, name: 'Test Channel' }]; },
            deleteFiller: async id => { calls.push(['delete', id]); },
        }
        : {
            getAllShowsInfo: async () => [{ id: 'item-1', name: 'Synthetic Show', count: 1 }],
            getShow: async id => ({ id, name: 'Synthetic Show', content: [{ title: 'Episode' }] }),
            createShow: async payload => { calls.push(['create', payload]); },
            updateShow: async (id, payload) => { calls.push(['update', id, payload]); },
            deleteShow: async id => { calls.push(['delete', id]); },
        };
    const host = makeHost();
    const app = host.renderer.createApp(component, { dizquetv: api, commonProgramTools });
    app.mount(host.root);
    await nextTick();
    await new Promise(resolve => setImmediate(resolve));
    await nextTick();
    const state = app._instance.proxy;

    assert.ok(findNode(host.root, node => node.tag === 'td' && nodeText(node).trim() ===
        (collection === 'filler' ? 'Synthetic Filler' : 'Synthetic Show')), 'rendered route shows its loaded collection');
    await clickButton(host.root, collection === 'filler' ? 'Add Filler List' : 'Add Custom Show');
    assert.strictEqual(state.editorVisible, true, 'Add button opens the collection editor');
    const nameInput = findNode(host.root, node => node.tag === 'input');
    assert.ok(nameInput && typeof nameInput.props['onUpdate:modelValue'] === 'function', 'editor name is bound to the route state');
    nameInput.props['onUpdate:modelValue']('Created from synthetic UI');
    state.content = [{ title: 'Synthetic clip', duration: 60000, $index: 0 }];
    await clickButton(host.root, 'Done');
    assert.deepStrictEqual(calls[0], ['create', {
        name: 'Created from synthetic UI',
        content: [{ title: 'Synthetic clip', duration: 60000 }],
        id: undefined,
    }], 'the rendered editor uses the existing create API payload shape');
    assert.strictEqual(state.editorVisible, false);

    const deleteButton = findNode(host.root, node => node.tag === 'button' && node.props.title === 'Delete...');
    assert.ok(deleteButton, 'collection rows expose a delete action');
    await deleteButton.props.onClick({ stopPropagation() {} });
    await nextTick();
    assert.ok(state.deletingItem, 'delete action opens a confirmation dialog');
    if (collection === 'filler') {
        assert.deepStrictEqual(calls.find(call => call[0] === 'usage'), ['usage', 'item-1']);
        assert.ok(nodeText(host.root).includes('12 - Test Channel'), 'filler delete confirmation lists channels in use');
    } else {
        assert.strictEqual(calls.some(call => call[0] === 'usage'), false, 'custom-show deletion does not call filler usage APIs');
        assert.ok(nodeText(host.root).includes("This will NOT delete the show's programs"), 'custom-show confirmation preserves its channel warning');
    }
    await clickButton(host.root, 'Cancel');
    assert.strictEqual(calls.some(call => call[0] === 'delete'), false, 'canceling the rendered confirmation does not delete');
    await deleteButton.props.onClick({ stopPropagation() {} });
    await nextTick();
    await clickButton(host.root, collection === 'filler' ? 'Delete Filler List' : 'Delete Custom Show');
    assert.deepStrictEqual(calls.find(call => call[0] === 'delete'), ['delete', 'item-1']);

    app.unmount();
}

async function run() {
    for (const component of [FillerRoute, CustomShowsRoute]) {
        assert.strictEqual(typeof compile(component.template), 'function', `${component.name} template compiles`);
    }

    assert.deepStrictEqual(helpers.sortedInfo([
        { id: 2, name: 'Zulu' },
        { id: 1, name: 'Alpha' },
    ]).map(item => item.name), ['Alpha', 'Zulu']);
    const original = ['a', 'b', 'c'];
    const reordered = helpers.reorder(original, 0, 2);
    assert.deepStrictEqual(reordered, ['b', 'c', 'a']);
    assert.deepStrictEqual(original, ['a', 'b', 'c'], 'reordering does not mutate the source array');

    const sourceProgram = { title: 'Synthetic episode', type: 'episode', showTitle: 'Synthetic show', season: 1, episode: 2, $index: 4 };
    const payload = helpers.editorPayload('Synthetic', 'id-1', [sourceProgram]);
    assert.deepStrictEqual(payload, {
        name: 'Synthetic',
        id: 'id-1',
        content: [{ title: 'Synthetic episode', type: 'episode', showTitle: 'Synthetic show', season: 1, episode: 2 }],
    });
    assert.strictEqual(sourceProgram.$index, 4, 'saving does not mutate editor content');
    const imported = helpers.appendPrograms([], [{ title: 'Imported', commercials: [{ title: 'old' }] }]);
    assert.deepStrictEqual(imported[0].commercials, []);
    assert.deepStrictEqual(imported[0], { title: 'Imported', commercials: [] });

    const apiCalls = [];
    const fillerApi = {
        getAllFillersInfo: async () => [{ id: 'f-2', name: 'Zeta', count: 2 }, { id: 'f-1', name: 'Alpha', count: 1 }],
        getFiller: async id => ({ id, name: 'Alpha', content: [{ title: 'Clip', duration: 60000 }] }),
        createFiller: async value => { apiCalls.push(['createFiller', value]); },
        updateFiller: async (id, value) => { apiCalls.push(['updateFiller', id, value]); },
        getChannelsUsingFiller: async id => { apiCalls.push(['getChannelsUsingFiller', id]); return [{ number: 7, name: 'Fixture Channel' }]; },
        deleteFiller: async id => { apiCalls.push(['deleteFiller', id]); },
    };
    const filler = context(FillerRoute, { dizquetv: fillerApi });
    await FillerRoute.methods.refreshCollection.call(filler);
    assert.deepStrictEqual(filler.items.map(item => item.name), ['Alpha', 'Zeta']);
    await FillerRoute.methods.selectItem.call(filler, 0);
    assert.deepStrictEqual(filler.content, [{ title: 'Clip', duration: 60000 }]);
    filler.content[0].$index = 0;
    await FillerRoute.methods.finishEditor.call(filler, false);
    assert.deepStrictEqual(apiCalls[0][0], 'updateFiller');
    assert.strictEqual(apiCalls[0][1], 'f-1');
    assert.deepStrictEqual(apiCalls[0][2], {
        name: 'Alpha',
        content: [{ title: 'Clip', duration: 60000 }],
        id: 'f-1',
    });
    assert.strictEqual(filler.editorVisible, false);
    assert.strictEqual(filler.content[0].$index, 0, 'saved payload omits the transient row index without mutating editor state');

    await FillerRoute.methods.selectItem.call(filler, -1);
    filler.editorName = 'New Filler';
    filler.content = [{ serverKey: 's', plexFile: 'p', duration: 120000, title: 'Imported clip' }];
    await FillerRoute.methods.finishEditor.call(filler, false);
    assert.strictEqual(apiCalls[1][0], 'createFiller');
    assert.strictEqual(apiCalls[1][1].id, undefined);
    assert.strictEqual(apiCalls[1][1].content[0].title, 'Imported clip');

    await FillerRoute.methods.selectItem.call(filler, -1);
    filler.editorName = '';
    filler.content = [{ title: 'Clip' }];
    await FillerRoute.methods.finishEditor.call(filler, false);
    assert.strictEqual(filler.error, 'Please enter a name');
    assert.strictEqual(apiCalls.length, 2, 'invalid form does not call the API');
    await FillerRoute.methods.finishEditor.call(filler, true);
    assert.strictEqual(filler.editorVisible, false);

    filler.content = [
        { serverKey: 's', plexFile: 'p1', duration: 5000 },
        { serverKey: 's', plexFile: 'p1', duration: 1000 },
        { serverKey: 's', plexFile: 'p2', duration: 2500 },
    ];
    FillerRoute.methods.removeFillerDuplicates.call(filler);
    assert.deepStrictEqual(filler.content.map(program => program.plexFile), ['p1', 'p2']);
    FillerRoute.methods.sortFillerByLength.call(filler);
    assert.deepStrictEqual(filler.content.map(program => program.duration), [2500, 5000]);
    FillerRoute.methods.importPrograms.call(filler, [{ title: 'Plex fixture', commercials: [1] }]);
    assert.deepStrictEqual(filler.content[2], { title: 'Plex fixture', commercials: [] });
    assert.strictEqual(filler.plexVisible, false);

    await FillerRoute.methods.prepareDelete.call(filler, 0);
    assert.deepStrictEqual(filler.deletingChannels, [{ number: 7, name: 'Fixture Channel' }]);
    FillerRoute.methods.finishDelete.call(filler, true);
    assert.strictEqual(apiCalls.some(call => call[0] === 'deleteFiller'), false, 'canceling delete is non-destructive');
    await FillerRoute.methods.prepareDelete.call(filler, 0);
    await FillerRoute.methods.finishDelete.call(filler, false);
    assert.strictEqual(apiCalls.some(call => call[0] === 'deleteFiller' && call[1] === 'f-1'), true);

    const showCalls = [];
    const showApi = {
        getAllShowsInfo: async () => [{ id: 'show-1', name: 'Synthetic Show', count: 2 }],
        getShow: async id => ({ id, name: 'Synthetic Show', content: [{ title: 'Two' }, { title: 'One' }] }),
        createShow: async value => { showCalls.push(['createShow', value]); },
        updateShow: async (id, value) => { showCalls.push(['updateShow', id, value]); },
        deleteShow: async id => { showCalls.push(['deleteShow', id]); },
    };
    const show = context(CustomShowsRoute, { dizquetv: showApi });
    await CustomShowsRoute.methods.refreshCollection.call(show);
    await CustomShowsRoute.methods.selectItem.call(show, 0);
    assert.strictEqual(show.editorTitle, 'Edit Custom Show');
    CustomShowsRoute.methods.moveProgram.call(show, 0, 1);
    assert.deepStrictEqual(show.content.map(program => program.title), ['One', 'Two']);
    await CustomShowsRoute.methods.finishEditor.call(show, false);
    assert.strictEqual(showCalls[0][0], 'updateShow');
    assert.deepStrictEqual(showCalls[0][2].content.map(program => program.title), ['One', 'Two']);
    await CustomShowsRoute.methods.selectItem.call(show, -1);
    show.editorName = 'Another Show';
    show.content = [{ title: 'Imported' }];
    await CustomShowsRoute.methods.finishEditor.call(show, false);
    assert.strictEqual(showCalls[1][0], 'createShow');
    assert.deepStrictEqual(showCalls[1][1].content, [{ title: 'Imported' }]);
    await CustomShowsRoute.methods.prepareDelete.call(show, 0);
    assert.deepStrictEqual(show.deletingChannels, [], 'custom shows do not query filler usage endpoints');
    await CustomShowsRoute.methods.finishDelete.call(show, false);
    assert.strictEqual(showCalls.some(call => call[0] === 'deleteShow'), true);

    const showToolsContext = context(CustomShowsRoute, {
        content: [
            { type: 'episode', title: 'Later', showTitle: 'Fixture', season: 1, episode: 2, date: '2024-02-01' },
            { type: 'episode', title: 'Earlier', showTitle: 'Fixture', season: 1, episode: 1, date: '2024-01-01' },
        ],
    });
    CustomShowsRoute.methods.sortShows.call(showToolsContext);
    assert.deepStrictEqual(showToolsContext.content.map(program => program.title), ['Earlier', 'Later']);
    CustomShowsRoute.methods.sortByDate.call(showToolsContext);
    assert.deepStrictEqual(showToolsContext.content.map(program => program.title), ['Earlier', 'Later']);
    CustomShowsRoute.methods.removeAllContent.call(showToolsContext);
    assert.deepStrictEqual(showToolsContext.content, []);

    assert.ok(FillerRoute.template.includes('name="plex-browser"'));
    assert.ok(CustomShowsRoute.template.includes('v-bind="plexBrowserSlotProps()"'));
    await testRenderedCollectionRoute(FillerRoute, 'filler');
    await testRenderedCollectionRoute(CustomShowsRoute, 'show');

    const plexApi = {
        getLibrary: async () => [{
            type: 'movie', title: 'Fixture Movies', key: 'library', nested: [
                { type: 'movie', title: 'First Selection', key: 'movie-1', duration: 120000, serverKey: 'ignored' },
                { type: 'movie', title: 'Second Selection', key: 'movie-2', duration: 180000 },
            ],
        }],
        getPlaylists: async () => [],
        getNested: async () => [],
    };
    const browserApi = {
        getPlexServers: async () => [{ name: 'Synthetic Plex' }],
        getAllShowsInfo: async () => [],
        getAllFillersInfo: async () => [],
        createFiller: async () => {},
    };
    const routeState = context(FillerRoute, {
        dizquetv: browserApi,
        plex: plexApi,
        editorVisible: true,
        editorName: 'Synthetic collection',
    });
    const slotProps = routeState.plexBrowserSlotProps();
    assert.deepStrictEqual(Object.keys(slotProps).sort(), [
        'commonProgramTools', 'dizquetv', 'height', 'limit', 'onFinish',
        'onVisibilityChange', 'plex', 'positionChoice', 'visible',
    ].sort(), 'Plex slot provides the PlexLibrary prop and event boundary');
    assert.strictEqual(slotProps.visible, false);
    assert.strictEqual(slotProps.height, 300);
    assert.strictEqual(slotProps.positionChoice, false);
    assert.strictEqual(slotProps.limit, 1000000000);
    const visible = ref(true);
    const host = makeHost();
    const app = host.renderer.createApp({
        render() {
            return h(PlexLibrary, {
                ...slotProps,
                visible: visible.value,
                onFinish: slotProps.onFinish,
                'onUpdate:visible': (value) => {
                    visible.value = value;
                    slotProps.onVisibilityChange(value);
                },
            });
        },
    });
    app.mount(host.root);
    await nextTick();
    await new Promise(resolve => setImmediate(resolve));
    await nextTick();
    const libraryAddButton = descendants(host.root).find(node => node.tag === 'button' && node.props['aria-label'] === 'Add Fixture Movies');
    assert.ok(libraryAddButton, 'shared Plex browser loaded the synthetic library');
    libraryAddButton.props.onClick();
    await new Promise(resolve => setImmediate(resolve));
    await nextTick();
    const moveDownButton = descendants(host.root).find(node => node.tag === 'button' && node.props['aria-label'] === 'Move down');
    assert.ok(moveDownButton, 'Plex browser exposes selected-item ordering controls');
    moveDownButton.props.onClick();
    await nextTick();
    await clickButton(host.root, 'Done', true);
    assert.deepStrictEqual(routeState.content.map(program => program.title), ['Second Selection', 'First Selection']);
    assert.deepStrictEqual(routeState.content.map(program => program.serverKey), ['Synthetic Plex', 'Synthetic Plex']);
    assert.strictEqual(routeState.plexVisible, false, 'finishing Plex selection closes the browser');
    assert.strictEqual(visible.value, false);

    routeState.plexVisible = true;
    visible.value = true;
    await nextTick();
    const addBeforeCancel = descendants(host.root).find(node => node.tag === 'button' && node.props['aria-label'] === 'Add Fixture Movies');
    addBeforeCancel.props.onClick();
    await new Promise(resolve => setImmediate(resolve));
    await nextTick();
    await clickButton(host.root, 'Cancel', true);
    assert.deepStrictEqual(routeState.content.map(program => program.title), ['Second Selection', 'First Selection'], 'cancel discards browser selections and preserves existing editor clips');
    assert.strictEqual(routeState.editorVisible, true, 'canceling Plex selection leaves the collection editor open');
    assert.strictEqual(routeState.plexVisible, false);

    routeState.content = [{ title: 'Existing edit clip' }];
    routeState.plexVisible = true;
    visible.value = true;
    await nextTick();
    const addAgain = descendants(host.root).find(node => node.tag === 'button' && node.props['aria-label'] === 'Add Fixture Movies');
    addAgain.props.onClick();
    await new Promise(resolve => setImmediate(resolve));
    await nextTick();
    await clickButton(host.root, 'Done', true);
    assert.deepStrictEqual(routeState.content.map(program => program.title), [
        'Existing edit clip', 'First Selection', 'Second Selection',
    ], 'add/edit workflows preserve browser selection order and append after existing content');
    app.unmount();
    console.log('Vue collection route tests passed.');
}

run().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
