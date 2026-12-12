import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Soup from 'gi://Soup?version=3.0';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const HEVY_BASE = 'https://api.hevyapp.com';

function hevyRequest(path, key, callback) {
    const session = new Soup.Session({timeout: 15});
    const message = Soup.Message.new('GET', `${HEVY_BASE}${path}`);
    message.request_headers.append('api-key', key);
    session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, null, (sess, result) => {
        let status = 0;
        let text = '';
        try {
            status = message.get_status();
            text = new TextDecoder().decode(sess.send_and_read_finish(result).get_data());
        } catch (error) {
            text = error.message;
        }
        callback(status, text);
    });
}

const HEVY_DAYS = [['1', 'Monday'], ['2', 'Tuesday'], ['3', 'Wednesday'], ['4', 'Thursday'],
    ['5', 'Friday'], ['6', 'Saturday'], ['7', 'Sunday']];

const ACTIONS = [['play-pause', 'Play / pause'], ['next', 'Next track'], ['previous', 'Previous track'],
    ['open-player', 'Open the player app'], ['expand', 'Expand / collapse'], ['settings', 'Open these settings'], ['none', 'Nothing']];

// [value, label] pairs for the drop-downs
const CHOICES = {
    'right-click': ACTIONS,
    'double-click': ACTIONS,
    'lyrics-compact': [['under-title', 'Under the title, instead of the artist'], ['only', 'Instead of title and artist'], ['off', 'Off']],
    'lyrics-expanded': [['context', 'Previous, current and next line'], ['line', 'Current line'], ['off', 'Off']],
    'notification-style': [['card', 'Card: icon, message, sender'], ['pill', 'Small pill']],
    'notification-icon': [['app', 'App icon'], ['sender', 'Sender picture, when there is one']],
    'expand-on': [['hover', 'Hover'], ['click', 'Click']],
    'click-action': ACTIONS,
    'middle-click': ACTIONS,
    'scroll-action': [['volume', 'Change volume'], ['track', 'Change track'], ['none', 'Nothing']],
    'visualizer-source': [['cava', 'Real audio (cava)'], ['simulated', 'Simulated'], ['off', 'Off']],
    'visualizer-style': [['bars', 'Bars'], ['wave', 'Wave'], ['dots', 'Dots'], ['mirror', 'Mirror'], ['pulse', 'Pulse']],
    'art-shape': [['rounded', 'Rounded'], ['circle', 'Circle'], ['square', 'Square']],
    'art-border': [['none', 'None'], ['subtle', 'Subtle'], ['accent', 'Accent colour']],
    'idle-content': [['empty', 'Nothing'], ['clock', 'Clock'], ['date', 'Date and time']],
    'hevy-units': [['kg', 'Kilograms'], ['lb', 'Pounds']],
};

const PRESETS = {
    'Justt Island': {'attach-to-top': false, 'notch-ears': false, 'top-offset': 10, 'compact-art-size': 28,
        'idle-width': 185, 'compact-min-width': 172, 'compact-show-title': false, 'compact-show-artist': false,
        'lyrics-compact': 'off', 'expanded-width': 400, 'expanded-art-size': 84, 'expanded-radius': 34,
        'background-color': '#000000', 'background-from-art': false, 'background-opacity': 100, 'outline': false,
        'animation-speed': 115, 'bounciness': 55, 'hover-scale': 0, 'hover-open-delay': 90, 'hide-gnome-banners': true},
    'Mac notch': {'attach-to-top': true, 'notch-ears': true, 'top-offset': 0, 'compact-art-size': 24, 'idle-width': 185,
        'compact-min-width': 265, 'compact-show-title': false, 'compact-show-artist': false, 'lyrics-compact': 'off',
        'expanded-width': 420, 'expanded-art-size': 84, 'expanded-radius': 26, 'background-color': '#000000',
        'background-from-art': false, 'background-opacity': 100, 'outline': false},
    'Floating pill': {'attach-to-top': false, 'top-offset': 8, 'compact-art-size': 28, 'idle-width': 126,
        'compact-min-width': 0, 'compact-show-title': true, 'compact-show-artist': true, 'lyrics-compact': 'under-title',
        'expanded-width': 371, 'expanded-art-size': 72, 'expanded-radius': 44, 'background-color': '#000000',
        'background-from-art': false, 'background-opacity': 100, 'outline': false},
};

export default class JusttIslandPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const s = this.getSettings();
        window._settings = s;
        window.search_enabled = true;
        window.set_default_size(700, 820);
        const b = new Builder(s);

        // Look
        let page = b.page(window, 'Look', 'applications-graphics-symbolic');
        let g = b.group(page, 'Colours', 'Like the macOS island: black and opaque. Only the accent follows the cover');
        g.add(b.color('text-color', 'Text and icons'));
        g.add(b.color('accent-color', 'Accent', 'Visualizer, seek bar, shuffle and repeat'));
        g.add(b.toggle('accent-from-art', 'Accent from cover', 'Picks the most vivid colour of the album art'));
        g.add(b.toggle('hud-use-accent', 'Accent-coloured volume bar'));
        g = b.group(page, 'Shape and size');
        g.add(b.spin('compact-art-size', 'Resting height', 'Cover size in px, the island is a little taller', 16, 48, 1));
        g.add(b.spin('compact-text-width', 'Resting title width', 'px', 40, 600, 10));
        g.add(b.spin('compact-min-width', 'Resting minimum width', '0 fits the content', 0, 800, 10));
        g.add(b.spin('expanded-width', 'Expanded width', 'px', 280, 900, 10));
        g.add(b.spin('expanded-art-size', 'Expanded cover size', 'px', 40, 160, 2));
        g.add(b.spin('expanded-radius', 'Expanded corner radius', 'px', 0, 80, 1));
        g.add(b.spin('notice-text-width', 'Pop-up text width', 'Notifications, Bluetooth…', 80, 600, 10));
        g = b.group(page, 'Cover art');
        g.add(b.choice('art-shape', 'Expanded shape'));
        g.add(b.choice('art-border', 'Frame'));
        g.add(b.toggle('art-spin', 'Spin like a vinyl', 'Turns while music plays'));

        g = b.group(page, 'Preset', 'Sets size, shape and content together; everything stays adjustable');
        for (const [title, values] of Object.entries(PRESETS)) {
            const row = new Adw.ButtonRow({title});
            row.connect('activated', () => Object.entries(values).forEach(([key, v]) =>
                s.set_value(key, new GLib.Variant(typeof v === 'boolean' ? 'b' : typeof v === 'number' ? 'i' : 's', v))));
            g.add(row);
        }

        // Placement
        page = b.page(window, 'Placement', 'view-grid-symbolic');
        g = b.group(page, 'Position', 'The island sits at the top centre of the main screen');
        g.add(b.spin('top-offset', 'Distance from top', 'px', 0, 300, 1));
        g.add(b.spin('horizontal-offset', 'Horizontal shift', 'px, negative moves left', -2000, 2000, 5));
        g.add(b.toggle('attach-to-top', 'Notch style', 'Hangs from the top edge with square top corners'));
        g.add(b.toggle('notch-ears', 'Notch corners', 'Curves into the top edge, in notch style'));
        g.add(b.toggle('hide-in-fullscreen', 'Hide in fullscreen', 'Volume and brightness still show'));
        g = b.group(page, 'When nothing is happening');
        g.add(b.toggle('always-show', 'Always show the island'));
        g.add(b.choice('idle-content', 'Show'));
        g.add(b.spin('idle-width', 'Idle width', 'px', 30, 600, 5));
        g = b.group(page, 'Side bubble');
        g.add(b.toggle('show-bubble', 'Show side bubble', 'Recording, downloads and file copies split off into their own little bubble'));

        // Music
        page = b.page(window, 'Music', 'audio-x-generic-symbolic');
        g = b.group(page, 'Resting island');
        g.add(b.toggle('compact-show-art', 'Cover art'));
        g.add(b.toggle('compact-show-title', 'Title'));
        g.add(b.toggle('compact-show-artist', 'Artist', 'Under the title'));
        g.add(b.toggle('compact-show-visualizer', 'Visualizer'));
        g.add(b.toggle('show-clock-island', 'Clock island while playing', 'A separate little pill with the time beside the island'));
        g.add(b.toggle('show-pause-icon', 'Pause sign when paused', 'In place of the visualizer, resting and expanded'));
        g.add(b.toggle('scroll-titles', 'Scroll long titles', 'Otherwise they end with …'));
        g = b.group(page, 'Expanded island');
        g.add(b.toggle('expanded-show-source', 'App name and icon'));
        g.add(b.toggle('expanded-show-visualizer', 'Visualizer'));
        g.add(b.toggle('show-seekbar', 'Seek bar', 'Click or drag to jump'));
        g.add(b.toggle('show-shuffle-repeat', 'Shuffle and repeat', 'For players that support them'));
        g = b.group(page, 'Visualizer', GLib.find_program_in_path('cava') ? '' : 'Install the "cava" package for real audio levels');
        g.add(b.choice('visualizer-source', 'Source'));
        g.add(b.choice('visualizer-style', 'Style'));
        // Lyrics
        g = b.group(page, 'Lyrics', 'Synced lyrics from an .lrc file next to the song, your lyrics folder, or lrclib.net');
        g.add(b.toggle('lyrics-enabled', 'Show lyrics'));
        g.add(b.choice('lyrics-compact', 'Resting island'));
        g.add(b.choice('lyrics-expanded', 'Expanded island'));
        g.add(b.toggle('lyrics-accent', 'Highlight current line', 'In the accent colour'));
        g.add(b.toggle('lyrics-fade', 'Fade in new lines'));
        g.add(b.spin('lyrics-fade-duration', 'Fade duration', 'ms', 0, 2000, 25));
        g.add(b.spin('lyrics-offset', 'Timing offset', 'ms, positive shows lines earlier', -10000, 10000, 100));
        g.add(b.spin('lyrics-extra-width', 'Extra lyrics width', 'px added to the resting title width', 0, 400, 10));
        g.add(b.toggle('lyrics-online', 'Look up online', 'Sends the song title, artist and album to lrclib.net'));
        g.add(b.text('lyrics-folder', 'Lyrics folder'));
        const clear = new Adw.ButtonRow({title: 'Clear saved lyrics'});
        clear.connect('activated', () => {
            const dir = Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_cache_dir(), 'justt-island', 'lyrics']));
            try {
                const e = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
                let info;
                while ((info = e.next_file(null)))
                    dir.get_child(info.get_name()).delete(null);
            } catch {
                // nothing saved yet
            }
            s.set_int('lyrics-cache-revision', (s.get_int('lyrics-cache-revision') + 1) % 2147483647);
        });
        g.add(clear);
        g = b.group(page, 'Players');
        g.add(b.list('ignored-players', 'Ignore players', 'Comma separated, e.g. firefox, chromium'));

        // Behaviour
        page = b.page(window, 'Behaviour', 'input-mouse-symbolic');
        g = b.group(page, 'Expanding');
        g.add(b.choice('expand-on', 'Expand on'));
        g.add(b.spin('hover-open-delay', 'Hover delay', 'ms before expanding', 0, 3000, 10));
        g.add(b.spin('hover-close-delay', 'Close delay', 'ms before collapsing', 0, 5000, 10));
        g = b.group(page, 'Animation');
        g.add(b.spin('animation-speed', 'Speed', '%, 100 is normal', 25, 300, 5));
        g.add(b.spin('bounciness', 'Bounciness', '%, 0 is no overshoot', 0, 100, 5));
        g.add(b.toggle('show-pages', 'Pages', 'Calendar, timer and controls in the expanded island'));
        g.add(b.toggle('sneak-peek', 'Sneak peek', 'Title and cover drop down when the song changes'));
        g.add(b.toggle('swipe-tracks', 'Swipe for tracks', 'Two fingers sideways on the island'));
        g.add(b.toggle('bounce-on-track-change', 'Bounce when the song changes'));
        g.add(b.toggle('click-bounce', 'Bounce when clicked'));
        g.add(b.spin('hover-scale', 'Size on hover', '% bigger (+) or smaller (−) while the pointer is on the island, 0 is off', -15, 15, 1));
        g = b.group(page, 'Mouse', 'These settings also open from the Extensions app');
        g.add(b.choice('click-action', 'Left click'));
        g.add(b.choice('double-click', 'Double click', 'When set, a single click waits a moment to tell them apart'));
        g.add(b.choice('right-click', 'Right click'));
        g.add(b.choice('middle-click', 'Middle click'));
        g.add(b.choice('scroll-action', 'Scroll'));
        g.add(b.spin('volume-step', 'Volume step', '% per scroll', 1, 25, 1));

        // Hevy
        page = b.page(window, 'Hevy', 'emblem-favorite-symbolic');
        g = b.group(page, 'Account', 'Read-only: the island only reads workouts, routines and measurements.');
        g.add(b.toggle('hevy-enabled', 'Show Hevy data', 'Adds a Fitness tab and training cues'));
        g.add(b.password('hevy-api-key', 'API key'));
        const connection = new Adw.ActionRow({title: 'Connection', subtitle: 'Not tested yet'});
        const test = new Gtk.Button({label: 'Test', valign: Gtk.Align.CENTER});
        test.connect('clicked', () => {
            const key = s.get_string('hevy-api-key').trim();
            if (!key) {
                connection.subtitle = 'Add your API key first';
                return;
            }
            connection.subtitle = 'Testing…';
            hevyRequest('/v1/user/info', key, (status, text) => {
                if (status === 200) {
                    try {
                        const info = JSON.parse(text);
                        connection.subtitle = info.username ? `Connected as ${info.username}` : 'Connected';
                    } catch {
                        connection.subtitle = 'Connected';
                    }
                } else if (status === 401 || status === 403) {
                    connection.subtitle = 'Rejected — check the key (Hevy Pro required)';
                } else if (status === 0) {
                    connection.subtitle = `Network error: ${text}`;
                } else {
                    connection.subtitle = `HTTP ${status}`;
                }
            });
        });
        connection.add_suffix(test);
        g.add(connection);

        g = b.group(page, 'Fitness tab');
        g.add(b.spin('hevy-refresh-minutes', 'Refresh every', 'minutes', 2, 60, 1));
        g.add(b.choice('hevy-units', 'Units'));

        g = b.group(page, 'Weekly plan', 'Which routine the island calls today. Routines come from Hevy.');
        let plan = {};
        try {
            plan = JSON.parse(s.get_string('hevy-plan')) ?? {};
        } catch {
            plan = {};
        }
        let routines = [];
        let filling = false;
        const planRows = HEVY_DAYS.map(([day, name]) => {
            const row = new Adw.ComboRow({title: name});
            row.connect('notify::selected', () => {
                if (filling)
                    return;
                if (row.selected <= 0)
                    delete plan[day];
                else if (routines[row.selected - 1])
                    plan[day] = routines[row.selected - 1].id;
                s.set_string('hevy-plan', JSON.stringify(plan));
            });
            g.add(row);
            return {row, day};
        });
        const routinesRow = new Adw.ActionRow({title: 'Routines', subtitle: 'Add your API key to load them'});
        const reload = new Gtk.Button({label: 'Reload', valign: Gtk.Align.CENTER});
        routinesRow.add_suffix(reload);
        g.add(routinesRow);

        const fillPlan = () => {
            filling = true;
            for (const {row, day} of planRows) {
                row.model = Gtk.StringList.new(['Rest', ...routines.map(r => r.title)]);
                const index = routines.findIndex(r => r.id === plan[day]);
                row.selected = index >= 0 ? index + 1 : 0;
            }
            filling = false;
        };

        const loadRoutines = () => {
            const key = s.get_string('hevy-api-key').trim();
            if (!key) {
                routinesRow.subtitle = 'Add your API key above';
                return;
            }
            routinesRow.subtitle = 'Loading…';
            hevyRequest('/v1/routines?page=1&pageSize=10', key, (status, text) => {
                if (status !== 200) {
                    routinesRow.subtitle = status === 401 || status === 403
                        ? 'Key rejected (Hevy Pro required)'
                        : status === 0 ? `Network error: ${text}` : `HTTP ${status}`;
                    return;
                }
                try {
                    routines = JSON.parse(text).routines ?? [];
                } catch {
                    routines = [];
                }
                routinesRow.subtitle = routines.length ? `${routines.length} routines` : 'No routines found';
                fillPlan();
            });
        };
        reload.connect('clicked', loadRoutines);
        s.connect('changed::hevy-api-key', loadRoutines);
        fillPlan();
        loadRoutines();

        // Voice
        page = b.page(window, 'Voice', 'audio-input-microphone-symbolic');
        g = b.group(page, 'Offline voice control', 'Push-to-talk: Super+I starts and stops listening. Audio never leaves this computer.');
        g.add(b.toggle('voice-enabled', 'Enable voice control'));
        g.add(b.toggle('voice-show-partials', 'Show what I am hearing', 'Live transcript while you speak'));
        g.add(b.spin('voice-min-confidence', 'Minimum confidence', 'percent; below this the island repeats what it heard', 0, 100, 5));
        g.add(b.spin('voice-max-seconds', 'Listen for at most', 'seconds', 3, 30, 1));
        g.add(b.toggle('voice-wake', 'Wake word: “hey justt”',
            'Listens while the screen is unlocked; the microphone stays open and the privacy dot stays lit. Loud music can hide the phrase, so use Super+I then'));
        g.add(b.spin('voice-wake-sensitivity', 'Wake word confidence', 'percent; lower is more sensitive', 50, 100, 5));
        g.add(b.spin('voice-wake-cooldown', 'Wake word cooldown', 'seconds between wake commands', 1, 10, 1));

        const helper = new Adw.ActionRow({title: 'Voice helper', subtitle: 'Checking…'});
        const listen = new Gtk.Button({label: 'Listen', valign: Gtk.Align.CENTER});
        helper.add_suffix(listen);
        g.add(helper);
        const checkHelper = () => {
            Gio.DBus.session.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
                'NameHasOwner', new GLib.Variant('(s)', ['org.justt.Voice']), new GLib.VariantType('(b)'),
                Gio.DBusCallFlags.NONE, 2000, null, (conn, res) => {
                    try {
                        const [running] = conn.call_finish(res).deepUnpack();
                        helper.subtitle = running ? 'Running' : 'Not installed — run voice/install.sh in the extension folder';
                    } catch {
                        helper.subtitle = 'Not available';
                    }
                });
        };
        listen.connect('clicked', () => {
            Gio.DBus.session.call('org.justt.Voice', '/org/justt/Voice', 'org.justt.Voice', 'Toggle',
                null, new GLib.VariantType('(b)'), Gio.DBusCallFlags.NONE, 2000, null, () => {
                    helper.subtitle = 'Listening — say a command';
                });
        });
        checkHelper();

        g = b.group(page, 'Commands', 'Say any of these after pressing Super+I');
        for (const [title, subtitle] of [
            ['Music', 'play, pause, next, previous, play some jazz'],
            ['Volume', 'volume up, volume down, volume 40, mute'],
            ['Desktop', 'open Firefox, focus Spotify, timer 10 minutes, do not disturb'],
            ['Island', 'workout, settings, lock, help'],
        ]) {
            g.add(new Adw.ActionRow({title, subtitle}));
        }

        // Features
        page = b.page(window, 'Features', 'preferences-system-notifications-symbolic');
        g = b.group(page, 'System');
        g.add(b.toggle('show-volume', 'Volume and brightness', 'Replaces the GNOME pop-up'));
        g.add(b.toggle('show-power', 'Charger', 'Plugged in, unplugged, fully charged'));
        g.add(b.toggle('show-low-battery', 'Low battery warning'));
        g.add(b.spin('low-battery-level', 'Warn at', '%, also at 10% and 5%', 5, 50, 1));
        g.add(b.toggle('show-bluetooth', 'Bluetooth devices', 'With their battery level'));
        g.add(b.toggle('show-caps-lock', 'Caps Lock'));
        g.add(b.toggle('show-privacy', 'Privacy dots', 'Orange for the microphone, green for the camera'));
        g.add(b.toggle('show-focus', 'Do Not Disturb'));
        g.add(b.toggle('show-network', 'Network changes'));
        g.add(b.toggle('show-drives', 'USB drives'));
        g.add(b.toggle('show-unlock', 'Unlock animation'));
        g.add(b.toggle('timer-sound', 'Timer sound'));
        g.add(b.spin('calendar-reminder', 'Event reminder', 'minutes before, 0 is off', 0, 60, 1));
        g.add(b.toggle('show-recording', 'Screen recording timer', 'Click it to stop'));
        g.add(b.toggle('show-progress', 'Download, copy and compress progress'));
        g = b.group(page, 'Notifications');
        g.add(b.toggle('show-notifications', 'Preview notifications', 'Click to open; respects Do Not Disturb'));
        g.add(b.toggle('hide-gnome-banners', 'Hide GNOME banners', 'They stay in the message list, marked as seen'));
        g.add(b.choice('notification-style', 'Style'));
        g.add(b.choice('notification-icon', 'Icon'));
        g.add(b.toggle('notification-show-sender', 'Sender under the message'));
        g.add(b.toggle('notification-show-app', 'App name next to the sender'));
        g.add(b.spin('notification-lines', 'Message lines', 'Longer messages end with …', 1, 6, 1));
        g.add(b.spin('notification-width', 'Card width', 'px', 200, 800, 10));
        g.add(b.spin('notification-icon-size', 'Icon size', 'px', 16, 64, 2));
        g.add(b.toggle('notification-hold-on-hover', 'Stay while hovered'));
        g = b.group(page, 'Durations');
        g.add(b.spin('hud-duration', 'Volume / brightness', 'ms', 300, 10000, 100));
        g.add(b.spin('notice-duration', 'Charger, Bluetooth, Caps Lock', 'ms', 500, 10000, 100));
        g.add(b.spin('notification-duration', 'Notifications', 'ms', 1000, 15000, 250));
        g = b.group(page, '');
        const reset = new Adw.ButtonRow({title: 'Reset everything to defaults'});
        reset.add_css_class('destructive-action');
        reset.connect('activated', () => s.list_keys().filter(k => k !== 'lyrics-cache-revision').forEach(key => s.reset(key)));
        g.add(reset);
    }
}

class Builder {
    constructor(settings) {
        this.s = settings;
    }

    page(window, title, icon) {
        const page = new Adw.PreferencesPage({title, icon_name: icon});
        window.add(page);
        return page;
    }

    group(page, title, description = '') {
        const group = new Adw.PreferencesGroup({title, description});
        page.add(group);
        return group;
    }

    toggle(key, title, subtitle = '') {
        const row = new Adw.SwitchRow({title, subtitle});
        this.s.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    spin(key, title, subtitle, lower, upper, step) {
        const row = new Adw.SpinRow({title, subtitle,
            adjustment: new Gtk.Adjustment({lower, upper, step_increment: step, page_increment: step * 10})});
        this.s.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    choice(key, title, subtitle = '') {
        const choices = CHOICES[key];
        const index = () => Math.max(0, choices.findIndex(([v]) => v === this.s.get_string(key)));
        const row = new Adw.ComboRow({title, subtitle, model: Gtk.StringList.new(choices.map(([, l]) => l)), selected: index()});
        row.connect('notify::selected', () => {
            if (choices[row.selected][0] !== this.s.get_string(key))
                this.s.set_string(key, choices[row.selected][0]);
        });
        this.s.connect(`changed::${key}`, () => {
            if (row.selected !== index())
                row.selected = index();
        });
        return row;
    }

    text(key, title) {
        const row = new Adw.EntryRow({title, show_apply_button: true, text: this.s.get_string(key)});
        row.connect('apply', () => this.s.set_string(key, row.text.trim()));
        return row;
    }

    password(key, title) {
        const row = new Adw.PasswordEntryRow({title, show_apply_button: true});
        row.text = this.s.get_string(key);
        row.connect('apply', () => this.s.set_string(key, row.text.trim()));
        return row;
    }

    list(key, title) {
        const row = new Adw.EntryRow({title, show_apply_button: true, text: this.s.get_strv(key).join(', ')});
        row.connect('apply', () => this.s.set_strv(key, row.text.split(',').map(x => x.trim()).filter(Boolean)));
        return row;
    }

    color(key, title, subtitle = '') {
        const rgba = () => {
            const c = new Gdk.RGBA();
            c.parse(this.s.get_string(key));
            return c;
        };
        const button = new Gtk.ColorDialogButton({dialog: new Gtk.ColorDialog({with_alpha: false}), rgba: rgba(), valign: Gtk.Align.CENTER});
        button.connect('notify::rgba', () => {
            const {red, green, blue} = button.rgba;
            const hex = `#${[red, green, blue].map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`;
            if (hex !== this.s.get_string(key))
                this.s.set_string(key, hex);
        });
        this.s.connect(`changed::${key}`, () => {
            if (!button.rgba.equal(rgba()))
                button.rgba = rgba();
        });
        const undo = new Gtk.Button({icon_name: 'edit-undo-symbolic', tooltip_text: 'Default', valign: Gtk.Align.CENTER, css_classes: ['flat']});
        undo.connect('clicked', () => this.s.reset(key));
        const row = new Adw.ActionRow({title, subtitle});
        row.add_suffix(undo);
        row.add_suffix(button);
        return row;
    }
}
