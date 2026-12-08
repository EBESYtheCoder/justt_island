import GLib from 'gi://GLib';
import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';

const ORANGE = '#ff9f0a';
const now = () => GLib.get_real_time() / 1000;

// Extensions are turned off on the lock screen; what was running is picked up again afterwards
let kept = null;

export const timeText = ms => {
    const total = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(total / 3600), m = Math.floor(total / 60) % 60, s = total % 60;
    const two = n => String(n).padStart(2, '0');
    return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
};

// A countdown and a stopwatch, shown as a live activity. Times are in milliseconds.
export class Timer extends EventEmitter {
    constructor(island, settings) {
        super();
        this._island = island;
        this._settings = settings;
        // kind: null, 'timer' or 'stopwatch'. mark: when it ends (timer) or began (stopwatch), while running.
        // held: what's left (timer) or elapsed (stopwatch), while paused.
        this._s = kept ?? {kind: null, running: false, mark: 0, held: 0, total: 0};
        kept = null;
        this._tickId = 0;
    }

    start() {
        this._sync();
    }

    destroy() {
        kept = this._s.kind ? this._s : null;
        this._stopTicking();
        this.disconnectAll();
    }

    get kind() {
        return this._s.kind;
    }

    get running() {
        return this._s.running;
    }

    get value() {
        const s = this._s;
        if (!s.running)
            return s.held;
        return s.kind === 'timer' ? Math.max(0, s.mark - now()) : now() - s.mark;
    }

    get fraction() {
        return this._s.total > 0 ? this.value / this._s.total : 0;
    }

    countdown(minutes) {
        const total = minutes * 60000;
        this._s = {kind: 'timer', running: true, mark: now() + total, held: 0, total};
        this._sync();
    }

    stopwatch() {
        this._s = {kind: 'stopwatch', running: true, mark: now(), held: 0, total: 0};
        this._sync();
    }

    addMinute() {
        const s = this._s;
        if (s.kind !== 'timer')
            return;
        s.total += 60000;
        if (s.running)
            s.mark += 60000;
        else
            s.held += 60000;
        this._sync();
    }

    toggle() {
        const s = this._s;
        if (!s.kind)
            return;
        if (s.running) {
            s.held = this.value;
            s.running = false;
        } else {
            s.mark = s.kind === 'timer' ? now() + s.held : now() - s.held;
            s.running = true;
        }
        this._sync();
    }

    cancel() {
        this._s = {kind: null, running: false, mark: 0, held: 0, total: 0};
        this._sync();
    }

    _stopTicking() {
        if (this._tickId)
            GLib.source_remove(this._tickId);
        this._tickId = 0;
    }

    _sync() {
        this._publish();
        if (this.running && !this._tickId) {
            this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                if (this.kind === 'timer' && this.value <= 0) {
                    this._tickId = 0;
                    this.cancel();
                    this._ring();
                    return GLib.SOURCE_REMOVE;
                }
                this._publish();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!this.running) {
            this._stopTicking();
        }
    }

    _publish() {
        const key = `${this.kind}|${this.running}|${timeText(this.value)}`;
        if (key === this._key)
            return;
        this._key = key;
        if (!this.kind) {
            this._island.setLive('timer', null);
        } else {
            this._island.setLive('timer', {
                icon: this.kind === 'timer' ? 'alarm-symbolic' : 'preferences-system-time-symbolic',
                color: ORANGE,
                text: this.kind === 'timer' ? timeText(this.value) : timeText(Math.max(0, this.value - 999)),
                ring: this.kind === 'timer' ? this.fraction : undefined,
                ringColor: [1, 0.624, 0.039],
                pulse: !this.running,
                onClick: () => this._island.openPage('timer'),
            });
        }
        this.emit('changed');
    }

    _ring() {
        if (this._settings.get_boolean('timer-sound'))
            global.display.get_sound_player().play_from_theme('alarm-clock-elapsed', 'Timer', null);
        this._island.notice({icon: 'alarm-symbolic', title: 'Timer', subtitle: "Time's up", color: ORANGE,
            duration: 6000, important: true, shake: true});
    }
}
