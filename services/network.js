import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const BLUE = '#0a84ff', RED = '#ff453a';
const NAME = 'org.freedesktop.NetworkManager';

// Says which network the computer joined, or that it went offline
export class NetworkService {
    constructor(island, settings) {
        this._island = island;
        this._settings = settings;
        this._timer = 0;
        this._cancellable = new Gio.Cancellable();
        Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM, Gio.DBusProxyFlags.NONE, null, NAME,
            '/org/freedesktop/NetworkManager', NAME, this._cancellable, (o, res) => {
                try {
                    this._proxy = Gio.DBusProxy.new_for_bus_finish(res);
                } catch {
                    return;
                }
                this._last = this._primary();
                this._proxy.connectObject('g-properties-changed', () => this._queue(), this);
            });
    }

    destroy() {
        this._cancellable.cancel();
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
        this._proxy?.disconnectObject(this);
        this._proxy = null;
    }

    _primary() {
        return this._proxy.get_cached_property('PrimaryConnection')?.unpack() ?? '/';
    }

    // Switching networks goes through a moment offline; wait for things to settle
    _queue() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1200, () => {
            this._timer = 0;
            this._announce();
            return GLib.SOURCE_REMOVE;
        });
    }

    _announce() {
        const path = this._primary();
        if (path === this._last)
            return;
        this._last = path;
        if (!this._settings.get_boolean('show-network'))
            return;
        if (path === '/') {
            this._island.notice({icon: 'network-offline-symbolic', title: 'No connection', color: RED});
            return;
        }
        const type = this._proxy.get_cached_property('PrimaryConnectionType')?.unpack() ?? '';
        const wifi = type.includes('wireless');
        Gio.DBus.system.call(NAME, path, 'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', [`${NAME}.Connection.Active`, 'Id']), null, Gio.DBusCallFlags.NONE, -1, this._cancellable,
            (c, res) => {
                try {
                    const [id] = c.call_finish(res).recursiveUnpack();
                    this._island.notice({icon: wifi ? 'network-wireless-signal-excellent-symbolic' : 'network-wired-symbolic',
                        title: id, subtitle: 'Connected', color: BLUE});
                } catch {
                    // the connection is gone again
                }
            });
    }
}
