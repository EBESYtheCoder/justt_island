import Gio from 'gi://Gio';

const PURPLE = '#5e5ce6';

// Do Not Disturb on / off
export class FocusService {
    constructor(island, settings) {
        this._desktop = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
        this._desktop.connectObject('changed::show-banners', () => {
            if (!settings.get_boolean('show-focus'))
                return;
            const on = !this._desktop.get_boolean('show-banners');
            island.notice({icon: 'weather-clear-night-symbolic', title: 'Do Not Disturb', subtitle: on ? 'On' : 'Off',
                color: on ? PURPLE : null, duration: 1800, shake: on});
        }, this);
    }

    destroy() {
        this._desktop.disconnectObject(this);
        this._desktop = null;
    }
}
