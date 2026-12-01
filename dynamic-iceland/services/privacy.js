import Shell from 'gi://Shell';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

// These only listen to draw level meters
const IGNORED = ['org.gnome.VolumeControl', 'org.PulseAudio.pavucontrol'];

// Green dot while an app uses the camera, orange while one uses the microphone
export class PrivacyService {
    constructor(island, settings) {
        this._island = island;
        this._settings = settings;
        this._control = Volume.getMixerControl();
        this._control.connectObject(
            'state-changed', () => this._sync(),
            'stream-added', () => this._sync(),
            'stream-removed', () => this._sync(),
            'stream-changed', () => this._sync(), this);
        this._camera = new Shell.CameraMonitor();
        this._camera.connectObject('notify::cameras-in-use', () => this._sync(), this);
        settings.connectObject('changed::show-privacy', () => this._sync(), this);
        this._sync();
    }

    destroy() {
        this._control.disconnectObject(this);
        this._camera.disconnectObject(this);
        this._settings.disconnectObject(this);
        this._camera = null;
        this._island.setPrivacy(false, false);
    }

    _sync() {
        if (!this._settings.get_boolean('show-privacy')) {
            this._island.setPrivacy(false, false);
            return;
        }
        // cava, which draws the visualizer, records too: it listens to the speakers, not the microphone
        const mic = this._control.get_source_outputs().some(o => {
            const id = o.get_application_id() ?? '', name = (o.get_name() ?? '').toLowerCase();
            return !IGNORED.includes(id) && !name.includes('cava') && !(o.get_description() ?? '').toLowerCase().includes('cava');
        });
        this._island.setPrivacy(mic, this._camera.cameras_in_use);
    }
}
