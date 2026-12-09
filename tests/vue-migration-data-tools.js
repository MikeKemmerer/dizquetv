const assert = require('assert');

const createCommonProgramTools = require('../web/services/common-program-tools');
const createShowData = require('../web/services/get-show-data');
const createResolutionOptions = require('../web/services/resolution-options');

const getShowData = createShowData();
const tools = createCommonProgramTools(getShowData);

function episode(showTitle, season, episodeNumber, key) {
    return {
        type: 'episode',
        showTitle,
        season,
        episode: episodeNumber,
        title: `Episode ${key}`,
        key,
        duration: 1800000,
    };
}

function run() {
    const showEpisode = episode('Synthetic Show', 2, 3, 'episode-23');
    const showData = getShowData(showEpisode);
    assert.deepStrictEqual(showData, {
        hasShow: true,
        showId: 'tv.Synthetic Show',
        showDisplayName: 'Synthetic Show',
        order: 2000003,
    });
    assert.deepStrictEqual(getShowData({
        type: 'track',
        showTitle: 'Synthetic Album',
        season: 1,
        episode: 4,
    }), {
        hasShow: true,
        showId: 'audio.Synthetic Album',
        showDisplayName: 'Synthetic Album',
        order: 1000004,
    });
    assert.deepStrictEqual(getShowData({
        customShowId: 'custom-1',
        customShowName: 'Synthetic Collection',
        customOrder: 5,
    }), {
        hasShow: true,
        showId: 'custom.custom-1',
        showDisplayName: 'Synthetic Collection',
        order: 5,
    });
    assert.deepStrictEqual(getShowData({
        isOffline: true,
        type: 'redirect',
        channel: 7,
        duration: 60000,
    }), {
        hasShow: true,
        showId: 'redirect.7',
        order: 60000,
        showDisplayName: 'Redirect to channel 7',
        channel: 7,
    });
    assert.deepStrictEqual(getShowData({isOffline: true}), {hasShow: false});
    assert.deepStrictEqual(getShowData({type: 'unknown'}), {hasShow: false});

    const movieMapper = createShowData();
    const firstMovie = {type: 'movie', title: 'Synthetic Z', serverKey: 'server', key: 'z'};
    const secondMovie = {type: 'movie', title: 'Synthetic A', serverKey: 'server', key: 'a'};
    const repeatedMovie = {type: 'movie', title: 'Synthetic Z duplicate', serverKey: 'server', key: 'z'};
    assert.strictEqual(movieMapper(firstMovie).showId, 'movie.');
    assert.strictEqual(movieMapper(firstMovie).order, 0);
    assert.strictEqual(movieMapper(secondMovie).order, 1);
    assert.strictEqual(movieMapper(repeatedMovie).order, 0);

    const showZ2 = episode('Show Z', 1, 2, 'z-2');
    const showZ1 = episode('Show Z', 1, 1, 'z-1');
    const showA1 = episode('Show A', 1, 1, 'a-1');
    const movieZ = {type: 'movie', title: 'Synthetic Z Movie', serverKey: 'server', key: 'mz'};
    const movieA = {type: 'movie', title: 'Synthetic A Movie', serverKey: 'server', key: 'ma'};
    const sorted = tools.sortShows([showZ2, movieZ, showA1, showZ1, movieA]);
    assert.deepStrictEqual(sorted, [showZ1, showZ2, showA1, movieA, movieZ]);

    const sameEpisode = episode('Show Z', 1, 1, 'duplicate');
    const redirect = {isOffline: true, type: 'redirect', channel: 4, duration: 5000};
    const duplicateRedirect = {isOffline: true, type: 'redirect', channel: 4, duration: 5000};
    const otherRedirect = {isOffline: true, type: 'redirect', channel: 4, duration: 6000};
    const uniquePrograms = tools.removeDuplicates([
        showZ1, sameEpisode, showZ2, movieA, movieZ, redirect, duplicateRedirect, otherRedirect,
    ]);
    assert.deepStrictEqual(uniquePrograms, [showZ1, showZ2, movieA, movieZ, redirect, otherRedirect]);

    const ordinaryMovie = {type: 'movie', title: 'Synthetic ordinary movie', serverKey: 's', key: 'ordinary'};
    const regularEpisode = episode('Special Test', 0, 1, 'regular');
    const seasonEpisode = episode('Special Test', 1, 1, 'season');
    const customSpecial = {...ordinaryMovie, customShowId: 'custom-2'};
    const noSeason = {type: 'episode', showTitle: 'Missing Season', episode: 1};
    assert.deepStrictEqual(tools.removeSpecials([ordinaryMovie, regularEpisode, seasonEpisode, customSpecial, noSeason]), [
        ordinaryMovie, seasonEpisode, customSpecial, noSeason,
    ]);

    const dated = [
        {title: 'No date'},
        {title: 'Later', date: '2024-02-01', season: 1, episode: 1},
        {title: 'Earlier', date: '2024-01-01'},
        {title: 'Same date later episode', date: '2024-01-01', season: 1, episode: 2},
        {title: 'Same date earlier episode', date: '2024-01-01', season: 1, episode: 1},
    ];
    assert.deepStrictEqual(tools.sortByDate(dated).map((program) => program.title), [
        'Same date earlier episode',
        'Same date later episode',
        'Earlier',
        'Later',
        'No date',
    ]);
    assert.strictEqual(
        tools.getProgramDisplayTitle({...showEpisode, customShowId: 'custom-3', customShowName: 'Synthetic Set', customOrder: 2}),
        'Synthetic Set X03 (Synthetic Show - S02E03)'
    );
    assert.strictEqual(tools.getProgramDisplayTitle({type: 'movie', title: 'Synthetic Movie'}), 'Synthetic Movie');

    const offlineStyle = tools.programSquareStyle({isOffline: true, duration: 60000});
    assert.strictEqual(offlineStyle.background, 'rgb(255, 255, 255)');
    assert.strictEqual(offlineStyle.height, '1.3em');
    const redirectStyle = tools.programSquareStyle({type: 'redirect', channel: 7, duration: 60000});
    assert.match(redirectStyle.background, /^repeating-linear-gradient\(/);
    assert.strictEqual(redirectStyle.border, '1px solid black');

    const resolutions = createResolutionOptions().get();
    assert.deepStrictEqual(resolutions[0], {id: '420x420', description: '420x420 (1:1)'});
    assert.deepStrictEqual(resolutions[resolutions.length - 1], {
        id: '3840x2160',
        description: '3840x2160 (4K 16:9)',
    });
    assert.strictEqual(resolutions.some((option) => option.id === '1280x720'), true);

    console.log('Vue-migration data utility characterizations passed.');
}

run();
