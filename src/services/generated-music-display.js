const BACKGROUND = '0x101518';
const FONTS = ['SourceSans3-Regular.otf', 'SourceSans3-Semibold.otf'];
const ART_SIZE = 384;
const PLATE_WIDTH = 1056;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function width(char) {
    if (/^[ .,:;!ilI1|]$/.test(char)) return 0.36;
    if (/^[MWmw@%&]$/.test(char)) return 1;
    return /^[\x20-\x7e]$/.test(char) ? 0.68 : 1.15;
}

function fit(value, limit, rows = 1) {
    let rest = Array.from(graphemes.segment(value || ''), item => item.segment);
    const lines = [];
    for (let row = 0; row < rows && rest.length; row++) {
        let index = 0, used = 0, split = 0;
        const capacity = row === rows - 1 ? limit - 1 : limit;
        while (index < rest.length && used + width(rest[index]) <= capacity) {
            used += width(rest[index]);
            if (rest[index] === ' ') split = index;
            index++;
        }
        const more = index < rest.length;
        if (more && row < rows - 1 && split > 0) index = split;
        lines.push(rest.slice(0, index).join('').trimEnd() + (more && row === rows - 1 ? '\u2026' : ''));
        rest = rest.slice(index);
        while (rest[0] === ' ') rest.shift();
    }
    return lines.join('\n');
}

function clock(ms) {
    const seconds = Math.floor(ms / 1000);
    const minutes = Math.floor(seconds / 60);
    return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

function musicFields(track, elapsed, artwork) {
    const album = track?.album;
    const year = track?.year ? String(track.year) : '';
    const time = track && Number.isFinite(track.duration) ?
        `${clock(Math.min(elapsed, track.duration))} / ${clock(track.duration)}` : '';
    const albumLine = album ? fit(album, (artwork ? 21 : 29) - (year ? 5 : 0)) : '';
    return {
        song: fit(track?.title || (track === undefined ? 'Tuning music' :
            track ? 'Untitled track' : 'Plex music unavailable'), artwork ? 13 : 19, 2),
        artist: fit(track?.artist, artwork ? 18 : 25),
        album: [albumLine, year].filter(Boolean).join(' \u00b7 '),
        time,
    };
}

function musicFilters(artwork) {
    const drift = (axis, at) => `${at}+${axis === 'x' ? '56*sin(t/16)' : '48*cos(t/23)'}`;
    const x = drift('x', artwork ? 544 : 160);
    const overlay = (at, y) => `overlay=x='${drift('x', at)}':y='${drift('y', y)}'`;
    const time = draw('time', 24, x, drift('y', artwork ? 448 : 336), '0xa6c69d', FONTS[0], true);
    const lines = artwork ? time : `${textFilters(x, [88, 224, 276].map(y => drift('y', y)), true)},${time}`;
    const picture = artwork ? `[0:v][2:v]${overlay(112, 168)}` :
        `[1:a]asplit[listen][wave];[wave]showwaves=s=960x184:r=30:mode=line:colors=0x739982[scope];` +
        `[0:v][scope]${overlay(160, 400)}`;
    return `${picture},${lines}[picture]`;
}

function draw(field, size, x, y, color, font, live) {
    return `drawtext=fontfile=${live ? '' : '../'}${font}:textfile=${field}.txt:expansion=none:` +
        `${live ? 'reload=6:' : ''}fontsize=${size}:line_spacing=4:fontcolor=${color}:x='${x}':y='${y}'`;
}

function textFilters(x, [titleY, artistY, albumY], live) {
    return [
        draw('song', 48, x, titleY, '0xf0f0eb', FONTS[1], live),
        draw('artist', 36, x, artistY, '0xd9e1dd', FONTS[0], live),
        draw('album', 30, x, albumY, '0xb8c5c6', FONTS[0], live),
    ].join(',');
}

function artworkPlateFilters(withArt) {
    const cover = `scale=${ART_SIZE}:${ART_SIZE}:force_original_aspect_ratio=decrease,` +
        `pad=${ART_SIZE}:${ART_SIZE}:(ow-iw)/2:(oh-ih)/2:${BACKGROUND},`;
    return `${withArt ? cover : ''}pad=${PLATE_WIDTH}:${ART_SIZE}:0:0:${BACKGROUND},${textFilters(432, [16, 152, 204], false)}`;
}

module.exports = { ART_SIZE, BACKGROUND, FONTS, PLATE_WIDTH, artworkPlateFilters, musicFields, musicFilters };
