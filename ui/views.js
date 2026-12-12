import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GnomeDesktop from 'gi://GnomeDesktop';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Mpris from '../lib/mpris.js';
import {parseHex, toCss, toHex} from '../lib/color.js';
import {springy, TabBar} from './pages.js';
import {Marquee} from './marquee.js';
import {Visualizer} from './visualizer.js';

const gicon = icon => typeof icon === 'string' ? new Gio.ThemedIcon({name: icon}) : icon;

const clockText = us => {
    const total = Math.max(0, Math.floor(us / 1e6));
    const h = Math.floor(total / 3600), m = Math.floor(total / 60) % 60, s = total % 60;
    const two = n => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
};

function vbox(props = {}) {
    const box = new St.BoxLayout(props);
    box.layout_manager.orientation = Clutter.Orientation.VERTICAL;
    return box;
}

// Rounded cover art. The image is a small PNG from the cache (see art.js).
class Cover {
    constructor(styleClass) {
        this.actor = new St.Bin({style_class: `justt-cover ${styleClass}`, y_align: Clutter.ActorAlign.CENTER});
        this.actor.connect('destroy', () => {
            this._dead = true;
        });
        this._uri = null;
        this._size = 0;
        this._radius = 0;
        this._border = '';
        this._placeholder = new St.Icon({icon_name: 'audio-x-generic-symbolic', style_class: 'justt-cover-placeholder'});
        this.actor.set_child(this._placeholder);
    }

    configure(size, shape, border) {
        this._size = size;
        this._radius = {circle: size / 2, square: Math.round(size * 0.08), rounded: Math.round(size * 0.24)}[shape] ?? size / 4;
        this._border = border;
        this._placeholder.icon_size = Math.round(size * 0.45);
        this._restyle();
    }

    // A new cover turns over like a card
    set uri(uri) {
        if (uri === this._uri)
            return;
        const flip = this._uri && uri && this.actor.mapped;
        this.actor.remove_transition('rotation-angle-y');
        if (!flip) {
            this.actor.rotation_angle_y = 0;
            this._setUri(uri);
            return;
        }
        this.actor.set_pivot_point(0.5, 0.5);
        this._uri = uri;
        this.actor.ease_property('rotation-angle-y', 90, {duration: 150, mode: Clutter.AnimationMode.EASE_IN_QUAD, onStopped: () => {
            if (this._dead)
                return;
            this._setUri(this._uri);
            this.actor.rotation_angle_y = -90;
            this.actor.ease_property('rotation-angle-y', 0, {duration: 260, mode: Clutter.AnimationMode.EASE_OUT_BACK});
        }});
    }

    _setUri(uri) {
        this._uri = uri;
        this._placeholder.visible = !uri;
        this._restyle();
    }

    _restyle() {
        this.actor.set_size(this._size, this._size);
        this.actor.style = `border-radius: ${this._radius}px;${this._border}` +
            (this._uri ? ` background-image: url("${this._uri}"); background-size: cover;` : '');
    }

    // Vinyl mode: keeps turning while music plays
    spin(on) {
        const running = !!this.actor.get_transition('justt-spin');
        if (on === running)
            return;
        if (!on) {
            this.actor.remove_transition('justt-spin');
            return;
        }
        this.actor.set_pivot_point(0.5, 0.5);
        const start = this.actor.rotation_angle_z % 360;
        const t = new Clutter.PropertyTransition({property_name: 'rotation-angle-z', duration: 7000, repeat_count: -1,
            progress_mode: Clutter.AnimationMode.LINEAR});
        t.set_from(start);
        t.set_to(start + 360);
        this.actor.add_transition('justt-spin', t);
    }

    unspin() {
        this.actor.remove_transition('justt-spin');
        this.actor.rotation_angle_z = 0;
    }
}

function coverBorder(settings, accent) {
    switch (settings.get_string('art-border')) {
    case 'subtle':
        return ' border: 1px solid rgba(255,255,255,0.25);';
    case 'accent':
        return ` border: 2px solid ${toHex(accent)};`;
    default:
        return '';
    }
}

// New lyric lines appear softly
function fadeIn(actor, settings, enabled) {
    actor.remove_transition('opacity');
    const duration = settings.get_boolean('lyrics-fade') ? settings.get_int('lyrics-fade-duration') : 0;
    if (!enabled || duration <= 0) {
        actor.opacity = 255;
        return;
    }
    actor.opacity = 0;
    actor.ease({opacity: 255, duration, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
}

function wrapLabel(styleClass) {
    const label = new St.Label({style_class: styleClass});
    label.clutter_text.line_wrap = true;
    label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
    label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    return label;
}

// The visualizer while music plays, a pause sign in its place while it's paused
class PlayState {
    constructor(visualizer, width, height) {
        this.visualizer = visualizer;
        this.actor = new St.Widget({layout_manager: new Clutter.BinLayout(), y_align: Clutter.ActorAlign.CENTER,
            width, height});
        this.icon = new St.Icon({icon_name: 'media-playback-pause-symbolic', icon_size: Math.round(height * 0.85),
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER, visible: false, opacity: 0});
        for (const a of [visualizer, this.icon]) {
            a.set_pivot_point(0.5, 0.5);
            this.actor.add_child(a);
        }
        this._showVis = true;
        this._showPause = true;
        this._playing = null;
    }

    configure(showVisualizer, showPause) {
        this._showVis = showVisualizer;
        this._showPause = showPause;
        this.actor.visible = showVisualizer || showPause;
        this._apply(false);
    }

    setColor(rgb) {
        this.visualizer.setColor(rgb);
        this.icon.style = `color: ${toHex(rgb)};`;
    }

    set playing(playing) {
        if (playing === this._playing)
            return;
        const first = this._playing === null;
        this._playing = playing;
        this._apply(!first && this.actor.mapped);
    }

    _apply(animate) {
        const playing = this._playing ?? true;
        this._fade(this.visualizer, this._showVis && playing, animate);
        this._fade(this.icon, this._showPause && !playing, animate);
    }

    _fade(actor, show, animate) {
        actor.remove_all_transitions();
        if (!animate) {
            actor.set({visible: show, opacity: show ? 255 : 0, scale_x: 1, scale_y: 1});
            return;
        }
        if (show) {
            actor.show();
            if (actor.opacity === 0)
                actor.set({scale_x: 0.4, scale_y: 0.4});
            actor.ease({opacity: 255, scale_x: 1, scale_y: 1, delay: 90, duration: 320,
                mode: Clutter.AnimationMode.EASE_OUT_BACK});
        } else if (actor.visible) {
            actor.ease({opacity: 0, scale_x: 0.4, scale_y: 0.4, duration: 140, mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => actor.hide()});
        }
    }
}

// Resting music view: cover, title, visualizer
export class CompactMusicView {
    constructor(island) {
        this.island = island;
        this.expanded = false;
        this.actor = new St.BoxLayout({style_class: 'justt-compact'});
        this.cover = new Cover('justt-cover-small');
        this.text = vbox({style_class: 'justt-compact-text', y_align: Clutter.ActorAlign.CENTER});
        this.title = new Marquee('justt-compact-title');
        this.artist = new Marquee('justt-compact-artist');
        this.lyric = new Marquee('justt-compact-lyric');
        this.text.add_child(this.title);
        this.text.add_child(this.artist);
        this.text.add_child(this.lyric);
        this.lyrics = island.lyrics;
        this.visualizer = new Visualizer(island.feed, island.settings, {bars: 5, width: 26, height: 16});
        this.playState = new PlayState(this.visualizer, 26, 16);
        this.actor.add_child(this.cover.actor);
        this.actor.add_child(this.text);
        this._gap = new St.Widget({x_expand: true, visible: false});
        this.actor.add_child(this._gap);
        this.text.x_expand = true;
        this.actor.add_child(this.playState.actor);
    }

    padding() {
        const s = this.island.settings;
        const h = s.get_int('compact-art-size');
        const v = Math.max(4, Math.round(h * 0.16));
        return [v, 14, v, this.cover.actor.visible ? v : 14];
    }

    restyle(colors) {
        const s = this.island.settings;
        this.cover.configure(s.get_int('compact-art-size'), s.get_string('art-shape') === 'square' ? 'rounded' : 'circle',
            coverBorder(s, colors.accent));
        this.cover.actor.visible = s.get_boolean('compact-show-art');
        this.title.visible = s.get_boolean('compact-show-title');
        this.title.configure(s.get_int('compact-text-width'), s.get_boolean('scroll-titles'));
        this.artist.configure(s.get_int('compact-text-width'), s.get_boolean('scroll-titles'));
        this.lyric.configure(s.get_int('compact-text-width') + s.get_int('lyrics-extra-width'), s.get_boolean('scroll-titles'));
        this._accent = colors.accent;
        this.syncLyrics(false);
        this.playState.configure(s.get_boolean('compact-show-visualizer') && s.get_string('visualizer-source') !== 'off',
            s.get_boolean('show-pause-icon'));
        this.playState.setColor(colors.accent);
        this.actor.style = `spacing: ${s.get_int('compact-art-size') > 30 ? 12 : 10}px;`;
    }

    // Shows the line being sung under the title (instead of the artist), or alone in place of both
    syncLyrics(fade = true) {
        const s = this.island.settings;
        const mode = s.get_boolean('lyrics-enabled') ? s.get_string('lyrics-compact') : 'off';
        const line = mode !== 'off' ? this.lyrics.current : null;
        const sung = line ? line.text || '♪' : null;
        const solo = mode === 'only' && sung !== null;
        this.title.visible = s.get_boolean('compact-show-title') && !solo;
        this.artist.visible = s.get_boolean('compact-show-artist') && !!this.artist.text && sung === null;
        this.lyric.visible = sung !== null;
        this.lyric.style = (solo ? 'font-size: 9.5pt; font-weight: 600;' : 'font-size: 8.5pt;') +
            (s.get_boolean('lyrics-accent') && this._accent ? ` color: ${toHex(this._accent)};` : '');
        if (sung !== null && sung !== this.lyric.text) {
            this.lyric.text = sung;
            fadeIn(this.lyric, s, fade);
        }
        this.text.visible = this.title.visible || this.artist.visible || this.lyric.visible;
        this._gap.visible = !this.text.visible;
    }

    update(player, art) {
        this.title.text = player.title;
        this.artist.text = player.artist || '';
        this.syncLyrics(false);
        this.cover.uri = art?.uri ?? null;
        this.playState.playing = player.playing;
        if (this.island.settings.get_boolean('art-spin'))
            this.cover.spin(player.playing);
        else
            this.cover.unspin();
    }
}

// Seek bar with a draggable feel: click or drag anywhere on it
class SeekBar {
    constructor(onSeek) {
        this.actor = new St.BoxLayout({style_class: 'justt-seek-row'});
        this._elapsed = new St.Label({style_class: 'justt-time', y_align: Clutter.ActorAlign.CENTER});
        this._remaining = new St.Label({style_class: 'justt-time', y_align: Clutter.ActorAlign.CENTER});
        this._track = new St.Widget({style_class: 'justt-seek', reactive: true, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._fill = new St.Widget({style_class: 'justt-seek-fill'});
        this._track.add_child(this._fill);
        this.actor.add_child(this._elapsed);
        this.actor.add_child(this._track);
        this.actor.add_child(this._remaining);
        this._fraction = 0;
        this._length = 0;
        this._dragging = false;
        this._onSeek = onSeek;
        this._track.track_hover = true;
        this._track.set_pivot_point(0.5, 0.5);
        this._track.connect('notify::hover', () => this._track.ease({scale_y: this._track.hover ? 1.7 : 1, duration: 180,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD}));
        this._track.connect('notify::width', () => this._paint());
        this._track.connect('button-press-event', (a, e) => {
            this._dragging = true;
            this._preview(e);
            return Clutter.EVENT_STOP;
        });
        this._track.connect('motion-event', (a, e) => {
            if (this._dragging)
                this._preview(e);
            return Clutter.EVENT_PROPAGATE;
        });
        this._track.connect('button-release-event', (a, e) => {
            if (this._dragging) {
                this._dragging = false;
                this._preview(e);
                this._onSeek(this._fraction * this._length);
            }
            return Clutter.EVENT_STOP;
        });
        this._track.connect('leave-event', () => {
            if (this._dragging) {
                this._dragging = false;
                this._onSeek(this._fraction * this._length);
            }
        });
    }

    _preview(event) {
        const [x] = event.get_coords();
        const [ok, local] = this._track.transform_stage_point(x, 0);
        if (!ok || this._track.width <= 0)
            return;
        this._fraction = Math.max(0, Math.min(1, local / this._track.width));
        this._paint();
    }

    set(position, length) {
        if (this._dragging)
            return;
        this._length = length;
        this._fraction = length > 0 ? Math.max(0, Math.min(1, position / length)) : 0;
        this._paint();
    }

    _paint() {
        const position = this._fraction * this._length;
        this._elapsed.text = clockText(position);
        this._remaining.text = `-${clockText(this._length - position)}`;
        this._fill.set_size(Math.round(this._track.width * this._fraction), this._track.height);
    }

    setColor(rgb) {
        this._fill.style = `background-color: ${toHex(rgb)};`;
    }
}

// Details view shown on hover: big cover, app, title, artist, seek bar, controls
export class ExpandedMusicView {
    constructor(island) {
        this.island = island;
        this.expanded = true;
        this.player = null;
        this.state = null;
        this._poll = 0;
        this._cancellable = new Gio.Cancellable();

        this.actor = vbox({style_class: 'justt-expanded'});
        this.tabs = new TabBar(island, 'music');
        this.actor.add_child(this.tabs.actor);
        const top = new St.BoxLayout({style_class: 'justt-expanded-top'});
        this.cover = new Cover('justt-cover-big');
        const info = vbox({style_class: 'justt-info', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._sourceRow = new St.BoxLayout({style_class: 'justt-source'});
        this._sourceIcon = new St.Icon({style_class: 'justt-source-icon'});
        this._sourceName = new St.Label({style_class: 'justt-source-name', y_align: Clutter.ActorAlign.CENTER});
        this._sourceName.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._sourceRow.add_child(this._sourceIcon);
        this._sourceRow.add_child(this._sourceName);
        this.title = new Marquee('justt-title');
        this.artist = new Marquee('justt-artist');
        info.add_child(this._sourceRow);
        info.add_child(this.title);
        info.add_child(this.artist);
        this.visualizer = new Visualizer(island.feed, island.settings, {bars: 6, width: 34, height: 26});
        this.playState = new PlayState(this.visualizer, 34, 26);
        top.add_child(this.cover.actor);
        top.add_child(info);
        top.add_child(this.playState.actor);
        this.actor.add_child(top);

        this.lyrics = island.lyrics;
        this._lyricsBox = vbox({style_class: 'justt-lyrics'});
        this._lyricPrev = wrapLabel('justt-lyric justt-lyric-near');
        this._lyricNow = wrapLabel('justt-lyric justt-lyric-now');
        this._lyricNext = wrapLabel('justt-lyric justt-lyric-near');
        [this._lyricPrev, this._lyricNow, this._lyricNext].forEach(l => this._lyricsBox.add_child(l));
        this.actor.add_child(this._lyricsBox);

        this.seek = new SeekBar(us => {
            if (this.player && this.state?.trackId && this.state.canSeek) {
                Mpris.setPosition(this.player.busName, this.state.trackId, us);
                this.state.position = us;
                this.state.sampled = GLib.get_monotonic_time();
            }
        });
        this.actor.add_child(this.seek.actor);

        const controls = new St.BoxLayout({style_class: 'justt-controls', x_align: Clutter.ActorAlign.CENTER});
        const button = (icon, cls, cb) => {
            const b = springy(new St.Button({style_class: `justt-button ${cls}`, can_focus: true,
                child: new St.Icon({icon_name: icon})}));
            b.connect('clicked', cb);
            controls.add_child(b);
            return b;
        };
        this._shuffle = button('media-playlist-shuffle-symbolic', 'justt-toggle', () => this._toggleShuffle());
        this._prev = button('media-skip-backward-symbolic', '', () => this.player?.previous());
        this._play = button('media-playback-start-symbolic', 'justt-play', () => this.player?.playPause());
        this._next = button('media-skip-forward-symbolic', '', () => this.player?.next());
        this._repeat = button('media-playlist-repeat-symbolic', 'justt-toggle', () => this._cycleRepeat());
        this.actor.add_child(controls);

        this.actor.connect('notify::mapped', () => this._syncPolling());
        this.actor.connect('destroy', () => {
            this._cancellable.cancel();
            if (this._poll)
                GLib.source_remove(this._poll);
            this._poll = 0;
        });
    }

    padding() {
        return [this.tabs.actor.visible ? 8 : 16, 18, 14, 18];
    }

    restyle(colors) {
        const s = this.island.settings;
        const art = s.get_int('expanded-art-size');
        this.cover.configure(art, s.get_string('art-shape'), coverBorder(s, colors.accent));
        const pad = this.padding();
        const width = s.get_int('expanded-width') - pad[1] - pad[3];
        this.fixedWidth = width;
        this.actor.width = width;
        const showVis = s.get_boolean('expanded-show-visualizer') && s.get_string('visualizer-source') !== 'off';
        this.playState.configure(showVis, s.get_boolean('show-pause-icon'));
        const showSlot = showVis || s.get_boolean('show-pause-icon');
        const textWidth = Math.max(60, width - art - 14 - (showSlot ? 34 + 14 : 0));
        this.title.configure(textWidth, s.get_boolean('scroll-titles'));
        this.artist.configure(textWidth, s.get_boolean('scroll-titles'));
        this._sourceRow.visible = s.get_boolean('expanded-show-source');
        this.playState.setColor(colors.accent);
        this.seek.setColor(colors.accent);
        this._accent = colors.accent;
        this._syncToggles();
        this._syncVisibility();
        this.syncLyrics(false);
    }

    // Previous, current and next line; returns true when the size may have changed
    syncLyrics(fade = true) {
        const s = this.island.settings;
        const mode = s.get_boolean('lyrics-enabled') ? s.get_string('lyrics-expanded') : 'off';
        const was = `${this._lyricsBox.visible}|${this._lyricPrev.text}|${this._lyricNow.text}|${this._lyricNext.text}`;
        this._lyricsBox.visible = mode !== 'off' && this.lyrics.available;
        if (this._lyricsBox.visible) {
            const {lines, index} = this.lyrics;
            const context = mode === 'context';
            const text = i => i < 0 ? '' : i < lines.length ? lines[i].text || '♪' : '';
            const now = index < 0 ? '♪' : text(index);
            this._lyricPrev.text = context ? text(index - 1) : '';
            this._lyricNext.text = context ? text(index + 1) : '';
            this._lyricPrev.visible = !!this._lyricPrev.text;
            this._lyricNext.visible = !!this._lyricNext.text;
            this._lyricNow.style = s.get_boolean('lyrics-accent') && this._accent ? `color: ${toHex(this._accent)};` : null;
            if (now !== this._lyricNow.text) {
                this._lyricNow.text = now;
                fadeIn(this._lyricNow, s, fade);
            }
        }
        return was !== `${this._lyricsBox.visible}|${this._lyricPrev.text}|${this._lyricNow.text}|${this._lyricNext.text}`;
    }

    update(player, art) {
        const changed = player !== this.player;
        this.player = player;
        if (changed)
            this.state = null;
        this.title.text = player.title;
        this.artist.text = player.artist || player.album;
        this.artist.visible = !!this.artist.text;
        this._sourceIcon.gicon = player.sourceIcon;
        this._sourceName.text = player.sourceName;
        this.cover.uri = art?.uri ?? null;
        this._play.child.icon_name = player.playing ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
        this.playState.playing = player.playing;
        this._prev.reactive = player.canPrevious;
        this._prev.opacity = player.canPrevious ? 255 : 90;
        this._next.reactive = player.canNext;
        this._next.opacity = player.canNext ? 255 : 90;
        if (this.island.settings.get_boolean('art-spin'))
            this.cover.spin(player.playing);
        else
            this.cover.unspin();
        if (changed && this.actor.mapped)
            this._fetch();
    }

    // Called when the player reports a seek or a new track
    refresh() {
        if (this.actor.mapped)
            this._fetch();
    }

    _syncPolling() {
        if (this.actor.mapped && !this._poll) {
            this._fetch();
            this._poll = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
                this._tick();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!this.actor.mapped && this._poll) {
            GLib.source_remove(this._poll);
            this._poll = 0;
        }
    }

    // Asks the player every few seconds and extrapolates in between, so the bar moves smoothly without spamming D-Bus
    _tick() {
        this._ticks = (this._ticks ?? 0) + 1;
        if (this._ticks % 6 === 0)
            this._fetch();
        this._paintPosition();
    }

    _fetch() {
        const player = this.player;
        if (!player)
            return;
        Mpris.getState(player.busName, this._cancellable, state => {
            if (player !== this.player)
                return;
            state.sampled = GLib.get_monotonic_time();
            const hadLength = !!this.state?.length;
            this.state = state;
            this._paintPosition();
            this._syncToggles();
            if (hadLength !== !!state.length || this._togglesShape !== this._shape())
                this._syncVisibility();
        });
    }

    _paintPosition() {
        const st = this.state;
        if (!st?.length)
            return;
        let position = st.position;
        if (this.player?.playing)
            position += GLib.get_monotonic_time() - st.sampled;
        this.seek.set(Math.min(position, st.length), st.length);
    }

    _shape() {
        return `${this.state?.shuffle !== undefined}${this.state?.loop !== undefined}`;
    }

    _syncVisibility() {
        const s = this.island.settings;
        const was = [this.seek.actor.visible, this._shuffle.visible, this._repeat.visible].join();
        this.seek.actor.visible = s.get_boolean('show-seekbar') && !!this.state?.length;
        const toggles = s.get_boolean('show-shuffle-repeat');
        this._shuffle.visible = toggles && this.state?.shuffle !== undefined && this.state !== null;
        this._repeat.visible = toggles && this.state?.loop !== undefined && this.state !== null;
        this._togglesShape = this._shape();
        if (was !== [this.seek.actor.visible, this._shuffle.visible, this._repeat.visible].join())
            this.island.relayout();
    }

    _syncToggles() {
        const st = this.state;
        if (!st)
            return;
        const on = `color: ${toHex(this._accent ?? [1, 1, 1])};`;
        this._shuffle.child.style = st.shuffle ? on : null;
        this._shuffle.opacity = st.shuffle ? 255 : 120;
        const loop = st.loop ?? 'None';
        this._repeat.child.icon_name = loop === 'Track' ? 'media-playlist-repeat-song-symbolic' : 'media-playlist-repeat-symbolic';
        this._repeat.child.style = loop !== 'None' ? on : null;
        this._repeat.opacity = loop !== 'None' ? 255 : 120;
    }

    _toggleShuffle() {
        if (!this.player || this.state?.shuffle === undefined)
            return;
        this.state.shuffle = !this.state.shuffle;
        Mpris.setProperty(this.player.busName, 'Shuffle', GLib.Variant.new_boolean(this.state.shuffle));
        this._syncToggles();
    }

    _cycleRepeat() {
        if (!this.player || this.state?.loop === undefined)
            return;
        const order = ['None', 'Playlist', 'Track'];
        this.state.loop = order[(order.indexOf(this.state.loop) + 1) % 3];
        Mpris.setProperty(this.player.busName, 'LoopStatus', GLib.Variant.new_string(this.state.loop));
        this._syncToggles();
    }
}

// A notification as a small card: app icon, the message, and who sent it underneath
export class NotificationView {
    constructor(island) {
        this.island = island;
        this.expanded = true;
        this.actor = new St.BoxLayout({style_class: 'justt-notification'});
        this._icon = new St.Icon({style_class: 'justt-notification-icon', y_align: Clutter.ActorAlign.CENTER});
        this._text = vbox({style_class: 'justt-notification-text', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._message = wrapLabel('justt-notification-message');
        this._message.clip_to_allocation = true;
        this._from = new St.Label({style_class: 'justt-notification-from'});
        this._from.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._text.add_child(this._message);
        this._text.add_child(this._from);
        this.actor.add_child(this._icon);
        this.actor.add_child(this._text);
        this.onClick = null;
    }

    padding() {
        return [12, 20, 12, 14];
    }

    restyle() {
        const s = this.island.settings;
        this._icon.icon_size = s.get_int('notification-icon-size');
        this._maxText = Math.max(120, s.get_int('notification-width') - this.padding()[1] - this.padding()[3] -
            this._icon.icon_size - 12);
        this._text.style = `max-width: ${this._maxText}px; min-width: ${Math.min(140, this._maxText)}px;`;
    }

    show({icon, message, from, onClick}) {
        const s = this.island.settings;
        this._icon.gicon = gicon(icon);
        this._from.text = from ?? '';
        this._from.visible = !!from && s.get_boolean('notification-show-sender');
        // Keep long messages to a few lines; a rough cut first so Pango has little to lay out
        const lines = s.get_int('notification-lines');
        this._message.text = 'Ag';
        const lineHeight = this._message.get_preferred_height(-1)[1] || 18;
        let text = message ?? '';
        const budget = Math.floor(lines * this._maxText / 6.5);
        if (text.length > budget)
            text = `${text.slice(0, budget).replace(/\s+\S*$/, '')}…`;
        this._message.text = text;
        this._message.style = `max-height: ${Math.ceil(lineHeight * lines)}px;`;
        this.onClick = onClick ?? null;
    }
}

// Volume / brightness: icon, level bar, percentage
export class HudView {
    constructor(island) {
        this.island = island;
        this.expanded = false;
        this.actor = new St.BoxLayout({style_class: 'justt-hud'});
        this._icon = new St.Icon({style_class: 'justt-hud-icon', y_align: Clutter.ActorAlign.CENTER});
        this._bar = new St.Widget({style_class: 'justt-hud-bar', y_align: Clutter.ActorAlign.CENTER});
        this._fill = new St.Widget({style_class: 'justt-hud-fill'});
        this._bar.add_child(this._fill);
        this._value = new St.Label({style_class: 'justt-hud-value', y_align: Clutter.ActorAlign.CENTER});
        this._label = new St.Label({style_class: 'justt-hud-label', y_align: Clutter.ActorAlign.CENTER});
        this.actor.add_child(this._icon);
        this.actor.add_child(this._bar);
        this.actor.add_child(this._label);
        this.actor.add_child(this._value);
        this._level = 0;
    }

    padding() {
        return [8, 16, 8, 14];
    }

    restyle(colors) {
        this._accent = colors.accent;
        this._paintFill(false);
    }

    show({icon, level, label, overdrive}) {
        const key = iconKey(icon);
        if (key !== this._iconKey) {
            this._iconKey = key;
            if (this.actor.mapped)
                (key.includes('muted') ? shake : pop)(this._icon);
        }
        this._icon.gicon = gicon(icon);
        const hasLevel = level !== null && level !== undefined;
        this._bar.visible = hasLevel;
        this._value.visible = hasLevel;
        this._label.text = label ?? '';
        this._label.visible = !hasLevel && !!label;
        this._overdrive = overdrive;
        if (hasLevel) {
            this._level = Math.max(0, level);
            this._value.text = `${Math.round(this._level * 100)}%`;
            this._paintFill(true);
        }
    }

    _paintFill(animate) {
        const width = Math.round(Math.min(1, this._level) * this._bar.width);
        const color = this._overdrive || this._level > 1 ? '#ff9f0a' : this.island.settings.get_boolean('hud-use-accent') ? toHex(this._accent ?? [1, 1, 1]) : null;
        this._fill.style = color ? `background-color: ${color};` : null;
        this._fill.height = this._bar.height || 6;
        if (animate)
            this._fill.ease({width, duration: 110, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        else
            this._fill.width = width;
    }
}

// Short message: icon, title, subtitle, optional level
export class NoticeView {
    constructor(island) {
        this.island = island;
        this.expanded = false;
        this.actor = new St.BoxLayout({style_class: 'justt-notice'});
        this._icon = new St.Icon({style_class: 'justt-notice-icon', y_align: Clutter.ActorAlign.CENTER});
        const text = vbox({y_align: Clutter.ActorAlign.CENTER, style_class: 'justt-notice-text'});
        this._title = new Marquee('justt-notice-title');
        this._subtitle = new Marquee('justt-notice-subtitle');
        text.add_child(this._title);
        text.add_child(this._subtitle);
        this._bar = new St.BoxLayout({style_class: 'justt-notice-level'});
        this._percent = new St.Label({style_class: 'justt-notice-percent', y_align: Clutter.ActorAlign.CENTER});
        this._ring = ring(0, [1, 1, 1], 24);
        this._bar.add_child(this._percent);
        this._bar.add_child(this._ring);
        this.actor.add_child(this._icon);
        this.actor.add_child(text);
        this.actor.add_child(this._bar);
        this.onClick = null;
    }

    padding() {
        return [8, 16, 8, 10];
    }

    restyle() {
        const w = this.island.settings.get_int('notice-text-width');
        this._title.configure(w, true);
        this._subtitle.configure(w, this.island.settings.get_boolean('scroll-titles'));
    }

    show({icon, title, subtitle, color, level, fullColor, onClick, shake: shaking}) {
        this._icon.gicon = gicon(icon);
        this._icon.style = color ? `color: ${color};` : null;
        this._icon.icon_size = fullColor ? 30 : 24;
        this._title.text = title ?? '';
        this._subtitle.text = subtitle ?? '';
        this._subtitle.visible = !!subtitle;
        const hasLevel = Number.isFinite(level);
        this._bar.visible = hasLevel;
        if (hasLevel) {
            this._percent.text = `${Math.round(level * 100)}%`;
            this._percent.style = color ? `color: ${color};` : null;
            this._ring._rgb = parseHex(color ?? '#ffffff', [1, 1, 1]);
            this._fillRing(Math.max(0, Math.min(1, level)));
        }
        (shaking ? shake : pop)(this._icon);
        this.onClick = onClick ?? null;
    }

    // The ring sweeps up to its level
    _fillRing(level) {
        this._sweep?.stop();
        this._sweep = new Clutter.Timeline({actor: this._ring, duration: 800, progress_mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
        this._ring.setFraction(0);
        this._sweep.connect('new-frame', t => this._ring.setFraction(level * t.get_progress()));
        this._sweep.start();
    }
}

// Voice commands: microphone, a small level meter and the live transcript or feedback
export class VoiceView {
    constructor(island) {
        this.island = island;
        this.actor = new St.BoxLayout({style_class: 'justt-voice'});
        this._icon = new St.Icon({style_class: 'justt-voice-icon', y_align: Clutter.ActorAlign.CENTER,
            gicon: new Gio.ThemedIcon({name: 'audio-input-microphone-symbolic'})});
        this._bars = new St.BoxLayout({style_class: 'justt-voice-bars', y_align: Clutter.ActorAlign.CENTER});
        this._bars.style = 'spacing: 2px;';
        this._levels = [];
        for (let i = 0; i < 5; i++) {
            const bar = new St.Widget({style_class: 'justt-voice-bar', y_align: Clutter.ActorAlign.CENTER});
            this._bars.add_child(bar);
            this._levels.push(bar);
        }
        this._text = new Marquee('justt-voice-text');
        this._text.configure(260, true);
        this.actor.add_child(this._icon);
        this.actor.add_child(this._bars);
        this.actor.add_child(this._text);
        this._accent = '#ffffff';
        this._state = 'listening';
        this._level = 0;
    }

    padding() {
        return [8, 16, 8, 14];
    }

    restyle(colors) {
        this._accent = colors.accent;
        this._paint();
    }

    show(state, text) {
        this._state = state;
        this._text.text = text ?? '';
        const icon = state === 'error' ? 'dialog-warning-symbolic'
            : state === 'done' ? 'emblem-ok-symbolic' : 'audio-input-microphone-symbolic';
        this._icon.gicon = new Gio.ThemedIcon({name: icon});
        this._bars.visible = state === 'listening';
        this._paint();
        if (state === 'listening')
            this.setLevel(this._level);
    }

    setLevel(level) {
        this._level = Math.max(0, Math.min(1, Number(level) || 0));
        const count = this._levels.length;
        this._levels.forEach((bar, i) => {
            const centre = 1 - Math.abs(i - (count - 1) / 2) / Math.max(1, (count - 1) / 2);
            const height = 4 + Math.round((4 + this._level * 16) * (0.35 + 0.65 * centre));
            bar.set_size(3, Math.max(4, Math.min(22, height)));
        });
    }

    _paint() {
        const color = this._state === 'error' ? '#ff453a'
            : this._state === 'done' ? '#30d158' : this._accent;
        this._icon.style = `color: ${color};`;
        for (const bar of this._levels)
            bar.style = `background-color: ${color};`;
    }
}

// An icon that lands with a little bounce
function pop(icon) {
    icon.set_pivot_point(0.5, 0.5);
    icon.remove_all_transitions();
    icon.set({scale_x: 0.5, scale_y: 0.5, rotation_angle_z: 0});
    icon.ease({scale_x: 1, scale_y: 1, duration: 420, mode: Clutter.AnimationMode.EASE_OUT_BACK});
}

// Wobbles from side to side, like a bell
function shake(icon) {
    icon.set_pivot_point(0.5, 0.3);
    icon.remove_all_transitions();
    icon.set({scale_x: 1, scale_y: 1, rotation_angle_z: 0});
    const t = new Clutter.KeyframeTransition({property_name: 'rotation-angle-z', duration: 620});
    t.set_from(0);
    t.set_to(0);
    t.set_key_frames([0.15, 0.35, 0.55, 0.75]);
    t.set_values([18, -15, 10, -6]);
    icon.add_transition('justt-shake', t);
}

// Small ring that fills up, for download and copy progress. A negative fraction means unknown: a short arc that spins
function ring(fraction, rgb, size = 20) {
    const area = new St.DrawingArea({width: size, height: size, y_align: Clutter.ActorAlign.CENTER});
    area._rgb = rgb;
    area.set_pivot_point(0.5, 0.5);
    area.connect('repaint', a => {
        const cr = a.get_context();
        const [w, h] = a.get_surface_size();
        const r = Math.min(w, h) / 2 - 2;
        const spinning = a._fraction < 0;
        cr.setLineWidth(2.5);
        cr.setSourceRGBA(1, 1, 1, 0.22);
        cr.arc(w / 2, h / 2, r, 0, 2 * Math.PI);
        cr.stroke();
        cr.setSourceRGB(...a._rgb);
        cr.setLineCap(Cairo.LineCap.ROUND);
        const sweep = spinning ? 0.28 : Math.max(0.01, Math.min(1, a._fraction));
        cr.arc(w / 2, h / 2, r, -Math.PI / 2, -Math.PI / 2 + 2 * Math.PI * sweep);
        cr.stroke();
        cr.$dispose();
    });
    area.setFraction = f => {
        if (f === area._fraction)
            return;
        const wasSpinning = area._fraction < 0;
        area._fraction = f;
        if (f < 0 && !wasSpinning) {
            const t = new Clutter.PropertyTransition({property_name: 'rotation-angle-z', duration: 900, repeat_count: -1});
            t.set_from(0);
            t.set_to(360);
            area.add_transition('justt-spin', t);
        } else if (f >= 0 && wasSpinning) {
            area.remove_transition('justt-spin');
            area.rotation_angle_z = 0;
        }
        area.queue_repaint();
    };
    area.setFraction(fraction);
    return area;
}

const iconKey = icon => typeof icon === 'string' ? icon : icon?.to_string?.() ?? '';

// Ongoing activities (recording, downloads, file copies) as small chips.
// Chips are kept between updates so a spinning ring or a pulse keeps going smoothly
export class LiveView {
    constructor(island, compact = false) {
        this.island = island;
        this.expanded = false;
        this.compact = compact;
        this.actor = new St.BoxLayout({style_class: compact ? 'justt-live justt-live-compact' : 'justt-live'});
        this._chips = [];
        this._shape = null;
    }

    padding() {
        return this.compact ? [6, 8, 6, 8] : [6, 12, 6, 12];
    }

    restyle(colors) {
        this._accent = colors.accent;
        for (const c of this._chips) {
            if (c.ring) {
                c.ring._rgb = c.item.ringColor ?? colors.accent;
                c.ring.queue_repaint();
            }
        }
    }

    show(items) {
        const list = [...items.entries()];
        const shape = list.map(([key, it]) =>
            [key, iconKey(it.icon), it.color, !!it.pulse, it.ring !== undefined, !!it.text].join('|')).join('\n');
        if (shape !== this._shape) {
            this._shape = shape;
            this._build(list);
        }
        list.forEach(([, item], i) => {
            const c = this._chips[i];
            c.item = item;
            c.chip.reactive = !!item.onClick;
            c.label?.set_text(item.text);
            c.ring?.setFraction(item.ring);
        });
    }

    _build(list) {
        this.actor.destroy_all_children();
        this._chips = list.map(([, item]) => {
            const c = {item};
            const chip = c.chip = new St.Button({style_class: 'justt-chip', reactive: !!item.onClick, can_focus: false});
            const box = new St.BoxLayout({style_class: 'justt-chip-box'});
            const icon = new St.Icon({gicon: gicon(item.icon), style_class: 'justt-chip-icon', y_align: Clutter.ActorAlign.CENTER});
            if (item.color)
                icon.style = `color: ${item.color};`;
            if (item.ring !== undefined) {
                const holder = new St.Widget({layout_manager: new Clutter.BinLayout(), y_align: Clutter.ActorAlign.CENTER});
                c.ring = ring(item.ring, item.ringColor ?? this._accent ?? [1, 1, 1], this.compact ? 22 : 20);
                holder.add_child(c.ring);
                icon.icon_size = 12;
                icon.x_align = icon.y_align = Clutter.ActorAlign.CENTER;
                holder.add_child(icon);
                box.add_child(holder);
            } else {
                box.add_child(icon);
            }
            if (item.pulse) {
                const t = new Clutter.PropertyTransition({property_name: 'opacity', duration: 900, repeat_count: -1,
                    auto_reverse: true, progress_mode: Clutter.AnimationMode.EASE_IN_OUT_SINE});
                t.set_from(255);
                t.set_to(90);
                icon.add_transition('justt-pulse', t);
            }
            if (item.text && !this.compact) {
                c.label = new St.Label({text: item.text, style_class: 'justt-chip-label', y_align: Clutter.ActorAlign.CENTER});
                box.add_child(c.label);
            }
            chip.set_child(box);
            chip.connect('clicked', () => c.item.onClick?.());
            this.actor.add_child(chip);
            return c;
        });
    }
}

// A separate little island for the time while the media pill covers the panel clock
export class ClockBubble {
    constructor(onChange) {
        this._onChange = onChange;
        this.actor = new St.Bin({style_class: 'justt justt-clock-island',
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
        this._label = new St.Label({style_class: 'justt-clock-island-time',
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
        this.actor.set_child(this._label);
        this._clock = new GnomeDesktop.WallClock({time_only: true});
        this._clock.connectObject('notify::clock', () => this._sync(), this);
        this.actor.connect('destroy', () => {
            this._clock.disconnectObject(this);
            this._clock = null;
        });
        this._sync();
    }

    _sync() {
        if (!this._clock)
            return;
        this._label.text = this._clock.clock;
        this._onChange?.();
    }
}

// Nothing happening: an empty pill, or the time
export class IdleView {
    constructor(island) {
        this.island = island;
        this.expanded = false;
        this.actor = new St.BoxLayout({style_class: 'justt-idle'});
        this._label = new St.Label({style_class: 'justt-idle-clock', y_align: Clutter.ActorAlign.CENTER, x_expand: true,
            x_align: Clutter.ActorAlign.CENTER});
        this.actor.add_child(this._label);
        this._clock = new GnomeDesktop.WallClock({time_only: true});
        this._clock.connectObject('notify::clock', () => this._sync(), this);
        this.actor.connect('destroy', () => {
            this._clock.disconnectObject(this);
            this._clock = null;
        });
    }

    padding() {
        const h = this.island.settings.get_int('compact-art-size');
        const v = Math.max(4, Math.round(h * 0.16));
        return [v, 14, v, 14];
    }

    restyle() {
        const s = this.island.settings;
        const h = s.get_int('compact-art-size');
        this.actor.style = `min-width: ${Math.max(0, s.get_int('idle-width') - 28)}px; min-height: ${h}px;`;
        this._sync();
    }

    _sync() {
        const content = this.island.settings.get_string('idle-content');
        this._label.visible = content !== 'empty';
        if (content === 'clock')
            this._label.text = this._clock.clock;
        else if (content === 'date')
            this._label.text = GLib.DateTime.new_now_local().format('%a %e %b · ') + this._clock.clock;
    }
}

export {toCss};
