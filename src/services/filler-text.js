const WIDTH = 1280;
const HEIGHT = 720;
const SIDE = 96;
const BOTTOM = 108;
const LINE_HEIGHT = 1.25;
const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

function widthOf(character) {
    if (character === ' ') return .33;
    const bases = [...character.normalize('NFD').replace(/[\p{Mark}\u200d]/gu, '')];
    if (bases.length !== 1) return 1.1 * Math.max(1, bases.length);
    const [base] = bases;
    if (/^[ilIjft.,'!:;|]$/.test(base)) return .42;
    if (/^[MWmw@%&]$/.test(base)) return 1.1;
    if (/^[A-Z]$/.test(base)) return .9;
    if (/^[a-z0-9]$/.test(base)) return .74;
    return 1.1;
}

function wrap(paragraph, limit) {
    const characters = segmenter ? Array.from(segmenter.segment(paragraph), item => item.segment) : [...paragraph];
    const lines = [];
    for (let start = 0; start < characters.length;) {
        let end = start, space = -1, width = 0;
        while (end < characters.length && width + widthOf(characters[end]) <= limit) {
            if (characters[end] === ' ') space = end;
            width += widthOf(characters[end++]);
        }
        if (end === start) return null;
        if (end < characters.length && space > start && characters[end] !== ' ') end = space;
        lines.push(characters.slice(start, end).join(''));
        start = end;
        while (characters[start] === ' ') start++;
    }
    return lines.length ? lines : [''];
}

function layoutFillerText(text, position) {
    const lower = position === 'lower';
    const paragraphs = text.trim().split('\n').map(line => line.trim().replace(/\s+/g, ' '));
    if (paragraphs.length > 6) return null;
    for (const size of lower ? [64, 56, 48, 40, 32] : [80, 72, 64, 56, 48, 40, 32]) {
        const width = (WIDTH - 2 * SIDE) / size;
        const wrapped = paragraphs.map(paragraph => {
            const full = wrap(paragraph, width);
            if (!full || full.length < 2) return full;
            // Tighten the measure without adding lines, but never split a word merely for balance.
            for (let limit = width * .8; limit < width; limit += 1) {
                const balanced = wrap(paragraph, limit);
                if (balanced?.length === full.length && balanced.join(' ') === paragraph) return balanced;
            }
            return full;
        });
        if (wrapped.some(lines => !lines)) continue;
        const lines = wrapped.flat();
        const leading = size * LINE_HEIGHT;
        const height = lines.length * leading;
        if (lines.length <= 6 && height <= HEIGHT / 2) {
            return { lines, size, leading, top: lower ? HEIGHT - BOTTOM - height : (HEIGHT - height) / 2 };
        }
    }
    return null;
}

module.exports = { WIDTH, HEIGHT, SIDE, BOTTOM, LINE_HEIGHT, layoutFillerText };
