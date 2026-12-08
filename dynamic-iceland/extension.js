import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Island} from './ui/island.js';
import {BluetoothService} from './services/bluetooth.js';
import {KeyboardService} from './services/keyboard.js';
import {MediaService} from './services/media.js';
import {NotificationService} from './services/notifications.js';
import {OsdService} from './services/osd.js';
import {PowerService} from './services/power.js';
import {FileOpsService} from './services/fileops.js';
import {ProgressService} from './services/progress.js';
import {RecordingService} from './services/recording.js';
import {DrivesService} from './services/drives.js';
import {FocusService} from './services/focus.js';
import {HevyService} from './services/hevy.js';
import {NetworkService} from './services/network.js';
import {PrivacyService} from './services/privacy.js';

const SERVICES = [MediaService, OsdService, PowerService, BluetoothService, RecordingService, ProgressService,
    FileOpsService, NotificationService, KeyboardService,
    PrivacyService, FocusService, NetworkService, DrivesService, HevyService];

// Extensions are off on the lock screen, so being turned on again can mean the screen was just unlocked
let wasLocked = false;

export default class DynamicIceLand extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._island = new Island(this._settings, () => this.openPreferences());
        this._services = [];
        for (const Service of SERVICES) {
            // One broken integration (say, no Bluetooth library) shouldn't take the whole island down
            try {
                this._services.push(new Service(this._island, this._settings));
            } catch (e) {
                console.warn(`Dynamic iceLand: ${Service.name} unavailable: ${e.message}`);
            }
        }
        if (wasLocked && this._settings.get_boolean('show-unlock'))
            this._island.notice({icon: 'changes-allow-symbolic', title: 'Unlocked', color: '#30d158', duration: 1600, shake: true});
        wasLocked = false;
    }

    disable() {
        wasLocked = Main.sessionMode.isLocked;
        // Services first: they hand state back (OSD) and clear what they put on the island
        this._services?.reverse().forEach(service => {
            try {
                service.destroy();
            } catch (e) {
                console.warn(`Dynamic iceLand: ${e.message}`);
            }
        });
        this._services = null;
        this._island?.destroy();
        this._island = null;
        this._settings = null;
    }
}
