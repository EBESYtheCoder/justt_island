import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const RED = '#ff453a';

// Upcoming calendar events. Reads the source GNOME's own calendar uses: a second one would change what that one loads.
export class Agenda {
    constructor(island, settings) {
        this._island = island;
        this._settings = settings;
        this._told = new Set();
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 30, () => {
            this._remind();
            return GLib.SOURCE_CONTINUE;
        });
    }

    destroy() {
        GLib.source_remove(this._timer);
    }

    get _source() {
        const menu = Main.panel.statusArea.dateMenu;
        return menu?._eventSource ?? menu?._calendar?._eventSource ?? menu?._eventsItem?._eventSource ?? null;
    }

    between(begin, end) {
        try {
            return this._source?.getEvents(begin, end) ?? [];
        } catch {
            return [];
        }
    }

    // Days left in the week ahead, soonest first; what's over is left out
    upcoming(limit) {
        const start = new Date();
        const end = new Date(start);
        end.setDate(end.getDate() + 7);
        return this.between(start, end).filter(e => e.end > start).slice(0, limit);
    }

    _remind() {
        const ahead = this._settings.get_int('calendar-reminder');
        if (!ahead)
            return;
        const start = new Date();
        const keys = new Set();
        for (const e of this.between(start, new Date(start.getTime() + ahead * 60000))) {
            const key = `${e.id}${e.date.getTime()}`;
            keys.add(key);
            if (e.date <= start || this._told.has(key))
                continue;
            this._told.add(key);
            const minutes = Math.max(1, Math.round((e.date - start) / 60000));
            this._island.notice({icon: 'x-office-calendar-symbolic', title: e.summary || 'Event',
                subtitle: `In ${minutes} min`, color: RED, duration: 6000});
        }
        for (const key of this._told) {
            if (!keys.has(key))
                this._told.delete(key);
        }
    }
}
