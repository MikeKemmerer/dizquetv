const fs = require('node:fs/promises');
const path = require('node:path');

const HALF_HOUR = 30 * 60000;
const ROWS = 8;
const GUIDE_REFRESH = 6000;
const LEFT = 48, STATION = 176, GRID = 1008, TOP = 144, ROW = 64;
const RIGHT = LEFT + STATION + GRID;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function guideDisplay(timeZone) {
    return {
        clock: new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' }),
        time: new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }),
        weekday: new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', month: 'short', day: 'numeric' }),
        minute: new Intl.DateTimeFormat('en-US', { timeZone, minute: 'numeric' }),
    };
}
const defaultDisplay = guideDisplay();

function guideWindow(now, step, display = defaultDisplay) {
    const minute = Number(display.minute.format(now));
    const date = new Date(now);
    const start = now - (minute % 30) * 60000 - date.getUTCSeconds() * 1000 - date.getUTCMilliseconds();
    return { start, end: start + 3 * HALF_HOUR, step, limit: ROWS };
}

function guideCells(programs, start, end, truncated = false) {
    let cursor = start;
    const cells = [];
    for (const program of programs) {
        const from = Math.max(cursor, program.start), to = Math.min(end, program.stop);
        if (!(from < to)) continue;
        if (from > cursor) cells.push({ from: cursor, to: from, title: 'No listing' });
        cells.push({ ...program, from, to, earlier: program.start < start, later: program.stop > end });
        cursor = to;
    }
    if (cursor < end) cells.push({ from: cursor, to: end, title: truncated ? 'More listings' : 'No listing' });
    return cells;
}

function fit(value, width, size, lines = 1) {
    let rest = Array.from(graphemes.segment(String(value ?? '').slice(0, 256)
        .replace(/[\x00-\x1f\x7f\u2028\u2029]/g, ' ').trim()), entry => entry.segment);
    if (width < size * 2) return [];
    const advance = char => /^[ .,:;!ilI'|]$/.test(char) ? 0.4 :
        /^[a-z0-9]$/.test(char) && !/[mw]/.test(char) ? 0.65 :
            /^[A-Za-z]$/.test(char) && !/[MWmw]/.test(char) ? 0.8 : 1.1;
    const countThatFits = limit => {
        let length = 0, count = 0;
        while (count < rest.length && (length += advance(rest[count]) * size) <= limit) count++;
        return count;
    };
    const result = [];
    while (rest.length && result.length < lines) {
        const capacity = countThatFits(width);
        if (rest.length <= capacity) {
            result.push(rest.join(''));
            break;
        }
        if (result.length + 1 === lines) {
            result.push(rest.slice(0, countThatFits(width - size)).join('').trimEnd() + '\u2026');
            break;
        }
        const space = rest.slice(0, capacity + 1).lastIndexOf(' ');
        const cut = space > 0 ? space : capacity;
        result.push(rest.slice(0, cut).join(''));
        rest = rest.slice(cut);
        while (rest[0] === ' ') rest.shift();
    }
    return result;
}

function guideBoard(snapshot, name, now, { start, end }, { clock, time, weekday } = defaultDisplay) {
    const filters = [], labels = [];
    const box = (x, y, w, h, color) => {
        if (w > 0 && h > 0) filters.push(`drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=0x${color}:t=fill`);
    };
    const label = (value, x, y, width, size, lines, color = 'f5f8ff') => {
        const contents = fit(value, width, size, lines).join('\n');
        if (!contents) return;
        const file = `guide-label-${labels.length}.txt`;
        labels.push({ file, contents });
        filters.push(`drawtext=fontfile=font.ttf:textfile=${file}:expansion=none:fontsize=${size}:line_spacing=4:fontcolor=0x${color}:x=${x}:y=${y}`);
    };
    const position = instant => LEFT + STATION + Math.round((instant - start) * GRID / (end - start));
    box(LEFT, 40, 4, 56, 'ffcd70');
    label(name, LEFT + 16, 44, 736, 36);
    label(weekday.format(now), RIGHT - 320, 52, 320, 24);
    box(LEFT, 104, RIGHT - LEFT, 40, '263b65');
    label(clock.format(now), LEFT + 12, 114, STATION - 24, 20, 1, 'ffcd70');
    for (let slot = 0; slot < 3; slot++) {
        const instant = start + slot * HALF_HOUR;
        const x = position(instant);
        box(x, 104, 2, 40, '0c1428');
        label(time.format(instant), x + 12, 114, GRID / 3 - 24, 20);
    }
    box(position(now), 140, 4, 4, 'ffcd70');

    const rows = snapshot?.rows || [];
    rows.forEach((row, i) => {
        const y = TOP + i * ROW;
        box(LEFT, y, STATION - 2, ROW - 2, '403264');
        label(row.number, LEFT + 12, y + 8, STATION - 24, 24, 1, 'ffcd70');
        label(row.name, LEFT + 12, y + 35, STATION - 24, 18);
        for (const cell of guideCells(row.programs, start, end, row.truncated)) {
            const x = position(cell.from), w = position(cell.to) - x;
            const active = cell.start <= now && now < cell.stop;
            box(x, y, w > 2 ? w - 2 : w, ROW - 2, active ? '31557e' : '203457');
            if (active) box(x, y, w > 2 ? w - 2 : w, 4, 'ffcd70');
            if (cell.earlier) label('\u2039', x + 4, y + 22, 40, 20);
            if (cell.later) label('\u203a', x + w - 16, y + 22, 40, 20);
            const inset = cell.earlier ? 24 : 12;
            label(cell.title, x + inset, y + 12, w - inset - (cell.later ? 20 : 12), 20, 2);
        }
    });
    if (!rows.length) label('No guide listings available', LEFT + 12, TOP + 24, GRID, 24);
    const updated = snapshot?.updatedAt;
    const footer = !Number.isFinite(updated) ? 'Guide update time unavailable' :
        `${now - updated > 30 * 60000 ? 'Stale guide' : 'Guide updated'}: ${weekday.format(updated)}, ${time.format(updated)}`;
    label(footer, LEFT, 672, GRID, 18, 1, 'c5d3eb');
    return { filters, labels };
}

async function renderGuide(job, board, binary, launch) {
    await Promise.all([
        fs.writeFile(path.join(job.dir, 'guide-filters.txt'), board.filters.join(',')),
        ...board.labels.map(({ file, contents }) => fs.writeFile(path.join(job.dir, file), contents)),
    ]);
    if (job.stopped) return;
    const render = option => new Promise(resolve => {
        const child = launch(binary, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
            '-f', 'lavfi', '-i', 'color=0x0c1428:s=1280x720', option, 'guide-filters.txt',
            '-filter_threads', '1', '-frames:v', '1', '-threads', '1', 'guide-next.png'],
        { cwd: job.dir, windowsHide: true,
            signal: AbortSignal.any([job.abort.signal, AbortSignal.timeout(10000)]), stdio: 'ignore' });
        child.on('error', () => {}); // Wait for close before releasing the working directory.
        child.once('close', code => resolve(code === 0));
    });
    const option = job.guideFilterOption ?? '-/filter:v';
    if (await render(option)) job.guideFilterOption = option;
    else if (!job.stopped) {
        // Older FFmpeg releases only support the legacy script option.
        if (job.guideFilterOption || !await render('-filter_script:v')) throw new Error('Guide frame render failed');
        job.guideFilterOption = '-filter_script:v';
    }
    if (!job.stopped) await fs.rename(path.join(job.dir, 'guide-next.png'), path.join(job.dir, 'guide.png'));
}

module.exports = { GUIDE_REFRESH, guideDisplay, guideWindow, guideCells, guideBoard, renderGuide };
