import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';

const BASE = 'https://api.hevyapp.com';
const CACHE_DIR = GLib.build_filenamev([GLib.get_user_cache_dir(), 'justt-island']);
const CACHE_FILE = GLib.build_filenamev([CACHE_DIR, 'hevy.json']);
const ROUTINES_TTL = 6 * 3600;
const BODY_TTL = 6 * 3600;
const DAY_MS = 86400000;

const isoDay = (date = new Date()) => ((date.getDay() + 6) % 7) + 1;

function weekStart() {
    const now = new Date();
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    day.setDate(day.getDate() - ((day.getDay() + 6) % 7));
    return day;
}

// Hevy's public API, polled and cached. Read-only: this never writes to the account.
export class HevyService extends EventEmitter {
    constructor(island, settings) {
        super();
        this._island = island;
        this._settings = settings;
        this._session = new Soup.Session({timeout: 15});
        this._cancellable = null;
        this._timer = 0;
        this._busy = false;
        this._status = 'off'; // off · nokey · loading · ok · auth · error
        this._error = '';
        this._workouts = [];
        this._routines = [];
        this._body = [];
        this._updated = 0;
        this._fetched = {workouts: 0, routines: 0, body: 0};
        this._lastSeenId = null;
        this._revision = settings.get_int('hevy-cache-revision');

        this._readCache();
        // The Fitness page reaches the service through the island
        island.hevy = this;

        for (const key of ['hevy-enabled', 'hevy-api-key', 'hevy-refresh-minutes'])
            settings.connectObject(`changed::${key}`, () => this._start(), this);
        for (const key of ['hevy-units', 'hevy-plan', 'hevy-show-compact', 'hevy-show-idle'])
            settings.connectObject(`changed::${key}`, () => this.emit('changed'), this);
        settings.connectObject('changed::hevy-cache-revision', () => {
            this._fetched = {workouts: 0, routines: 0, body: 0};
            this._updated = 0;
            this.refresh();
        }, this);

        this._start();
    }

    destroy() {
        this._stop();
        this._settings.disconnectObject(this);
        try {
            this._session.abort();
        } catch {
            // Older libsoup without abort()
        }
        this._island.hevy = null;
    }

    // ---- what the UI asks for -------------------------------------------------

    get status() {
        return this._status;
    }

    get error() {
        return this._error;
    }

    get updated() {
        return this._updated;
    }

    get units() {
        return this._settings.get_string('hevy-units');
    }

    today() {
        const day = isoDay();
        let plan = {};
        try {
            plan = JSON.parse(this._settings.get_string('hevy-plan')) ?? {};
        } catch {
            plan = {};
        }
        const id = plan[String(day)] ?? null;
        const routine = id ? this._routines.find(r => r.id === id) ?? null : null;
        return {weekday: day, routineId: id, routine, rest: !id};
    }

    week() {
        const start = weekStart().getTime();
        const out = {sessions: 0, sets: 0, volume: 0, minutes: 0};
        for (const workout of this._workouts) {
            const time = Date.parse(workout.start_time);
            if (!time || time < start)
                continue;
            const stats = this._workoutStats(workout);
            out.sessions += 1;
            out.sets += stats.sets;
            out.volume += stats.volume;
            out.minutes += stats.minutes;
        }
        return out;
    }

    body() {
        const latest = this._body[0];
        if (!latest)
            return null;
        const time = Date.parse(latest.date);
        const ref = this._body.find(e => time - Date.parse(e.date) >= 25 * DAY_MS) ?? null;
        const delta = ref?.weight_kg && latest.weight_kg ? latest.weight_kg - ref.weight_kg : null;
        return {weight: latest.weight_kg, fat: latest.fat_percent, date: latest.date, delta};
    }

    recent(count = 3) {
        return this._workouts.slice(0, count);
    }

    workoutStats(workout) {
        return this._workoutStats(workout);
    }

    formatWeight(kg) {
        if (kg === null || kg === undefined || !isFinite(kg))
            return '—';
        return `${this._inUnits(kg).toFixed(1)} ${this.units}`;
    }

    formatVolume(kg) {
        const value = this._inUnits(kg);
        if (!isFinite(value) || value <= 0)
            return `0 ${this.units}`;
        if (value >= 1000)
            return `${(value / 1000).toFixed(1)}k ${this.units}`;
        return `${Math.round(value)} ${this.units}`;
    }

    // ---- fetching -------------------------------------------------------------

    refresh() {
        if (this._busy || !this._settings.get_boolean('hevy-enabled') || !this._key())
            return;
        this._busy = true;
        this._status = 'loading';
        this.emit('changed');

        const now = Math.floor(Date.now() / 1000);
        const jobs = [];

        jobs.push(this._fetch('/v1/workouts?page=1&pageSize=10').then(data => {
            this._workouts = (data.workouts ?? []).slice()
                .sort((a, b) => (b.start_time ?? '').localeCompare(a.start_time ?? ''));
            this._fetched.workouts = now;
            this._noteNewWorkout();
        }));

        if (now - this._fetched.routines > ROUTINES_TTL) {
            jobs.push(this._fetch('/v1/routines?page=1&pageSize=10').then(data => {
                this._routines = data.routines ?? [];
                this._fetched.routines = now;
            }));
        }

        if (now - this._fetched.body > BODY_TTL) {
            jobs.push(this._fetch('/v1/body_measurements?page=1&pageSize=10').then(data => {
                this._body = (data.body_measurements ?? []).slice()
                    .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
                this._fetched.body = now;
            }));
        }

        Promise.all(jobs).then(() => {
            this._status = 'ok';
            this._error = '';
            this._updated = Math.floor(Date.now() / 1000);
            this._save();
            console.log(`Hevy: refreshed (${this._workouts.length} workouts)`);
        }).catch(error => {
            this._status = error.status === 401 || error.status === 403 ? 'auth' : 'error';
            this._error = error.status ? `HTTP ${error.status}` : error.message ?? 'Network error';
            console.warn(`Justt Island: Hevy refresh failed: ${this._error}`);
        }).finally(() => {
            this._busy = false;
            this.emit('changed');
        });
    }

    _fetch(path) {
        return new Promise((resolve, reject) => {
            let message;
            try {
                message = Soup.Message.new('GET', `${BASE}${path}`);
                message.request_headers.append('api-key', this._key());
            } catch (error) {
                reject(error);
                return;
            }
            this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, this._cancellable, (session, result) => {
                try {
                    const bytes = session.send_and_read_finish(result);
                    const status = message.get_status();
                    if (status !== 200) {
                        const error = new Error(`HTTP ${status}`);
                        error.status = status;
                        reject(error);
                        return;
                    }
                    const text = new TextDecoder().decode(bytes.get_data());
                    resolve(JSON.parse(text));
                } catch (error) {
                    reject(error);
                }
            });
        });
    }

    _noteNewWorkout() {
        const newest = this._workouts[0];
        if (!newest?.id)
            return;
        const previous = this._lastSeenId;
        this._lastSeenId = newest.id;
        if (!previous || previous === newest.id)
            return;
        const started = Date.parse(newest.start_time);
        if (!started || Date.now() - started > 36 * 3600 * 1000)
            return;
        const stats = this._workoutStats(newest);
        this._island.notice({
            icon: 'emblem-favorite-symbolic',
            title: newest.title || 'Workout saved',
            subtitle: `${stats.sets} sets · ${this.formatVolume(stats.volume)}`,
            color: '#ff375f',
            duration: 6000,
        });
    }

    // ---- helpers --------------------------------------------------------------

    _key() {
        return this._settings.get_string('hevy-api-key').trim();
    }

    _inUnits(kg) {
        return this.units === 'lb' ? kg * 2.2046226218 : kg;
    }

    _workoutStats(workout) {
        let sets = 0;
        let volume = 0;
        for (const exercise of workout.exercises ?? []) {
            for (const set of exercise.sets ?? []) {
                if (set.type === 'warmup')
                    continue;
                if (set.reps > 0) {
                    sets += 1;
                    volume += (set.weight_kg ?? 0) * set.reps;
                } else if (set.duration_seconds > 0) {
                    sets += 1;
                }
            }
        }
        const minutes = workout.start_time && workout.end_time
            ? Math.max(0, Math.round((Date.parse(workout.end_time) - Date.parse(workout.start_time)) / 60000))
            : 0;
        return {sets, volume, minutes};
    }

    _start() {
        this._stop();
        if (!this._settings.get_boolean('hevy-enabled')) {
            this._status = 'off';
            this._error = '';
            this.emit('changed');
            return;
        }
        if (!this._key()) {
            this._status = 'nokey';
            this._error = '';
            this.emit('changed');
            return;
        }
        this._cancellable = new Gio.Cancellable();
        this.refresh();
        const minutes = Math.max(2, this._settings.get_int('hevy-refresh-minutes'));
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, minutes * 60, () => {
            this.refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stop() {
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
        this._cancellable?.cancel();
        this._cancellable = null;
        this._busy = false;
    }

    _readCache() {
        try {
            GLib.mkdir_with_parents(CACHE_DIR, 0o755);
            const [ok, data] = GLib.file_get_contents(CACHE_FILE);
            if (!ok)
                return;
            const cache = JSON.parse(new TextDecoder().decode(data));
            if ((cache.revision ?? 0) !== this._revision)
                return;
            this._workouts = cache.workouts ?? [];
            this._routines = cache.routines ?? [];
            this._body = cache.body ?? [];
            this._fetched = cache.fetched ?? this._fetched;
            this._updated = cache.updated ?? 0;
            this._lastSeenId = cache.lastSeenId ?? null;
            if (this._workouts.length)
                this._status = 'ok';
        } catch {
            // Corrupt or missing cache is not an error
        }
    }

    _save() {
        try {
            GLib.mkdir_with_parents(CACHE_DIR, 0o755);
            GLib.file_set_contents(CACHE_FILE, JSON.stringify({
                revision: this._revision,
                workouts: this._workouts,
                routines: this._routines,
                body: this._body,
                fetched: this._fetched,
                updated: this._updated,
                lastSeenId: this._lastSeenId,
            }));
        } catch {
            // Losing the cache only costs a refetch
        }
    }
}
