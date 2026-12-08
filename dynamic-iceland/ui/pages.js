import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {timeText} from '../services/timer.js';

function vbox(props = {}) {
    const box = new St.BoxLayout(props);
    box.layout_manager.orientation = Clutter.Orientation.VERTICAL;
    return box;
}

const CENTER = Clutter.ActorAlign.CENTER;

// Buttons dip while pressed and spring back
export function springy(button) {
    button.set_pivot_point(0.5, 0.5);
    button.connect('notify::pressed', () => {
        const down = button.pressed;
        button.remove_transition('scale-x');
        button.remove_transition('scale-y');
        button.ease({scale_x: down ? 0.84 : 1, scale_y: down ? 0.84 : 1, duration: down ? 90 : 340,
            mode: down ? Clutter.AnimationMode.EASE_OUT_QUAD : Clutter.AnimationMode.EASE_OUT_BACK});
    });
    return button;
}

export const PAGES = [
    ['music', 'audio-x-generic-symbolic'],
    ['home', 'x-office-calendar-symbolic'],
    ['timer', 'alarm-symbolic'],
    ['fitness', 'emblem-favorite-symbolic'],
    ['controls', 'emblem-system-symbolic'],
];

// Row of page buttons across the top of every expanded page, with the battery at the right end
export class TabBar {
    constructor(island, current) {
        this.actor = new St.BoxLayout({style_class: 'iceland-tabs'});
        this._tabs = {};
        for (const [page, icon] of PAGES) {
            const b = springy(new St.Button({style_class: 'iceland-tab', can_focus: true, accessible_name: page,
                child: new St.Icon({icon_name: icon, icon_size: 14})}));
            if (page === current)
                b.add_style_class_name('iceland-tab-on');
            b.connect('clicked', () => island.showPage(page));
            this.actor.add_child(b);
            this._tabs[page] = b;
        }
        this.actor.add_child(new St.Widget({x_expand: true}));
        this._percent = new St.Label({style_class: 'iceland-tab-battery', y_align: CENTER, visible: false});
        this._icon = new St.Icon({icon_size: 16, y_align: CENTER, visible: false});
        this.actor.add_child(this._percent);
        this.actor.add_child(this._icon);
    }

    sync(enabled, hasMusic) {
        this.actor.visible = enabled;
        this._tabs.music.visible = hasMusic;
    }

    setBattery({percent, icon, charging}) {
        this._percent.text = `${percent}%`;
        this._icon.icon_name = icon;
        this._icon.style = charging ? 'color: #30d158;' : percent <= 20 ? 'color: #ff453a;' : null;
        this._percent.visible = this._icon.visible = true;
    }
}

class Page {
    constructor(island, name) {
        this.island = island;
        this.expanded = true;
        this.actor = vbox({style_class: 'iceland-page'});
        this.tabs = new TabBar(island, name);
        this.actor.add_child(this.tabs.actor);
        this._tick = 0;
        this.actor.connect('notify::mapped', () => {
            if (this.actor.mapped)
                this.refresh();
            this._syncTick();
        });
        this.actor.connect('destroy', () => {
            this._dead = true;
            this._syncTick();
        });
    }

    get interval() {
        return 0;
    }

    _syncTick() {
        const want = this.interval > 0 && !this._dead && this.actor.mapped;
        if (want && !this._tick) {
            this._tick = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this.interval, () => {
                this.refresh();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!want && this._tick) {
            GLib.source_remove(this._tick);
            this._tick = 0;
        }
    }

    padding() {
        return [8, 18, 16, 18];
    }

    restyle(colors) {
        this.accent = colors.accent;
        const pad = this.padding();
        this.fixedWidth = this.island.settings.get_int('expanded-width') - pad[1] - pad[3];
        this.actor.width = this.fixedWidth;
    }

    refresh() {
    }
}

const sameDay = (a, b) => a.toDateString() === b.toDateString();
const clock = date => GLib.DateTime.new_from_unix_local(Math.floor(date.getTime() / 1000)).format('%H:%M');

// The date, this week and what's next in the calendar
export class HomePage extends Page {
    constructor(island) {
        super(island, 'home');
        const top = new St.BoxLayout({style_class: 'iceland-home-top'});
        const left = vbox({x_expand: true, y_align: CENTER});
        this._weekday = new St.Label({style_class: 'iceland-home-weekday'});
        this._date = new St.Label({style_class: 'iceland-home-date'});
        left.add_child(this._weekday);
        left.add_child(this._date);
        this._clock = new St.Label({style_class: 'iceland-home-clock', y_align: CENTER});
        top.add_child(left);
        top.add_child(this._clock);
        this.actor.add_child(top);
        const week = new St.BoxLayout({style_class: 'iceland-week', x_expand: true});
        week.layout_manager.homogeneous = true;
        this._days = Array.from({length: 7}, () => {
            const box = vbox({x_expand: true, style_class: 'iceland-day'});
            const name = new St.Label({style_class: 'iceland-day-name', x_align: CENTER});
            const number = new St.Label({style_class: 'iceland-day-number', x_align: CENTER});
            const dot = new St.Widget({style_class: 'iceland-day-dot', x_align: CENTER});
            [name, number, dot].forEach(a => box.add_child(a));
            week.add_child(box);
            return {name, number, dot};
        });
        this.actor.add_child(week);
        this._events = vbox({style_class: 'iceland-events'});
        this.actor.add_child(this._events);
    }

    get interval() {
        return 5000;
    }

    refresh() {
        const today = new Date();
        const now = GLib.DateTime.new_now_local();
        this._weekday.text = now.format('%A');
        this._date.text = now.format('%e %B').trim();
        this._clock.text = now.format('%H:%M');
        this._days.forEach((d, i) => {
            const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i - 3);
            const next = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
            d.name.text = GLib.DateTime.new_from_unix_local(Math.floor(day.getTime() / 1000) + 43200).format('%a').slice(0, 2);
            d.number.text = String(day.getDate());
            d.number[sameDay(day, today) ? 'add_style_class_name' : 'remove_style_class_name']('iceland-today');
            d.dot.opacity = this.island.agenda.between(day, next).length ? 255 : 0;
        });
        this._syncEvents(today);
    }

    _syncEvents(today) {
        const list = this.island.agenda.upcoming(3);
        const rows = list.map(e => {
            const day = sameDay(e.date, today) || e.date < today ? '' : `${e.date.toLocaleDateString(undefined, {weekday: 'short'})} `;
            const allDay = e.end - e.date >= 86400000;
            return [allDay ? `${day}All day` : `${day}${clock(e.date)} – ${clock(e.end)}`, e.summary || 'Event'];
        });
        const key = JSON.stringify(rows);
        if (key === this._key)
            return;
        this._key = key;
        this._events.destroy_all_children();
        if (!rows.length)
            this._events.add_child(new St.Label({text: 'Nothing coming up', style_class: 'iceland-event-none', x_align: CENTER, x_expand: true}));
        for (const [when, title] of rows) {
            const row = new St.BoxLayout({style_class: 'iceland-event'});
            const label = new St.Label({text: title, style_class: 'iceland-event-title', x_expand: true, y_align: CENTER});
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            row.add_child(new St.Widget({style_class: 'iceland-event-bar'}));
            row.add_child(label);
            row.add_child(new St.Label({text: when, style_class: 'iceland-event-time', y_align: CENTER}));
            this._events.add_child(row);
        }
        this.island.relayout();
    }
}

// Countdown and stopwatch
export class TimerPage extends Page {
    constructor(island) {
        super(island, 'timer');
        this._time = new St.Label({style_class: 'iceland-timer-time', x_align: CENTER});
        this.actor.add_child(this._time);
        const track = this._track = new St.Widget({style_class: 'iceland-timer-track', x_expand: true});
        this._fill = new St.Widget({style_class: 'iceland-timer-fill'});
        track.add_child(this._fill);
        this.actor.add_child(track);
        this._presets = new St.BoxLayout({style_class: 'iceland-pills', x_align: CENTER});
        this._running = new St.BoxLayout({style_class: 'iceland-pills', x_align: CENTER});
        const pill = (box, label, cls, cb) => {
            const b = springy(new St.Button({label, style_class: `iceland-pill ${cls}`, can_focus: true}));
            b.connect('clicked', cb);
            box.add_child(b);
            return b;
        };
        for (const m of [1, 5, 10, 15, 25, 60])
            pill(this._presets, `${m}m`, '', () => island.timer.countdown(m));
        pill(this._presets, 'Stopwatch', 'iceland-pill-orange', () => island.timer.stopwatch());
        this._cancel = pill(this._running, 'Cancel', '', () => island.timer.cancel());
        this._plus = pill(this._running, '+1 min', '', () => island.timer.addMinute());
        this._toggle = pill(this._running, 'Pause', 'iceland-pill-orange', () => island.timer.toggle());
        this.actor.add_child(this._presets);
        this.actor.add_child(this._running);
        island.timer.connect('changed', () => {
            if (this.actor.mapped)
                this.refresh();
        });
    }

    refresh() {
        const t = this.island.timer;
        const kind = t.kind;
        this._time.text = !kind ? 'Timer' : kind === 'timer' ? timeText(t.value) : timeText(Math.max(0, t.value - 999));
        this._time.style = kind ? 'color: #ff9f0a;' : null;
        this._track.visible = kind === 'timer';
        const width = Math.round((this.fixedWidth ?? 0) * Math.min(1, t.fraction));
        this._fill.remove_all_transitions();
        this._fill.ease({width, duration: t.running ? 900 : 0, mode: Clutter.AnimationMode.LINEAR});
        this._fill.height = 5;
        this._presets.visible = !kind;
        this._running.visible = !!kind;
        this._plus.visible = kind === 'timer';
        this._cancel.label = kind === 'timer' ? 'Cancel' : 'Reset';
        this._toggle.label = t.running ? 'Pause' : 'Resume';
        const shape = `${kind}`;
        if (shape !== this._shape) {
            this._shape = shape;
            this.island.relayout();
        }
    }
}

// Ring with an icon in the middle and its value underneath
class Gauge {
    constructor(icon, label, rgb) {
        this._rgb = rgb;
        this._value = 0;
        this.actor = vbox({style_class: 'iceland-gauge', x_expand: true, x_align: CENTER});
        const holder = new St.Widget({layout_manager: new Clutter.BinLayout(), x_align: CENTER});
        this._area = new St.DrawingArea({width: 46, height: 46});
        this._area.connect('repaint', a => {
            const cr = a.get_context();
            const [w, h] = a.get_surface_size();
            cr.setLineWidth(w * 0.1);
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.setSourceRGBA(...this._rgb, 0.22);
            cr.arc(w / 2, h / 2, w * 0.43, 0, 2 * Math.PI);
            cr.stroke();
            cr.setSourceRGB(...this._rgb);
            cr.arc(w / 2, h / 2, w * 0.43, -Math.PI / 2, -Math.PI / 2 + 2 * Math.PI * Math.max(0.005, Math.min(1, this._value)));
            cr.stroke();
            cr.$dispose();
        });
        this._icon = new St.Icon({icon_name: icon, icon_size: 16, x_align: CENTER, y_align: CENTER});
        holder.add_child(this._area);
        holder.add_child(this._icon);
        this._label = new St.Label({style_class: 'iceland-gauge-label', x_align: CENTER, text: label});
        this._name = label;
        this.actor.add_child(holder);
        this.actor.add_child(this._label);
    }

    set(value) {
        this._value = value;
        this._label.text = `${this._name} ${Math.round(value * 100)}%`;
        this._area.queue_repaint();
    }
}

const readFile = (path, cancellable, done) => Gio.File.new_for_path(path).load_contents_async(cancellable, (f, res) => {
    try {
        done(new TextDecoder().decode(f.load_contents_finish(res)[1]));
    } catch {
        // cancelled, or not there
    }
});

// Quick switches and how hard the computer is working
export class ControlsPage extends Page {
    constructor(island) {
        super(island, 'controls');
        this._cancellable = new Gio.Cancellable();
        this._interface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._notifications = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
        this._color = new Gio.Settings({schema_id: 'org.gnome.settings-daemon.plugins.color'});
        this._awake = 0;
        const row = new St.BoxLayout({style_class: 'iceland-switches', x_expand: true});
        row.layout_manager.homogeneous = true;
        this._switches = [];
        const add = (icon, label, color, get, set) => {
            const box = vbox({style_class: 'iceland-switch', x_expand: true, x_align: CENTER});
            const b = springy(new St.Button({style_class: 'iceland-switch-button', toggle_mode: false, can_focus: true,
                x_align: CENTER, accessible_name: label, child: new St.Icon({icon_name: icon, icon_size: 18})}));
            b.connect('clicked', () => {
                set(!get());
                this._syncSwitches();
            });
            box.add_child(b);
            box.add_child(new St.Label({text: label, style_class: 'iceland-gauge-label', x_align: CENTER}));
            row.add_child(box);
            this._switches.push({b, get, color});
        };
        add('weather-clear-night-symbolic', 'Focus', '#5e5ce6', () => !this._notifications.get_boolean('show-banners'),
            on => this._notifications.set_boolean('show-banners', !on));
        add('dark-mode-symbolic', 'Dark', '#0a84ff', () => this._interface.get_string('color-scheme') === 'prefer-dark',
            on => this._interface.set_string('color-scheme', on ? 'prefer-dark' : 'default'));
        add('night-light-symbolic', 'Night Light', '#ff9f0a', () => this._color.get_boolean('night-light-enabled'),
            on => this._color.set_boolean('night-light-enabled', on));
        add('view-reveal-symbolic', 'Stay Awake', '#30d158', () => this._awake !== 0, on => this._keepAwake(on));
        this.actor.add_child(row);
        const gauges = new St.BoxLayout({style_class: 'iceland-gauges', x_expand: true});
        gauges.layout_manager.homogeneous = true;
        this._cpu = new Gauge('computer-symbolic', 'CPU', [0.04, 0.52, 1]);
        this._mem = new Gauge('view-grid-symbolic', 'Memory', [0.75, 0.35, 0.95]);
        this._bat = new Gauge('battery-symbolic', 'Battery', [0.19, 0.82, 0.35]);
        this._bat.actor.hide();
        [this._cpu, this._mem, this._bat].forEach(x => gauges.add_child(x.actor));
        this.actor.add_child(gauges);
        this.actor.connect('destroy', () => {
            this._cancellable.cancel();
            this._keepAwake(false);
        });
    }

    get interval() {
        return 2000;
    }

    setBattery({percent}) {
        this._bat.actor.show();
        this._bat.set(percent / 100);
    }

    _syncSwitches() {
        for (const {b, get, color} of this._switches)
            b.style = get() ? `background-color: ${color};` : null;
    }

    refresh() {
        this._syncSwitches();
        readFile('/proc/stat', this._cancellable, text => {
            const v = text.split('\n', 1)[0].trim().split(/\s+/).slice(1, 9).map(Number);
            const idle = v[3] + v[4], total = v.reduce((a, b) => a + b, 0);
            if (this._last && total > this._last.total)
                this._cpu.set(1 - (idle - this._last.idle) / (total - this._last.total));
            this._last = {idle, total};
        });
        readFile('/proc/meminfo', this._cancellable, text => {
            const get = k => Number(text.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm'))?.[1] ?? 0);
            if (get('MemTotal'))
                this._mem.set(1 - get('MemAvailable') / get('MemTotal'));
        });
    }

    // Asks the session not to go idle, until it's switched off
    _keepAwake(on) {
        const call = (method, args, done) => Gio.DBus.session.call('org.gnome.SessionManager', '/org/gnome/SessionManager',
            'org.gnome.SessionManager', method, args, null, Gio.DBusCallFlags.NONE, -1, null, (c, res) => {
                try {
                    done?.(c.call_finish(res));
                } catch (e) {
                    console.debug(`Dynamic iceLand: ${e.message}`);
                    if (method === 'Inhibit')
                        this._awake = 0;
                }
            });
        const release = cookie => call('Uninhibit', new GLib.Variant('(u)', [cookie]));
        if (on && !this._awake) {
            this._awake = -1;
            const token = this._token = {};
            call('Inhibit', new GLib.Variant('(susu)', ['dynamic-iceland', 0, 'Stay Awake', 8]), reply => {
                const [cookie] = reply.deepUnpack();
                // switched off again before the answer came
                if (this._token === token)
                    this._awake = cookie;
                else
                    release(cookie);
            });
        } else if (!on && this._awake) {
            this._token = null;
            if (this._awake > 0)
                release(this._awake);
            this._awake = 0;
        }
    }
}

// Hevy: today's plan, this week's training load and body measurements
export class FitnessPage extends Page {
    constructor(island) {
        super(island, 'fitness');
        this._svc = null;
        this._recentKey = '';

        const head = new St.BoxLayout({style_class: 'iceland-fitness-head'});
        const titles = vbox({x_expand: true});
        this._title = new St.Label({text: 'Training', style_class: 'iceland-fitness-title'});
        this._sub = new St.Label({style_class: 'iceland-fitness-sub'});
        titles.add_child(this._title);
        titles.add_child(this._sub);
        head.add_child(titles);
        const refresh = new St.Button({style_class: 'iceland-fitness-icon', can_focus: true, accessible_name: 'Refresh',
            child: new St.Icon({icon_name: 'view-refresh-symbolic', icon_size: 14})});
        refresh.connect('clicked', () => this.island.hevy?.refresh());
        head.add_child(refresh);
        this.actor.add_child(head);

        this._plan = new St.BoxLayout({style_class: 'iceland-fitness-card'});
        this._plan.add_child(new St.Icon({icon_name: 'emblem-favorite-symbolic', icon_size: 18, y_align: CENTER}));
        const planText = vbox({x_expand: true});
        this._planTitle = new St.Label({style_class: 'iceland-fitness-plan'});
        this._planSub = new St.Label({style_class: 'iceland-fitness-sub'});
        planText.add_child(this._planTitle);
        planText.add_child(this._planSub);
        this._plan.add_child(planText);
        this.actor.add_child(this._plan);

        this._stats = new St.BoxLayout({style_class: 'iceland-fitness-stats'});
        this._statValues = {};
        for (const [key, label] of [['sessions', 'Sessions'], ['sets', 'Sets'], ['volume', 'Volume']]) {
            const box = vbox({x_expand: true, style_class: 'iceland-fitness-stat'});
            const value = new St.Label({style_class: 'iceland-fitness-value', x_align: CENTER});
            box.add_child(value);
            box.add_child(new St.Label({text: label, style_class: 'iceland-fitness-label', x_align: CENTER}));
            this._stats.add_child(box);
            this._statValues[key] = value;
        }
        this.actor.add_child(this._stats);

        this._bodyText = new St.Label({style_class: 'iceland-fitness-body', x_expand: true, y_align: CENTER});
        this._bodyRow = new St.BoxLayout({style_class: 'iceland-fitness-card'});
        this._bodyRow.add_child(new St.Icon({icon_name: 'utilities-system-monitor-symbolic', icon_size: 16, y_align: CENTER}));
        this._bodyRow.add_child(this._bodyText);
        this.actor.add_child(this._bodyRow);

        this._recent = vbox({style_class: 'iceland-fitness-recent'});
        this.actor.add_child(this._recent);

        this._note = new St.Label({style_class: 'iceland-fitness-empty', x_align: CENTER, x_expand: true});
        this.actor.add_child(this._note);

        this._actions = new St.BoxLayout({style_class: 'iceland-fitness-actions'});
        this._actions.add_child(this._action('Refresh', () => this.island.hevy?.refresh()));
        this._actions.add_child(this._action('Open Hevy', () => Gio.AppInfo.launch_default_for_uri('https://hevy.com', null)));
        this._actions.add_child(this._action('Preferences', () => this.island.openPrefs()));
        this.actor.add_child(this._actions);

        this.actor.connect('destroy', () => this._svc?.disconnectObject(this));
    }

    get interval() {
        return 30000;
    }

    _action(text, onClick) {
        const button = new St.Button({style_class: 'iceland-fitness-action', can_focus: true,
            child: new St.Label({text})});
        button.connect('clicked', onClick);
        return button;
    }

    refresh() {
        const svc = this.island.hevy ?? null;
        if (svc !== this._svc) {
            this._svc?.disconnectObject(this);
            this._svc = svc;
            svc?.connectObject('changed', () => this.refresh(), this);
        }

        const status = svc?.status ?? 'off';
        const body = svc?.body() ?? null;
        const recent = svc?.recent(2) ?? [];
        const hasData = recent.length > 0 || !!body;
        const ready = hasData && status !== 'off' && status !== 'nokey';

        this._plan.visible = ready;
        this._stats.visible = ready;
        this._bodyRow.visible = ready && !!body;
        this._recent.visible = ready && recent.length > 0;

        let note = '';
        if (!ready) {
            if (status === 'off')
                note = 'Turn on Hevy in Preferences to see your training.';
            else if (status === 'nokey')
                note = 'Add your Hevy Pro API key in Preferences.';
            else if (status === 'auth')
                note = 'Hevy rejected the API key. Check it in Preferences.';
            else if (status === 'loading')
                note = 'Loading from Hevy…';
            else
                note = svc?.error ? `Hevy: ${svc.error}` : 'Could not reach Hevy.';
        } else if (status === 'error') {
            note = svc?.error ? `${svc.error} — showing saved data` : 'Offline — showing saved data';
        } else if (status === 'auth') {
            note = 'API key rejected — showing saved data';
        }
        this._note.text = note;
        this._note.visible = !!note;

        this._title.text = 'Training';
        this._sub.text = this._subtitle(svc, status);
        if (ready) {
            this._syncPlan(svc);
            this._syncStats(svc);
            this._syncBody(svc, body);
            this._syncRecent(svc, recent);
        }
        this.island.relayout();
    }

    _subtitle(svc, status) {
        const weekday = GLib.DateTime.new_now_local().format('%A');
        if (!svc || !svc.updated)
            return weekday;
        const minutes = Math.max(0, Math.round(Date.now() / 1000 - svc.updated) / 60);
        const ago = minutes < 1 ? 'just now' : minutes < 60 ? `${Math.round(minutes)} min ago` : `${Math.round(minutes / 60)} h ago`;
        return `${weekday} · updated ${ago}${status === 'loading' ? ' · refreshing' : ''}`;
    }

    _syncPlan(svc) {
        const today = svc.today();
        if (today.routine) {
            this._planTitle.text = `Today · ${today.routine.title}`;
            const count = today.routine.exercises?.length ?? 0;
            this._planSub.text = count ? `${count} exercises planned` : 'Routine planned';
            return;
        }
        this._planTitle.text = today.rest ? 'Rest day' : 'No routine planned';
        this._planSub.text = today.rest ? 'Nothing scheduled for today' : 'Pick one in Preferences → Hevy';
    }

    _syncStats(svc) {
        const week = svc.week();
        this._statValues.sessions.text = String(week.sessions);
        this._statValues.sets.text = String(week.sets);
        this._statValues.volume.text = svc.formatVolume(week.volume);
    }

    _syncBody(svc, body) {
        if (!body) {
            this._bodyRow.visible = false;
            return;
        }
        const parts = [];
        if (body.weight)
            parts.push(svc.formatWeight(body.weight));
        if (body.delta !== null && body.delta !== undefined) {
            const delta = svc.formatWeight(Math.abs(body.delta)).replace(` ${svc.units}`, '');
            parts.push(`${body.delta > 0 ? '+' : '−'}${delta} ${svc.units} / 30d`);
        }
        if (body.fat)
            parts.push(`${body.fat.toFixed(1)}% fat`);
        this._bodyText.text = parts.join(' · ') || 'No measurements yet';
    }

    _syncRecent(svc, recent) {
        const key = JSON.stringify(recent.map(w => [w.id, w.updated_at]));
        if (key === this._recentKey)
            return;
        this._recentKey = key;
        this._recent.destroy_all_children();
        for (const workout of recent) {
            const stats = svc.workoutStats(workout);
            const row = new St.BoxLayout({style_class: 'iceland-fitness-row'});
            const title = new St.Label({text: workout.title || 'Workout', style_class: 'iceland-fitness-row-title',
                x_expand: true, y_align: CENTER});
            title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            const date = Date.parse(workout.start_time);
            const when = date ? GLib.DateTime.new_from_unix_local(Math.floor(date / 1000)).format('%e %b').trim() : '';
            row.add_child(title);
            row.add_child(new St.Label({text: `${when} · ${stats.sets} sets`, style_class: 'iceland-fitness-row-meta',
                y_align: CENTER}));
            this._recent.add_child(row);
        }
    }
}
