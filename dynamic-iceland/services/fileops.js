import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

// File operations from Files (Nautilus) and Archive Manager.
// They don't publish progress anywhere, but while working they ask the session not to suspend
// ("Copying Files", "Compressing Files"...), so the inhibitor tells us when an operation runs.
// How far along it is comes from the files the app has open: the source's read position,
// or the destination's size against the source's.

const APPS = {
    'org.gnome.Nautilus': 'org.gnome.Nautilus.desktop',
    'org.gnome.FileRoller': 'org.gnome.FileRoller.desktop',
};

const KINDS = [
    [/^Copying|^Duplicating/i, 'edit-copy-symbolic', 'Copying'],
    [/^Moving/i, 'document-send-symbolic', 'Moving'],
    [/^Compressing/i, 'package-x-generic-symbolic', 'Compressing'],
    [/^Extracting/i, 'package-x-generic-symbolic', 'Extracting'],
    [/^Deleting|^Trashing|^Emptying/i, 'user-trash-symbolic', 'Deleting'],
    [/link/i, 'insert-link-symbolic', 'Linking'],
    [/permission/i, 'dialog-password-symbolic', 'Permissions'],
];

const POLL = 400;
// Quick ones (trashing a file) are over before they'd be noticed: don't flash the bubble for them
const SHOW_AFTER = 500;
const DONE_FOR = 1200;
// Below this the copy of one file is too quick to follow, so the ring just spins
const MIN_SIZE = 4 * 1024 * 1024;

const SM = 'org.gnome.SessionManager';
const SM_PATH = '/org/gnome/SessionManager';

export class FileOpsService {
    constructor(island, settings) {
        this._island = island;
        this._settings = settings;
        this._jobs = new Map();
        this._pids = new Map();
        this._timer = 0;
        this._doneTimers = new Map();
        this._cancellable = new Gio.Cancellable();
        this._signals = Gio.DBus.session.signal_subscribe(SM, SM, null, SM_PATH, null, Gio.DBusSignalFlags.NONE,
            (c, s, p, i, signal, params) => {
                const [path] = params.deepUnpack();
                if (signal === 'InhibitorAdded')
                    this._add(path);
                else if (signal === 'InhibitorRemoved')
                    this._remove(path);
            });
        settings.connectObject('changed::show-progress', () => {
            if (!settings.get_boolean('show-progress'))
                [...this._jobs.keys()].forEach(path => this._drop(path));
            else
                this._scan();
        }, this);
        this._scan();
    }

    destroy() {
        this._cancellable.cancel();
        Gio.DBus.session.signal_unsubscribe(this._signals);
        this._settings.disconnectObject(this);
        this._stopPolling();
        for (const id of this._doneTimers.values())
            GLib.source_remove(id);
        this._doneTimers.clear();
        [...this._jobs.keys()].forEach(path => this._drop(path));
    }

    _call(dest, path, iface, method, args, type, callback) {
        Gio.DBus.session.call(dest, path, iface, method, args, type ? new GLib.VariantType(type) : null,
            Gio.DBusCallFlags.NONE, 2000, this._cancellable, (conn, res) => {
                try {
                    callback(conn.call_finish(res).deepUnpack());
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        callback(null);
                }
            });
    }

    // Operations already running when the extension starts
    _scan() {
        if (!this._settings.get_boolean('show-progress'))
            return;
        this._call(SM, SM_PATH, SM, 'GetInhibitors', null, '(ao)', r => r?.[0].forEach(path => this._add(path)));
    }

    _add(path) {
        if (!this._settings.get_boolean('show-progress') || this._jobs.has(path))
            return;
        const job = {path, appId: null, reason: null, started: GLib.get_monotonic_time(), shown: false};
        this._jobs.set(path, job);
        const iface = `${SM}.Inhibitor`;
        this._call(SM, path, iface, 'GetAppId', null, '(s)', r => {
            if (this._jobs.get(path) !== job)
                return;
            if (!r || !(r[0] in APPS)) {
                this._jobs.delete(path);
                return;
            }
            job.appId = r[0];
            this._call(SM, path, iface, 'GetReason', null, '(s)', rr => {
                if (this._jobs.get(path) !== job)
                    return;
                job.reason = rr?.[0] ?? '';
                const kind = KINDS.find(([re]) => re.test(job.reason));
                job.icon = kind?.[1] ?? 'folder-symbolic';
                job.verb = kind?.[2] ?? (job.reason || 'Working');
                this._startPolling();
            });
        });
    }

    _remove(path) {
        const job = this._jobs.get(path);
        if (!job)
            return;
        this._jobs.delete(path);
        if (!job.shown) {
            this._island.setLive(`fileop:${path}`, null);
            return;
        }
        // Finished: a full ring with a tick, then the bubble goes
        this._island.setLive(`fileop:${path}`, {icon: 'object-select-symbolic', text: 'Done', ring: 1});
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DONE_FOR, () => {
            this._doneTimers.delete(path);
            if (!this._jobs.has(path))
                this._island.setLive(`fileop:${path}`, null);
            return GLib.SOURCE_REMOVE;
        });
        this._doneTimers.set(path, id);
    }

    _drop(path) {
        this._jobs.delete(path);
        this._island.setLive(`fileop:${path}`, null);
    }

    _startPolling() {
        if (this._timer)
            return;
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL, () => {
            this._poll();
            if (this._jobs.size)
                return GLib.SOURCE_CONTINUE;
            this._timer = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    _stopPolling() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
    }

    _pid(appId) {
        if (this._pids.has(appId))
            return this._pids.get(appId);
        this._pids.set(appId, 0);
        this._call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'GetConnectionUnixProcessID',
            new GLib.Variant('(s)', [appId]), '(u)', r => {
                if (r)
                    this._pids.set(appId, r[0]);
                else
                    this._pids.delete(appId);
            });
        return 0;
    }

    _poll() {
        const now = GLib.get_monotonic_time();
        const perApp = new Map();
        for (const job of this._jobs.values()) {
            if (job.appId && job.reason !== null)
                perApp.set(job.appId, (perApp.get(job.appId) ?? 0) + 1);
        }
        const fractions = new Map();
        for (const [appId, count] of perApp) {
            // Two operations at once from one app: their files can't be told apart, so just spin
            const pid = this._pid(appId);
            let f = count === 1 && pid ? estimate(pid) : -1;
            if (f < 0 && pid && !processAlive(pid))
                this._pids.delete(appId);
            fractions.set(appId, f);
        }
        for (const job of this._jobs.values()) {
            if (!job.appId || job.reason === null || (!job.shown && now - job.started < SHOW_AFTER * 1000))
                continue;
            job.shown = true;
            const f = fractions.get(job.appId) ?? -1;
            const app = Shell.AppSystem.get_default().lookup_app(APPS[job.appId]);
            this._island.setLive(`fileop:${job.path}`, {
                icon: job.icon,
                text: f >= 0 ? `${job.verb} ${Math.round(f * 100)}%` : job.verb,
                ring: f,
                onClick: app ? () => app.activate() : null,
            });
        }
    }
}

function processAlive(pid) {
    return GLib.file_test(`/proc/${pid}`, GLib.FileTest.EXISTS);
}

// How far the running operation is, 0..1, or -1 when it can't be told
function estimate(pid) {
    const readers = [], writers = [];
    let enumerator;
    try {
        enumerator = Gio.File.new_for_path(`/proc/${pid}/fd`).enumerate_children('standard::name,standard::symlink-target',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    } catch {
        return -1;
    }
    try {
        let info;
        while ((info = enumerator.next_file(null))) {
            const target = info.get_symlink_target();
            if (!target?.startsWith('/') || target.startsWith('/dev/') || target.startsWith('/proc/'))
                continue;
            const fd = info.get_name();
            let size, pos, flags;
            try {
                // Not NOFOLLOW: this stats the open file itself, wherever it now is
                const st = Gio.File.new_for_path(`/proc/${pid}/fd/${fd}`).query_info('standard::size,standard::type',
                    Gio.FileQueryInfoFlags.NONE, null);
                if (st.get_file_type() !== Gio.FileType.REGULAR)
                    continue;
                size = st.get_size();
                const [, bytes] = GLib.file_get_contents(`/proc/${pid}/fdinfo/${fd}`);
                const text = new TextDecoder().decode(bytes);
                pos = Number(/^pos:\s*(\d+)/m.exec(text)?.[1] ?? 0);
                flags = parseInt(/^flags:\s*([0-7]+)/m.exec(text)?.[1] ?? '0', 8);
            } catch {
                continue;
            }
            ((flags & 3) === 0 ? readers : writers).push({size, pos});
        }
    } finally {
        enumerator.close(null);
    }
    const src = readers.reduce((a, b) => (b.size > (a?.size ?? -1) ? b : a), null);
    if (!src || src.size < MIN_SIZE)
        return -1;
    // Plain reads move the position (compressing, extracting); copy_file_range leaves it, but the copy grows
    if (src.pos > 0)
        return Math.min(1, src.pos / src.size);
    if (writers.length === 1)
        return Math.min(1, writers[0].size / src.size);
    return -1;
}
