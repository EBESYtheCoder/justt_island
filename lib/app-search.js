// Pure app matching for voice commands. No Shell imports: it can be tested on its own.
// Every argument is a plain object, so lib/voice-intents.js can resolve names without GI.

const TLDS = new Set([
    'com', 'org', 'net', 'edu', 'gov', 'mil', 'int', 'io', 'dev', 'app', 'ai', 'co', 'me',
    'tv', 'gg', 'xyz', 'info', 'biz', 'news', 'site', 'online', 'store', 'tech', 'cloud',
    'music', 'video', 'live', 'fm', 'ly', 'to', 'be', 'us', 'uk', 'ca', 'de', 'fr', 'es',
    'it', 'nl', 'se', 'no', 'fi', 'dk', 'pl', 'ru', 'jp', 'cn', 'in', 'br', 'au', 'nz',
    'za', 'ch', 'at', 'ie', 'pt', 'gr', 'tr', 'il', 'ae', 'sa', 'sg', 'hk', 'kr', 'tw',
    'mx', 'ar', 'cl', 'id', 'my', 'ph', 'th', 'vn',
]);

export function normalise(text) {
    return String(text ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[’‘]/g, "'")
        .replace(/[^a-z0-9' ]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function compact(text) {
    return normalise(text).replace(/ /g, '');
}

function tokens(text) {
    const value = normalise(text);
    return value ? value.split(' ') : [];
}

const ALIASES = new Map([
    ['browser', 'web browser'],
    ['internet', 'web browser'],
    ['web', 'web browser'],
    ['mail', 'mail client'],
    ['email', 'mail client'],
    ['editor', 'text editor'],
    ['photos', 'image viewer'],
    ['pictures', 'image viewer'],
    ['images', 'image viewer'],
    ['movies', 'video player'],
    ['film', 'video player'],
    ['films', 'video player'],
    ['songs', 'music player'],
    ['tunes', 'music player'],
    ['file manager', 'files'],
    ['file explorer', 'files'],
    ['files', 'files'],
]);

function aliasFor(query) {
    return ALIASES.get(normalise(query)) ?? query;
}

// A URL, a feed or a filesystem path: pass it to the default handler untouched.
export function isUri(text) {
    const value = String(text ?? '').trim();
    if (!value)
        return false;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value))
        return true;
    if (/^www\./i.test(value))
        return true;
    if (value.startsWith('~/') || value.startsWith('/'))
        return true;
    if (/\s/.test(value))
        return false;
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/:?#].*)?$/i.test(value))
        return false;
    return TLDS.has(value.split(/[/:?#]/)[0].split('.').pop().toLowerCase());
}

function fieldScore(query, value, weights) {
    const q = normalise(query);
    const qc = compact(q);
    if (!q || !value)
        return 0;
    const v = normalise(value);
    if (!v)
        return 0;
    const vc = compact(v);
    if (v === q || vc === qc)
        return weights[0];
    if (v.startsWith(q) || vc.startsWith(qc))
        return weights[1];
    if (v.includes(q) || vc.includes(qc))
        return weights[2];
    if (q.includes(v) && v.length > 2)
        return weights[3];
    return 0;
}

// "code" should prefer Visual Studio Code over OpenCode, so whole words beat
// substrings inside a single word.
function wordScore(query, value, weight) {
    const q = normalise(query);
    if (!q || q.includes(' '))
        return 0;
    return tokens(value).includes(q) ? weight : 0;
}

function tokenScore(query, value, weight) {
    const qt = tokens(query);
    if (qt.length < 2)
        return 0;
    const words = tokens(value);
    if (!words.length)
        return 0;
    return qt.every(token => words.some(word => word.startsWith(token))) ? weight : 0;
}

export function scoreApp(query, app) {
    query = aliasFor(query);
    let score = Math.max(
        fieldScore(query, app.name, [1000, 820, 620, 220]),
        wordScore(query, app.name, 860),
        tokenScore(query, app.name, 700),
    );

    if (app.genericName) {
        score = Math.max(score,
            fieldScore(query, app.genericName, [650, 520, 420, 160]),
            wordScore(query, app.genericName, 560),
            tokenScore(query, app.genericName, 430));
    }

    for (const keyword of app.keywords ?? []) {
        score = Math.max(score,
            fieldScore(query, keyword, [760, 600, 470, 150]),
            wordScore(query, keyword, 580));
    }

    score = Math.max(score, fieldScore(query, app.executable, [700, 560, 460, 150]));
    score = Math.max(score, fieldScore(query, String(app.id ?? '').replace(/\.desktop$/, ''), [520, 430, 340, 120]));

    // "browser", "mail", "file manager" and friends land on the system default.
    if (app.isDefault && score > 0)
        score += 120;
    return score;
}

export function pickApp(query, apps) {
    let best = null;
    let bestScore = 0;
    for (const app of apps) {
        if (!app?.name)
            continue;
        const score = scoreApp(query, app);
        if (score <= 0)
            continue;
        const wins = score > bestScore ||
            (score === bestScore && best && (app.name.length < best.name.length ||
                (app.name.length === best.name.length && app.name.localeCompare(best.name) < 0)));
        if (wins) {
            best = app;
            bestScore = score;
        }
    }
    return best ? {app: best, score: bestScore} : null;
}
