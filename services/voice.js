import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import {pickApp} from '../lib/app-search.js';
import {parseCommand} from '../lib/voice-intents.js';

const BUS = 'org.justt.Voice';
const PATH = '/org/justt/Voice';
const IFACE = 'org.justt.Voice';
const SCREEN_IFACE = 'org.gnome.SettingsDaemon.Power.Screen';
const POWER_BUS = 'org.gnome.SettingsDaemon.Power';
const POWER_PATH = '/org/gnome/SettingsDaemon/Power';

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

// Bridges the offline speech helper (Python, D-Bus) to the desktop: media, volume,
// brightness, apps, timer, DND and the fitness page. Speech text only reaches the
// deterministic parser in lib/voice-intents.js, never a shell.
export class VoiceService {
    constructor(island, settings) {
        this._island = island;
        this._settings = settings;
        this._hideTimer = 0;
        this._retryTimer = 0;
        this._state = 'idle';
        this._lastLevel = 0;
        this._nameWatch = 0;
        this._duck = null;
        this._sink = null;
        this._sinkDirty = false;
        this._duckTimer = 0;

        this._signalId = Gio.DBus.session.signal_subscribe(BUS, IFACE, null, PATH, null,
            Gio.DBusSignalFlags.NONE, (conn, sender, path, iface, signal, params) => {
                this._onSignal(signal, params);
            });

        settings.connectObject('changed::voice-enabled', () => {
            if (!settings.get_boolean('voice-enabled')) {
                this._restoreMedia();
                this.stop();
            }
            this._applyWake();
        }, this);
        settings.connectObject('changed::voice-wake', () => this._applyWake(), this);
        settings.connectObject('changed::voice-wake-sensitivity', () => this._applyWake(), this);
        settings.connectObject('changed::voice-wake-cooldown', () => this._applyWake(), this);

        // The helper may start after the shell, or restart under us
        this._nameWatch = Gio.bus_watch_name(Gio.BusType.SESSION, BUS, Gio.BusNameWatcherFlags.NONE,
            () => this._applyWake(), () => {});
        this._applyWake();
    }

    destroy() {
        if (this._signalId) {
            Gio.DBus.session.signal_unsubscribe(this._signalId);
            this._signalId = 0;
        }
        if (this._nameWatch) {
            Gio.bus_unwatch_name(this._nameWatch);
            this._nameWatch = 0;
        }
        this._clearHide();
        this._clearRetry();
        this._restoreMedia();
        this._settings.disconnectObject(this);
        this._settings = null;
        this._island.hideVoice();
        this._island = null;
    }

    // ---- D-Bus -------------------------------------------------------------

    _call(method, params, replyType, callback, quiet = false) {
        Gio.DBus.session.call(BUS, PATH, IFACE, method, params, replyType, Gio.DBusCallFlags.NONE,
            8000, null, (conn, res) => {
                try {
                    const value = conn.call_finish(res);
                    callback?.(value);
                } catch (e) {
                    if (quiet) {
                        console.debug(`Justt Island: ${method} while helper is away: ${e.message}`);
                        return;
                    }
                    const message = e.message ?? String(e);
                    this._fail(message.includes('ServiceUnknown') || message.includes('not provided')
                        ? 'Voice helper is not installed'
                        : `Voice helper: ${message.split('\n')[0]}`);
                }
            });
    }

    toggle() {
        if (!this._settings.get_boolean('voice-enabled')) {
            this._fail('Voice control is off in Preferences');
            return;
        }
        const seconds = new GLib.Variant('(i)', [this._settings.get_int('voice-max-seconds')]);
        this._call('Configure', seconds, new GLib.VariantType('()'), null);
        this._call('Toggle', null, new GLib.VariantType('(b)'), value => {
            const [on] = value.deepUnpack();
            if (on)
                this._show('listening', 'Listening…');
        });
    }

    stop() {
        this._call('StopListening', null, new GLib.VariantType('()'), null);
        this._hideSoon(250);
    }

    // Wake listening is entirely the helper's job; this only tells it whether
    // the setting is on. The helper pauses itself when the screen locks.
    _applyWake() {
        if (!this._settings)
            return;
        const enabled = this._settings.get_boolean('voice-enabled') &&
            this._settings.get_boolean('voice-wake');
        this._call('ConfigureWake',
            new GLib.Variant('(ii)', [this._settings.get_int('voice-wake-sensitivity'),
                this._settings.get_int('voice-wake-cooldown')]),
            new GLib.VariantType('()'), null, true);
        this._call('SetWake', new GLib.Variant('(b)', [enabled]),
            new GLib.VariantType('(b)'), null, true);
    }

    _onSignal(signal, params) {
        if (!this._settings.get_boolean('voice-enabled'))
            return;
        const args = params.deepUnpack();
        switch (signal) {
        case 'State': {
            const state = String(args[0] ?? 'idle');
            this._state = state;
            if (state === 'listening') {
                this._clearHide();
                this._lastPartial = '';
                this._duckMedia();
                this._show('listening', 'Listening…');
            } else if (state === 'idle') {
                this._restoreMedia();
                this._hideSoon(this._island.voiceBusy ? 1200 : 500);
            }
            break;
        }
        case 'Partial': {
            const text = String(args[0] ?? '').trim();
            if (!text)
                break;
            this._lastPartial = text;
            if (this._settings.get_boolean('voice-show-partials'))
                this._show('listening', text);
            break;
        }
        case 'Level': {
            const level = Number(args[0] ?? 0);
            this._lastLevel = Number.isFinite(level) ? level : 0;
            this._island.setVoiceLevel(this._lastLevel);
            break;
        }
        case 'Final':
            this._final(String(args[0] ?? ''), Number(args[1] ?? 1));
            break;
        case 'Error':
            this._fail(String(args[0] ?? 'Speech recognition failed'));
            break;
        }
    }

    // ---- command routing ---------------------------------------------------

    _final(text, confidence) {
        text = text.trim();
        const threshold = this._settings.get_int('voice-min-confidence') / 100;
        if (!text) {
            this._fail('I did not catch that');
            return;
        }
        if (confidence < threshold) {
            this._heard(text, 'Not sure');
            return;
        }
        const intent = parseCommand(text);
        if (!intent) {
            this._heard(text);
            return;
        }
        this._island.hideVoice();
        this._run(intent, text);
    }

    _run(intent, text) {
        switch (intent.action) {
        case 'media.play':
            this._mediaPlay();
            break;
        case 'media.pause':
            this._mediaCommand('pause', 'Paused');
            break;
        case 'media.next':
            this._mediaCommand('next', 'Next track');
            break;
        case 'media.previous':
            this._mediaCommand('previous', 'Previous track');
            break;
        case 'media.spotify':
            this._launchSpotify();
            break;
        case 'media.query':
            this._spotifySearch(intent.query);
            break;
        case 'media.youtube':
            this._youtubeSearch(intent.query);
            break;
        case 'uri.open':
            this._openUri(intent.uri);
            break;
        case 'volume.step':
            this._volumeStep(intent.delta);
            break;
        case 'volume.set':
            this._volumeSet(intent.value);
            break;
        case 'volume.mute':
            this._volumeMute();
            break;
        case 'brightness.step':
            this._brightnessStep(intent.delta);
            break;
        case 'brightness.set':
            this._brightnessSet(intent.value);
            break;
        case 'app.open':
            this._app(intent.query, false);
            break;
        case 'app.focus':
            this._app(intent.query, true);
            break;
        case 'app.close':
            this._closeApp(intent.query, false);
            break;
        case 'app.quit':
            this._closeApp(intent.query, true);
            break;
        case 'apps.initialize':
            this._initialize();
            break;
        case 'timer.start':
            this._timer(intent.minutes);
            break;
        case 'dnd.set':
            this._dnd(intent.on);
            break;
        case 'lock':
            this._lock();
            break;
        case 'workout.show':
            this._workout();
            break;
        case 'prefs.open':
            this._island.hideVoice();
            this._island.openPrefs();
            break;
        case 'help':
            this._show('heard', 'Try: open zen, close telegram, initialize, play, pause, volume up, timer 10 minutes, workout, lock');
            this._hideSoon(5000);
            break;
        case 'voice.stop':
            this.stop();
            break;
        default:
            this._heard(text);
        }
    }

    _service(name) {
        return this._island.services?.[name] ?? null;
    }

    _mediaCommand(action, label) {
        const media = this._service('MediaService');
        if (!media?.command(action)) {
            this._fail('Nothing is playing');
            return false;
        }
        this._island.hideVoice();
        if (label)
            this._island.notice({icon: 'media-playback-start-symbolic', title: label, duration: 1400});
        return true;
    }

    _mediaPlay() {
        const media = this._service('MediaService');
        if (media?.command('play')) {
            this._island.hideVoice();
            return;
        }
        // Spotify is snap-installed here, so a cold start can take a few seconds
        this._launchSpotify();
    }

    _launchSpotify() {
        try {
            Gio.AppInfo.launch_default_for_uri('spotify:', null);
            this._show('done', 'Opening Spotify…');
            this._retryPlay(4);
        } catch (e) {
            this._fail(`Could not open Spotify: ${e.message}`);
        }
    }

    _retryPlay(tries) {
        this._clearRetry();
        this._retryTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
            this._retryTimer = 0;
            const media = this._service('MediaService');
            if (media?.command('play')) {
                this._island.hideVoice();
                return GLib.SOURCE_REMOVE;
            }
            if (tries > 1)
                this._retryPlay(tries - 1);
            else
                this._fail('Spotify did not start playing');
            return GLib.SOURCE_REMOVE;
        });
    }

    _spotifySearch(query) {
        try {
            Gio.AppInfo.launch_default_for_uri(`spotify:search:${encodeURIComponent(query)}`, null);
            this._show('done', `Spotify · ${query}`);
            this._hideSoon(2200);
        } catch (e) {
            this._fail(`Could not search Spotify: ${e.message}`);
        }
    }

    // ---- volume and brightness --------------------------------------------

    _wpctl(args, callback) {
        let proc;
        try {
            proc = Gio.Subprocess.new(['wpctl', ...args],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            this._fail('wpctl is not available');
            return;
        }
        proc.communicate_utf8_async(null, null, (p, res) => {
            try {
                const [, out] = p.communicate_utf8_finish(res);
                callback?.(out ?? '');
            } catch (e) {
                this._fail(`Audio: ${e.message}`);
            }
        });
    }

    _volumeStep(delta) {
        // While the sink is ducked, step from the level it had before ducking,
        // so "volume up" after listening ends at the level the user expects.
        const base = this._sink?.volume;
        const target = base === undefined ? null : clamp(Math.round(base * 100 + delta), 0, 100);
        if (target !== null)
            this._sinkDirty = true;
        // Speaking to raise the volume should also lift a mute, as the keys do
        this._wpctl(['set-mute', '@DEFAULT_AUDIO_SINK@', '0'], () => {
            if (target !== null) {
                this._wpctl(['set-volume', '--limit', '1.0', '@DEFAULT_AUDIO_SINK@', `${target}%`],
                    () => this._showVolume());
                return;
            }
            this._wpctl(['set-volume', '--limit', '1.0', '@DEFAULT_AUDIO_SINK@',
                `${Math.abs(delta)}%${delta > 0 ? '+' : '-'}`], () => this._showVolume());
        });
    }

    _volumeSet(value) {
        if (this._sink)
            this._sinkDirty = true;
        this._wpctl(['set-mute', '@DEFAULT_AUDIO_SINK@', '0'], () => {
            this._wpctl(['set-volume', '--limit', '1.0', '@DEFAULT_AUDIO_SINK@', `${clamp(value, 0, 100)}%`],
                () => this._showVolume());
        });
    }

    _volumeMute() {
        this._wpctl(['set-mute', '@DEFAULT_AUDIO_SINK@', 'toggle'], () => this._showVolume());
    }

    _showVolume() {
        this._wpctl(['get-volume', '@DEFAULT_AUDIO_SINK@'], out => {
            const m = out.match(/Volume:\s*([\d.]+)(\s*\[MUTED\])?/);
            const level = m ? Number(m[1]) : 0;
            const muted = !!m?.[2];
            const icon = muted ? 'audio-volume-muted-symbolic'
                : level < 0.34 ? 'audio-volume-low-symbolic'
                    : level < 0.67 ? 'audio-volume-medium-symbolic' : 'audio-volume-high-symbolic';
            this._island.hud({icon, level: muted ? 0 : level, label: 'Volume'});
        });
    }

    _getBrightness(callback) {
        Gio.DBus.session.call(POWER_BUS, POWER_PATH, 'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', [SCREEN_IFACE, 'Brightness']), new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE, 3000, null, (conn, res) => {
                try {
                    const value = conn.call_finish(res).deepUnpack()[0];
                    const n = Number(value);
                    callback(Number.isFinite(n) ? n : null);
                } catch {
                    callback(null);
                }
            });
    }

    _setBrightness(value, callback) {
        Gio.DBus.session.call(POWER_BUS, POWER_PATH, 'org.freedesktop.DBus.Properties', 'Set',
            new GLib.Variant('(ssv)', [SCREEN_IFACE, 'Brightness', new GLib.Variant('i', Math.round(value))]),
            new GLib.VariantType('()'), Gio.DBusCallFlags.NONE, 3000, null, (conn, res) => {
                try {
                    conn.call_finish(res);
                    callback?.(value);
                } catch (e) {
                    this._fail(`Brightness: ${e.message.split('\n')[0]}`);
                }
            });
    }

    _brightnessStep(delta) {
        this._getBrightness(current => {
            if (current === null) {
                this._fail('Brightness control is unavailable');
                return;
            }
            this._brightnessTo(clamp(current + delta, 1, 100));
        });
    }

    _brightnessSet(value) {
        this._brightnessTo(clamp(value, 1, 100));
    }

    _brightnessTo(value) {
        this._setBrightness(value, v => {
            this._island.hud({icon: 'display-brightness-symbolic', level: v / 100, label: 'Brightness'});
        });
    }

    // ---- desktop actions ---------------------------------------------------

    _appEntries() {
        const defaults = this._defaultIds();
        const entries = [];
        // GNOME 49 changed Shell.AppSystem.get_installed() to return Gio.AppInfo
        // entries, so build the list from Gio directly and resolve the Shell.App
        // only when a command needs to focus or close a window.
        for (const info of Gio.AppInfo.get_all()) {
            if (!info || info.should_show?.() === false)
                continue;
            const id = info.get_id() ?? '';
            entries.push({
                info,
                id,
                name: info.get_name() ?? id,
                genericName: info.get_generic_name?.() ?? '',
                keywords: info.get_keywords?.() ?? [],
                executable: info.get_executable?.() ?? '',
                commandline: info.get_commandline?.() ?? '',
                pwa: this._isPwa(info),
                isDefault: defaults.has(id),
            });
        }
        return entries;
    }

    // The default browser, mail client, file manager and friends get a small
    // boost, so "open browser" and "open mail" do the obvious thing.
    _defaultIds() {
        const ids = new Set();
        for (const type of ['x-scheme-handler/https', 'x-scheme-handler/mailto',
            'inode/directory', 'text/plain', 'video/mp4', 'audio/mpeg', 'image/png']) {
            try {
                const info = Gio.AppInfo.get_default_for_type(type, false);
                if (info?.get_id())
                    ids.add(info.get_id());
            } catch (e) {
                console.debug(`Justt Island: no default app for ${type}: ${e.message}`);
            }
        }
        return ids;
    }

    // Chromium apps and PWAs launch the shared browser process; quitting them
    // must only close their own windows, never the whole browser.
    _isPwa(info) {
        const commandline = info?.get_commandline?.() ?? '';
        if (/(?:^|\s)--app-id=/.test(commandline) || /(?:^|\s)--app=/.test(commandline))
            return true;
        return (info?.get_startup_wm_class?.() ?? '').startsWith('crx_');
    }

    _findApp(query) {
        const value = String(query ?? '').trim();
        if (!value)
            return null;
        return pickApp(value, this._appEntries())?.app ?? null;
    }

    // Only running apps own windows. get_running() still returns Shell.App.
    _runningApps() {
        const apps = new Map();
        for (const app of Shell.AppSystem.get_default().get_running()) {
            let id = '';
            try {
                id = app.get_app_info()?.get_id() ?? app.get_id?.() ?? '';
            } catch (e) {
                continue;
            }
            if (id)
                apps.set(id, app);
        }
        return apps;
    }

    _shellApp(entry, running = this._runningApps()) {
        if (!entry?.id)
            return null;
        if (running.has(entry.id))
            return running.get(entry.id);
        try {
            return Shell.AppSystem.get_default().lookup_app(entry.id);
        } catch (e) {
            console.debug(`Justt Island: could not resolve ${entry.name}: ${e.message}`);
            return null;
        }
    }

    _frontWindow(app) {
        const windows = app.get_windows();
        if (!windows.length)
            return null;
        return windows.reduce((best, window) =>
            (window.get_user_time?.() ?? 0) > (best.get_user_time?.() ?? 0) ? window : best);
    }

    _app(query, focus) {
        const entry = this._findApp(query);
        if (!entry) {
            this._fail(`No app called ${query}`);
            return;
        }
        try {
            const app = this._shellApp(entry);
            const window = focus && app ? this._frontWindow(app) : null;
            if (window)
                app.activate_window(window, global.get_current_time());
            else if (app)
                app.activate();
            else
                entry.info.launch([], null);
            this._island.hideVoice();
            if (focus)
                this._island.notice({icon: entry.info.get_icon(), title: entry.name, subtitle: 'Focused', duration: 1400});
        } catch (e) {
            this._fail(`Could not open ${entry.name}: ${e.message}`);
        }
    }

    _openUri(uri) {
        let target = String(uri ?? '').trim();
        try {
            if (target.startsWith('~/'))
                target = Gio.File.new_for_path(GLib.build_filenamev([GLib.get_home_dir(), target.slice(2)])).get_uri();
            else if (target.startsWith('/'))
                target = Gio.File.new_for_path(target).get_uri();
            else if (!/^[a-z][a-z0-9+.-]*:/i.test(target))
                target = `https://${target.replace(/^\/\//, '')}`;
            Gio.AppInfo.launch_default_for_uri(target, null);
            this._island.hideVoice();
            this._show('done', 'Opening…');
            this._hideSoon(1400);
        } catch (e) {
            this._fail(`Could not open ${uri}: ${e.message}`);
        }
    }

    _quitAction(entry) {
        const info = entry.info;
        if (!info?.list_actions)
            return null;
        for (const action of info.list_actions()) {
            const label = info.get_action_name?.(action) ?? action;
            if (/quit|exit|close|stop/i.test(`${action} ${label}`))
                return {info, action};
        }
        return null;
    }

    _closeApp(query, quit) {
        const entry = this._findApp(query);
        if (!entry) {
            this._fail(`No app called ${query}`);
            return;
        }
        const app = this._runningApps().get(entry.id);
        const windows = app?.get_windows() ?? [];
        const pids = entry.pwa ? [] : (app?.get_pids?.() ?? []);
        if (!windows.length && !pids.length) {
            this._fail(`${entry.name} isn't running`);
            return;
        }

        if (quit && !entry.pwa) {
            const helper = this._quitAction(entry);
            if (helper) {
                try {
                    helper.info.launch_action(helper.action, null);
                    this._notifyApp(entry, 'Quitting');
                    return;
                } catch (e) {
                    console.debug(`Justt Island: ${entry.name} quit action failed: ${e.message}`);
                }
            }
        }

        if (!windows.length) {
            this._fail(`${entry.name} is running in the background`);
            return;
        }
        const now = global.get_current_time();
        for (const window of windows)
            window.delete(now);
        this._notifyApp(entry, quit ? 'Quitting' : 'Closed');
    }

    _notifyApp(entry, title) {
        this._island.notice({icon: entry.info.get_icon(), title, subtitle: entry.name, duration: 1600});
    }

    _initialize() {
        const wanted = [
            ['zen-browser.desktop', 'Zen Browser'],
            ['telegram-desktop_telegram-desktop.desktop', 'Telegram'],
            ['ai.opencode.desktop.desktop', 'OpenCode'],
        ];
        const entries = this._appEntries();
        const running = this._runningApps();
        const started = [];
        const failed = [];
        for (const [id, name] of wanted) {
            const entry = entries.find(app => app.id === id) ??
                entries.find(app => app.name.toLowerCase() === name.toLowerCase());
            if (!entry) {
                failed.push(name);
                continue;
            }
            try {
                const app = this._shellApp(entry, running);
                const window = app ? this._frontWindow(app) : null;
                if (window)
                    app.activate_window(window, global.get_current_time());
                else if (app)
                    app.activate();
                else
                    entry.info.launch([], null);
                started.push(entry.name);
            } catch (e) {
                console.debug(`Justt Island: could not start ${name}: ${e.message}`);
                failed.push(name);
            }
        }
        this._island.hideVoice();
        const subtitle = [started.join(' · '), failed.length ? `missing: ${failed.join(', ')}` : '']
            .filter(Boolean).join(' — ');
        this._island.notice({
            icon: failed.length ? 'dialog-warning-symbolic' : 'system-run-symbolic',
            title: failed.length ? 'Initialized with errors' : 'Initialized',
            subtitle,
            duration: 2600,
        });
    }

    _youtubeSearch(query) {
        const q = String(query ?? '').trim();
        if (!q) {
            this._fail('What should I search for?');
            return;
        }
        const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`;
        const entry = this._findApp('YouTube');
        if (entry?.pwa && this._launchPwaSearch(entry.commandline, url)) {
            this._show('done', `YouTube · ${q}`);
            this._hideSoon(2200);
            return;
        }
        try {
            Gio.AppInfo.launch_default_for_uri(url, null);
            this._show('done', `YouTube · ${q}`);
            this._hideSoon(2200);
        } catch (e) {
            this._fail(`Could not search YouTube: ${e.message}`);
        }
    }

    // The PWA desktop entry has a Search shortcut that launches with
    // --app-launch-url-for-shortcuts-menu-item; reusing it opens the query in
    // the app window instead of a browser tab.
    _launchPwaSearch(commandline, url) {
        if (!commandline)
            return false;
        try {
            const [ok, argv] = GLib.shell_parse_argv(commandline);
            if (!ok || !argv.length)
                return false;
            const args = argv
                .filter(arg => !arg.startsWith('--app-launch-url-for-shortcuts-menu-item='))
                .filter(arg => !/^%[fFuUdDnNickvm]$/.test(arg));
            args.push(`--app-launch-url-for-shortcuts-menu-item=${url}`);
            Gio.Subprocess.new(args, Gio.SubprocessFlags.NONE);
            return true;
        } catch (e) {
            console.debug(`Justt Island: could not launch the YouTube app: ${e.message}`);
            return false;
        }
    }

    _timer(minutes) {
        const label = minutes >= 60
            ? `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`
            : `${minutes} min`;
        this._island.timer.countdown(minutes);
        this._island.hideVoice();
        this._island.notice({icon: 'alarm-symbolic', title: 'Timer started', subtitle: label, duration: 1800});
    }

    _dnd(on) {
        const desktop = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
        desktop.set_boolean('show-banners', !on);
        this._show('done', on ? 'Do Not Disturb on' : 'Do Not Disturb off');
        this._hideSoon(1400);
    }

    _lock() {
        this._island.hideVoice();
        Gio.DBus.session.call('org.gnome.ScreenSaver', '/org/gnome/ScreenSaver', 'org.gnome.ScreenSaver',
            'Lock', null, new GLib.VariantType('()'), Gio.DBusCallFlags.NONE, 3000, null, null);
    }

    _workout() {
        this._island.hideVoice();
        const hevy = this._service('HevyService');
        if (!hevy || hevy.status === 'off' || hevy.status === 'nokey') {
            this._island.notice({icon: 'emblem-favorite-symbolic', title: 'Hevy is not set up',
                subtitle: 'Add your API key in Preferences → Hevy', color: '#ff375f', duration: 2600});
        } else {
            const today = hevy.today();
            const title = today.routine ? `Today · ${today.routine.title}`
                : today.rest ? 'Rest day' : 'No routine planned';
            const subtitle = today.routine ? `${today.routine.exercises?.length ?? 0} exercises` : 'Fitness';
            this._island.notice({icon: 'emblem-favorite-symbolic', title, subtitle, color: '#ff375f', duration: 2400});
        }
        this._island.openPage('fitness');
    }

    // ---- island feedback ---------------------------------------------------

    _show(state, text) {
        if (!this._settings?.get_boolean('voice-enabled'))
            return;
        this._clearHide();
        this._island.showVoice(state, text ?? '');
    }

    _heard(text, prefix = 'I heard') {
        this._show('heard', `${prefix}: ${text}`);
        this._hideSoon(2800);
    }

    _fail(message) {
        this._show('error', message);
        this._hideSoon(3200);
    }

    // Lower the music while the microphone is open, then put it back.
    // Player volume is preferred: spoken "volume up/down" changes the sink and
    // is therefore never undone by the restore. Players without a usable
    // MPRIS volume fall back to ducking the system sink.
    _duckMedia() {
        const media = this._service('MediaService');
        const player = media?.player;
        if (!player?.playing)
            return;
        const volume = player.volume;
        if (volume === null) {
            this._duckSink(`${player.identity} has no MPRIS volume`);
            return;
        }
        if (volume <= 0.21)
            return;
        this._restoreMedia();
        this._duck = {player, volume};
        player.setVolume(0.2, ok => {
            if (ok) {
                console.debug(`Justt Island: ducked ${player.identity} ${volume.toFixed(2)} -> 0.20`);
                return;
            }
            this._duck = null;
            if (this._state === 'listening')
                this._duckSink(`${player.identity} refused MPRIS volume`);
        });
        this._armDuckTimer();
    }

    _duckSink(reason) {
        console.debug(`Justt Island: ducking system volume (${reason})`);
        this._wpctl(['get-volume', '@DEFAULT_AUDIO_SINK@'], out => {
            if (this._state !== 'listening' || this._sink)
                return;
            const volume = Number(out.match(/Volume:\s*([\d.]+)/)?.[1] ?? 0);
            if (volume <= 0.21)
                return;
            this._sink = {volume, ducked: 0.2};
            this._sinkDirty = false;
            this._wpctl(['set-volume', '@DEFAULT_AUDIO_SINK@', '20%']);
            this._armDuckTimer();
        });
    }

    _armDuckTimer() {
        if (this._duckTimer)
            return;
        this._duckTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 35, () => {
            this._duckTimer = 0;
            this._restoreMedia();
            return GLib.SOURCE_REMOVE;
        });
    }

    _restoreMedia() {
        if (this._duckTimer) {
            GLib.source_remove(this._duckTimer);
            this._duckTimer = 0;
        }
        const duck = this._duck;
        this._duck = null;
        if (duck) {
            duck.player?.setVolume(duck.volume);
            console.debug(`Justt Island: restored ${duck.player?.identity ?? 'player'} to ${duck.volume.toFixed(2)}`);
        }
        const sink = this._sink;
        this._sink = null;
        if (sink) {
            if (this._sinkDirty) {
                // A spoken volume command set an explicit level while the sink
                // was ducked; that level is the one the user asked for.
                this._sinkDirty = false;
                console.debug('Justt Island: keeping the spoken volume level');
                return;
            }
            this._wpctl(['get-volume', '@DEFAULT_AUDIO_SINK@'], out => {
                const current = Number(out.match(/Volume:\s*([\d.]+)/)?.[1] ?? NaN);
                // Only put the original level back if nothing moved it since.
                if (!Number.isFinite(current) || Math.abs(current - sink.ducked) > 0.02)
                    return;
                const percent = Math.round(clamp(sink.volume, 0, 1) * 100);
                this._wpctl(['set-volume', '--limit', '1.0', '@DEFAULT_AUDIO_SINK@', `${percent}%`]);
            });
        }
    }

    _hideSoon(ms) {
        this._clearHide();
        this._hideTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._hideTimer = 0;
            this._island?.hideVoice();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearHide() {
        if (this._hideTimer) {
            GLib.source_remove(this._hideTimer);
            this._hideTimer = 0;
        }
    }

    _clearRetry() {
        if (this._retryTimer) {
            GLib.source_remove(this._retryTimer);
            this._retryTimer = 0;
        }
    }
}
