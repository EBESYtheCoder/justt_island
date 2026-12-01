import Gio from 'gi://Gio';

// USB sticks, memory cards and disks coming and going
export class DrivesService {
    constructor(island, settings) {
        this._monitor = Gio.VolumeMonitor.get();
        const announce = (mount, added) => {
            if (!settings.get_boolean('show-drives') || mount.is_shadowed() || !mount.get_drive()?.is_removable())
                return;
            island.notice({
                icon: mount.get_symbolic_icon() ?? 'drive-removable-media-symbolic',
                title: mount.get_name(),
                subtitle: added ? 'Connected · click to open' : 'Disconnected',
                duration: added ? 4000 : undefined,
                onClick: added ? () => {
                    try {
                        Gio.AppInfo.launch_default_for_uri(mount.get_root().get_uri(), global.create_app_launch_context(0, -1));
                    } catch (e) {
                        console.debug(`Dynamic iceLand: ${e.message}`);
                    }
                } : null,
            });
        };
        this._monitor.connectObject(
            'mount-added', (m, mount) => announce(mount, true),
            'mount-removed', (m, mount) => announce(mount, false), this);
    }

    destroy() {
        this._monitor.disconnectObject(this);
        this._monitor = null;
    }
}
