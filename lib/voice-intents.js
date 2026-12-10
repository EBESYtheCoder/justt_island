// Deterministic speech-to-intent parser. No Shell imports: it can be unit-tested on its own.
// Every phrase must match an explicit pattern, so a misheard sentence never runs an unrelated action.

import {isUri} from './app-search.js';

const NUMBER = /\b(\d{1,3})\b/;

function normalise(text) {
    return String(text ?? '')
        .toLowerCase()
        .replace(/[’‘]/g, "'")
        .replace(/[^a-z0-9' ]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function unquote(text) {
    return String(text ?? '').trim().replace(/^["']|["']$/g, '');
}

// "open the zen browser app" -> "zen browser"
function appName(text) {
    return String(text ?? '')
        .replace(/^(the|my|a)\s+/i, '')
        .replace(/\s+(app|application)$/i, '')
        .trim();
}

function duration(text) {
    const m = text.match(NUMBER);
    if (!m)
        return null;
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0)
        return null;
    if (/\b(hour|hours|hr|hrs)\b/.test(text))
        return n * 60;
    if (/\b(second|seconds|sec|secs)\b/.test(text))
        return Math.max(1, Math.round(n / 60));
    return n;
}

function youtubeQuery(raw) {
    let m = raw.match(/^(?:search|find|look up)\s+(?:for\s+)?(?:on\s+)?youtube\s+(?:for\s+)?(.+)$/i);
    if (m)
        return cleanQuery(m[1]);
    m = raw.match(/^(?:search|find|look up)\s+(.+?)\s+on\s+youtube$/i);
    if (m)
        return cleanQuery(m[1]);
    return null;
}

function cleanQuery(text) {
    const value = unquote(String(text ?? '').replace(/^for\s+/i, '').trim());
    return value === 'for' ? '' : value;
}

function uriCommand(raw) {
    const m = raw.match(/^(?:open|launch|start|run)\s+(.+)$/i);
    if (!m)
        return null;
    const target = unquote(m[1]);
    return isUri(target) ? target : null;
}

export function parseCommand(rawCommand) {
    const raw = String(rawCommand ?? '').trim();
    if (!raw)
        return null;

    // These keep the original text: normalising would eat the URL, path or
    // punctuation in a search query.
    const youtube = youtubeQuery(raw);
    if (youtube)
        return {action: 'media.youtube', query: youtube};

    const uri = uriCommand(raw);
    if (uri)
        return {action: 'uri.open', uri};

    const t = normalise(raw);
    if (!t)
        return null;

    // ---- timer -------------------------------------------------------------
    if (/^((start|set|create|make) (a |the )?)?timer\b/.test(t) ||
        /^(?:(?:start|set|create|make) (?:a |the )?)?(\d{1,3}) (minute|minutes|min|second|seconds|sec|hour|hours) timer$/.test(t)) {
        const minutes = duration(t);
        return {action: 'timer.start', minutes: minutes ?? 5};
    }

    // ---- do not disturb ----------------------------------------------------
    if (/^(do not disturb|dnd|focus mode)\b/.test(t)) {
        const off = /\b(off|disable|stop|end)\b/.test(t);
        return off ? {action: 'dnd.set', on: false} : {action: 'dnd.set', on: true};
    }
    if (/^(turn|switch) (on|off) (do not disturb|dnd)$/.test(t))
        return {action: 'dnd.set', on: /\bon\b/.test(t)};

    // ---- lock / settings / help -------------------------------------------
    if (/^(lock|lock the screen|lock screen|lock my screen)$/.test(t))
        return {action: 'lock'};
    if (/^(open )?(settings|preferences)$/.test(t))
        return {action: 'prefs.open'};
    if (/^(open |launch )?(system|gnome) settings$/.test(t))
        return {action: 'app.open', query: 'Settings'};
    if (/^(help|what can (i|you) (say|do)|voice commands|commands)$/.test(t))
        return {action: 'help'};
    if (/^(cancel|stop listening|never mind|nevermind|forget it)$/.test(t))
        return {action: 'voice.stop'};

    // ---- workout -----------------------------------------------------------
    if (/^(workout|fitness|training)$/.test(t) || /\b(workout|fitness|training)\b/.test(t) &&
        /(what|show|open|today|my|the)/.test(t))
        return {action: 'workout.show'};

    // ---- app set-up --------------------------------------------------------
    if (/^(initialize|initialise|init|start my (day|setup|session)|open my usual apps)$/.test(t))
        return {action: 'apps.initialize'};

    // ---- close and quit ----------------------------------------------------
    const closeMatch = t.match(/^(close|quit|exit) (.+)$/);
    if (closeMatch) {
        const query = appName(closeMatch[2]);
        if (query)
            return {action: closeMatch[1] === 'close' ? 'app.close' : 'app.quit', query};
    }

    // ---- volume ------------------------------------------------------------
    if (/^(mute|unmute|mute the (sound|audio|volume))$/.test(t))
        return {action: 'volume.mute'};
    let m = t.match(/^(?:set )?volume (?:to )?(\d{1,3})(?: percent)?$/);
    if (m)
        return {action: 'volume.set', value: Number(m[1])};
    m = t.match(/^(?:turn )?volume (up|down)(?: by (\d{1,3}))?$/);
    if (m)
        return {action: 'volume.step', delta: (m[1] === 'up' ? 1 : -1) * Number(m[2] ?? 10)};
    m = t.match(/^(?:turn (?:it|the volume) )?(up|down)$/);
    if (m)
        return {action: 'volume.step', delta: m[1] === 'up' ? 10 : -10};
    if (/^(louder|turn it up|increase (the )?volume)$/.test(t))
        return {action: 'volume.step', delta: 10};
    if (/^(quieter|turn it down|decrease (the )?volume|lower (the )?volume)$/.test(t))
        return {action: 'volume.step', delta: -10};

    // ---- brightness --------------------------------------------------------
    m = t.match(/^(?:set )?brightness (?:to )?(\d{1,3})(?: percent)?$/);
    if (m)
        return {action: 'brightness.set', value: Number(m[1])};
    m = t.match(/^(?:turn )?brightness (up|down)(?: by (\d{1,3}))?$/);
    if (m)
        return {action: 'brightness.step', delta: (m[1] === 'up' ? 1 : -1) * Number(m[2] ?? 10)};
    if (/^(brighter|increase (the )?brightness|screen brighter)$/.test(t))
        return {action: 'brightness.step', delta: 10};
    if (/^(darker|dim (the )?screen|decrease (the )?brightness|screen darker)$/.test(t))
        return {action: 'brightness.step', delta: -10};

    // ---- media -------------------------------------------------------------
    if (/^(pause|pause (the )?(music|song|playback)|stop (the )?(music|song|playback))$/.test(t))
        return {action: 'media.pause'};
    if (/^(resume|resume (the )?(music|song|playback)|continue (the )?(music|song|playback))$/.test(t))
        return {action: 'media.play'};
    if (/^(play|play (the )?(music|song|playback))$/.test(t))
        return {action: 'media.play'};
    if (/^(play |put on )?spotify$/.test(t) || /^play (music )?on spotify$/.test(t))
        return {action: 'media.spotify'};
    if (/^(next|skip|next (track|song)|skip (this )?(track|song))$/.test(t))
        return {action: 'media.next'};
    if (/^(previous|back|previous (track|song)|go back)$/.test(t))
        return {action: 'media.previous'};

    // ---- apps --------------------------------------------------------------
    m = t.match(/^(?:open|launch|start|run) (.+)$/);
    if (m) {
        const query = appName(m[1]);
        if (/^(fitness|workout)$/.test(query))
            return {action: 'workout.show'};
        if (/^(settings|preferences)$/.test(query))
            return {action: 'prefs.open'};
        return {action: 'app.open', query};
    }
    m = t.match(/^(?:focus|switch to|bring up|show me) (.+)$/);
    if (m) {
        const query = appName(m[1]);
        if (/^(fitness|workout)$/.test(query))
            return {action: 'workout.show'};
        if (/^(settings|preferences)$/.test(query))
            return {action: 'prefs.open'};
        return {action: 'app.focus', query};
    }

    // ---- free-form play (Spotify search) ----------------------------------
    m = t.match(/^(?:play|put on) (.+)$/);
    if (m) {
        const query = m[1].replace(/^(some|the) /, '').trim();
        if (query === 'spotify')
            return {action: 'media.spotify'};
        return {action: 'media.query', query};
    }

    return null;
}
