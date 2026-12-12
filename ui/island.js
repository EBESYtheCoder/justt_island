import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

import {Spring} from '../lib/spring.js';
import {accentFrom, backgroundFrom, parseHex, toCss, toHex} from '../lib/color.js';
import {loadArt} from './art.js';
import {Lyrics} from '../services/lyrics.js';
import {AudioFeed} from './visualizer.js';
import {Agenda} from '../services/agenda.js';
import {Timer} from '../services/timer.js';
import {ControlsPage, FitnessPage, HomePage, TimerPage} from './pages.js';
import {ClockBubble, CompactMusicView, ExpandedMusicView, HudView, IdleView, LiveView, NoticeView, NotificationView, VoiceView} from './views.js';

const BUBBLE_GAP = 6;
const BUBBLE_MIN = 30;

// Blur my Shell: the first two ask for its glass behind a surface, the last one says it's there
const GLASS_REQUEST = 'bms-popup-blur-target bms-redraw-blur-instant';
const GLASS_PRESENT = 'bms-popup-blurred';
const GLASS_ALPHA = 0.65;

// The island: one rounded black shape at the top of the screen that morphs between views.
// Width, height and corner radius are springs; the visible view is centred inside and cross-fades on change.
export class Island {
    constructor(settings, openPrefs) {
        this.settings = settings;
        this._openPrefs = openPrefs;
        this.services = {};
        this.feed = new AudioFeed(settings);
        this._player = null;
        this._art = null;
        this._trackKey = null;
        this._artCancellable = null;
        this._live = new Map();
        this._temp = null;
        this._tempTimer = 0;
        this._hoverTimer = 0;
        this._expanded = false;
        this._scale = 100;
        this._view = null;
        this._visible = false;
        this._pressed = false;
        this._lastStyle = '';
        this._scrollSum = 0;
        this._lastTrackScroll = 0;
        this._clickTimer = 0;
        this._actedInside = false;
        this._mouseSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.peripherals.mouse'});
        this._wasPlaying = null;
        this.lyrics = new Lyrics(settings);
        this.lyrics.connect('changed', () => this._onLyrics(false));
        this.lyrics.connect('line', () => this._onLyrics(true));

        // Blur my Shell's glass sits behind this layer, which shows only under the expanded island.
        // A layer of its own, as Blur my Shell finds its targets when they're added, not later.
        this._glass = new St.Widget({style_class: `justt-glass ${GLASS_REQUEST}`, visible: false, opacity: 0});
        this.timer = new Timer(this, settings);
        this.agenda = new Agenda(this, settings);
        this._page = 'home';
        this._peek = false;
        // The concave corners where the notch meets the top edge
        this._ears = [0, 1].map(side => {
            const ear = new St.DrawingArea({visible: false});
            ear.connect('repaint', a => this._drawEar(a, side));
            return ear;
        });
        this._dots = {mic: '#ff9f0a', camera: '#30d158'};
        this.actor = new St.Widget({
            style_class: 'justt',
            reactive: true,
            track_hover: true,
            clip_to_allocation: true,
            visible: false,
            opacity: 0,
        });
        this._bubble = new St.Widget({
            style_class: 'justt justt-bubble',
            reactive: true,
            visible: false,
            opacity: 0,
            layout_manager: new Clutter.BinLayout(),
        });
        this._bubbleView = new LiveView(this, true);
        this._bubbleView.actor.x_align = this._bubbleView.actor.y_align = Clutter.ActorAlign.CENTER;
        this._bubble.add_child(this._bubbleView.actor);
        this._bubbleShown = false;

        // A separate clock pill beside the island while music covers the panel clock
        this._clockBubble = new ClockBubble(() => {
            if (this._clockBubbleShown)
                this._placeClockBubble();
        });
        this._clockBubble.actor.visible = false;
        this._clockBubble.actor.opacity = 0;
        this._clockBubbleShown = false;

        this._views = {
            compact: new CompactMusicView(this),
            expanded: new ExpandedMusicView(this),
            hud: new HudView(this),
            voice: new VoiceView(this),
            notice: new NoticeView(this),
            notification: new NotificationView(this),
            live: new LiveView(this),
            idle: new IdleView(this),
            home: new HomePage(this),
            timer: new TimerPage(this),
            fitness: new FitnessPage(this),
            controls: new ControlsPage(this),
        };
        this._pages = {music: this._views.expanded, home: this._views.home, timer: this._views.timer,
            fitness: this._views.fitness, controls: this._views.controls};
        for (const view of Object.values(this._views)) {
            view.actor.visible = false;
            view.actor.opacity = 0;
            view.actor.set_pivot_point(0.5, 0.5);
            this.actor.add_child(view.actor);
        }
        for (const [key, color] of Object.entries(this._dots)) {
            const dot = new St.Widget({style: `background-color: ${color}; border-radius: 3px;`, width: 6, height: 6,
                visible: false, opacity: 0});
            dot.set_pivot_point(0.5, 0.5);
            this._dots[key] = dot;
            this.actor.add_child(dot);
        }

        this._w = new Spring(40);
        this._h = new Spring(30);
        this._r = new Spring(15);
        // Size in percent, for the little squash when the island is clicked
        this._s = new Spring(100);
        // How much of the glass shows, in percent
        this._g = new Spring(0);
        // Clock bubble reveal: 0 tucked under the island, 100 popped out beside it
        this._clockReveal = new Spring(0);
        this._timeline = new Clutter.Timeline({actor: this.actor, duration: 1000, repeat_count: -1});
        this._timeline.connect('new-frame', () => this._frame(this._timeline.get_delta() / 1000));

        // At shell shutdown the stage destroys the island before the extension is told; ignore late calls then
        this._gone = false;
        this.actor.connect('destroy', () => {
            this._gone = true;
        });
        this._glass.connect('destroy', () => {
            this._gone = true;
        });
        Main.layoutManager.addTopChrome(this._glass);
        Main.layoutManager.addTopChrome(this.actor);
        this._ears.forEach(ear => Main.layoutManager.addTopChrome(ear));
        Main.layoutManager.addTopChrome(this._bubble);
        Main.layoutManager.addTopChrome(this._clockBubble.actor);
        // The clock rides under the island's edge, so it looks like a piece tearing off the glass
        const chrome = this._clockBubble.actor.get_parent();
        if (chrome && chrome === this.actor.get_parent() && chrome.set_child_below_sibling)
            chrome.set_child_below_sibling(this._clockBubble.actor, this.actor);

        this.actor.connect('notify::hover', () => this._onHover());
        // Seen before any child handles the press, so clicks on the seek bar count too
        this.actor.connect('captured-event', (a, e) => this._onCaptured(e));
        this.actor.connect('button-release-event', (a, e) => this._onClick(e));
        this.actor.connect('scroll-event', (a, e) => this._onScroll(e));
        this._bubble.connect('button-release-event', (a, e) => {
            if (e.get_button() === Clutter.BUTTON_SECONDARY)
                this._openPrefs();
            return Clutter.EVENT_STOP;
        });
        Main.layoutManager.connectObject('monitors-changed', () => this._place(), this);
        global.display.connectObject('in-fullscreen-changed', () => this._update(), this);
        settings.connectObject('changed', () => this._restyle(), this);
        // Blur my Shell can come and go at any time
        let glass = this._hasGlass();
        this._glass.connect('notify::style-class', () => {
            if (this._gone || glass === this._hasGlass())
                return;
            glass = !glass;
            this._apply();
        });
        // Fades in and out together with the island
        this.actor.connect('notify::opacity', () => this._syncGlass());
        this.actor.connect('notify::visible', () => this._syncGlass());
        this._restyle();
        this.timer.start();
    }

    destroy() {
        for (const id of [this._tempTimer, this._hoverTimer, this._clickTimer]) {
            if (id)
                GLib.source_remove(id);
        }
        this._artCancellable?.cancel();
        this._player?.disconnectObject(this);
        this.lyrics.destroy();
        this.timer.destroy();
        this.agenda.destroy();
        this._timeline.stop();
        this.settings.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        global.display.disconnectObject(this);
        this.feed.destroy();
        this.actor.destroy();
        this._glass.destroy();
        this._ears.forEach(ear => ear.destroy());
        this._bubble.destroy();
        this._clockBubble.actor.destroy();
    }

    // ---- What services call

    setMedia(player) {
        if (this._gone) {
            this._player?.disconnectObject(this);
            this._player = null;
            return;
        }
        if (player === this._player)
            return;
        this._player?.disconnectObject(this);
        this._player = player;
        this._trackKey = null;
        player?.connectObject(
            'changed', () => this._syncMedia(),
            'seeked', () => {
                this._views.expanded.refresh();
                this.lyrics.resync();
            }, this);
        this._syncMedia();
    }

    canShowHud() {
        return true;
    }

    hud(opts) {
        this._views.hud.show(opts);
        this._showTemp('hud', this.settings.get_int('hud-duration'));
    }

    // Returns false when the island won't show it (fullscreen), so callers can let GNOME handle it
    notice(opts) {
        if (this._fullscreenHidden() && !opts.important)
            return false;
        this._views.notice.show(opts);
        this._showTemp('notice', opts.duration ?? this.settings.get_int('notice-duration'));
        return true;
    }

    // A notification as a card that grows out of the island, then gives way to whatever was there
    notification(opts) {
        if (this._fullscreenHidden())
            return false;
        const fresh = this._view !== this._views.notification;
        this._views.notification.show(opts);
        this._showTemp('notification', opts.duration ?? this.settings.get_int('notification-duration'));
        if (!fresh)
            this._bounce(true);
        return true;
    }

    // ---- Voice

    get voiceBusy() {
        return this._temp === 'voice';
    }

    showVoice(state, text) {
        if (this._gone)
            return;
        this._views.voice.show(state, text);
        this._showTemp('voice', 120000);
    }

    setVoiceLevel(level) {
        if (this._gone)
            return;
        this._views.voice.setLevel(level);
    }

    hideVoice() {
        if (this._gone || this._temp !== 'voice')
            return;
        if (this._tempTimer) {
            GLib.source_remove(this._tempTimer);
            this._tempTimer = 0;
        }
        this._temp = null;
        this._update();
    }

    setLive(key, item) {
        if (item)
            this._live.set(key, item);
        else if (!this._live.delete(key))
            return;
        this._views.live.show(this._live);
        this._bubbleView.show(this._live);
        if (this._view === this._views.live)
            this.relayout();
        this._update();
    }

    setPrivacy(mic, camera) {
        if (this._gone)
            return;
        for (const [key, on] of [['mic', mic], ['camera', camera]]) {
            const dot = this._dots[key];
            if (on === !!dot._on)
                continue;
            dot._on = on;
            dot.remove_all_transitions();
            if (on) {
                dot.show();
                dot.set({scale_x: 0.2, scale_y: 0.2});
                dot.ease({opacity: 255, scale_x: 1, scale_y: 1, duration: 320, mode: Clutter.AnimationMode.EASE_OUT_BACK});
            } else {
                dot.ease({opacity: 0, scale_x: 0.2, scale_y: 0.2, duration: 180, mode: Clutter.AnimationMode.EASE_IN_QUAD,
                    onComplete: () => dot.hide()});
            }
        }
        this._apply();
        this.relayout();
    }

    setBattery(info) {
        if (this._gone)
            return;
        for (const page of Object.values(this._pages))
            page.tabs.setBattery(info);
        this._views.controls.setBattery(info);
    }

    showPage(page) {
        this._page = page;
        this._update();
    }

    openPrefs() {
        this._openPrefs?.();
    }

    openPage(page) {
        this._setExpanded(true);
        this.showPage(page);
        // Opened from the side bubble: closes by itself unless the pointer comes over
        if (!this.actor.hover)
            this._hoverAfter(4000, () => this._setExpanded(false));
    }

    // A view's content changed size
    relayout() {
        if (this._view)
            this._retarget(this._view);
    }

    // ---- State

    _musicViews() {
        return [this._views.compact, this._views.expanded];
    }

    _hasMusic() {
        return !!this._player && !!this._player.title;
    }

    _fullscreenHidden() {
        return this.settings.get_boolean('hide-in-fullscreen') && !!Main.layoutManager.primaryMonitor?.inFullscreen;
    }

    _syncMedia() {
        if (this._gone)
            return;
        const p = this._player;
        this.feed.playing = !!p?.playing;
        if (p && this._hasMusic()) {
            const key = `${p.title}|${p.artist}|${p.artUrl}`;
            if (key !== this._trackKey) {
                const firstTrack = this._trackKey === null;
                this._peek = !firstTrack && p.playing && this.settings.get_boolean('sneak-peek');
                this._trackKey = key;
                this._loadArt(p.artUrl);
                if (!firstTrack)
                    this._bounce();
                this._views.expanded.refresh();
                this.lyrics.load(p);
            }
            if (p.playing !== this._wasPlaying) {
                this._wasPlaying = p.playing;
                this.lyrics.resync();
            }
            for (const v of this._musicViews())
                v.update(p, this._art);
            if (this._musicViews().includes(this._view))
                this.relayout();
        } else {
            this.lyrics.load(null);
            this._trackKey = null;
            this._wasPlaying = null;
        }
        this._update();
    }

    _onLyrics(fade) {
        this._views.compact.syncLyrics(fade);
        const changed = this._views.expanded.syncLyrics(fade);
        if (this._view === this._views.compact || (changed && this._view === this._views.expanded))
            this.relayout();
    }

    _loadArt(url) {
        this._artCancellable?.cancel();
        const cancellable = this._artCancellable = new Gio.Cancellable();
        loadArt(url, cancellable, art => {
            if (cancellable.is_cancelled())
                return;
            this._art = art;
            if (this._player) {
                for (const v of this._musicViews())
                    v.update(this._player, art);
            }
            this._restyle();
            this._sneakPeek();
        });
    }

    // A new song drops down for a moment with its cover, title and artist
    _sneakPeek() {
        const p = this._player;
        if (!this._peek || !p?.title)
            return;
        this._peek = false;
        if (this._expanded || this._temp || this._view !== this._views.compact)
            return;
        this.notice({icon: this._art?.uri ? Gio.FileIcon.new(Gio.File.new_for_uri(this._art.uri)) : 'audio-x-generic-symbolic',
            title: p.title, subtitle: p.artist || p.album, fullColor: true});
    }

    // A little squash when the song changes
    _bounce(always = false) {
        if (!this._visible || (!always && !this.settings.get_boolean('bounce-on-track-change')))
            return;
        this._w.velocity += 260;
        this._h.velocity -= 60;
        this._timeline.start();
    }

    _showTemp(kind, duration) {
        this._temp = kind;
        if (this._tempTimer)
            GLib.source_remove(this._tempTimer);
        this._tempTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, duration, () => {
            // A notification stays while the pointer rests on it
            if (this._temp === 'notification' && this.actor.hover && this.settings.get_boolean('notification-hold-on-hover'))
                return GLib.SOURCE_CONTINUE;
            this._tempTimer = 0;
            this._temp = null;
            this._update();
            return GLib.SOURCE_REMOVE;
        });
        // Same view again (volume key held): only the size may change
        if (this._view === this._views[kind])
            this.relayout();
        this._update();
    }

    _pickView() {
        if (this._temp)
            return this._views[this._temp];
        if (this._fullscreenHidden())
            return null;
        const resting = this._restingView();
        if (!resting || !this._expanded)
            return resting;
        if (!this.settings.get_boolean('show-pages'))
            return this._hasMusic() ? this._views.expanded : resting;
        return this._pages[this._page === 'music' && !this._hasMusic() ? 'home' : this._page];
    }

    _restingView() {
        if (this._hasMusic())
            return this._views.compact;
        // With the island always there, live activities split off into the side bubble and the island stays as it is
        const bubble = this.settings.get_boolean('show-bubble');
        if (this.settings.get_boolean('always-show') && (bubble || !this._live.size))
            return this._views.idle;
        if (this._live.size)
            return this._views.live;
        return null;
    }

    _update() {
        if (this._gone)
            return;
        const view = this._pickView();
        if (view !== this._view)
            this._switchTo(view);
        this._syncBubble();
        this._syncClockBubble();
    }

    _switchTo(view) {
        const old = this._view;
        this._view = view;
        const big = this._isPage(view);
        this._g.target = big ? 100 : 0;
        for (const page of Object.values(this._pages))
            page.tabs.sync(this.settings.get_boolean('show-pages'), this._hasMusic());
        const speed = this.settings.get_int('animation-speed') / 100;
        if (old) {
            old.actor.remove_all_transitions();
            old.actor.ease({
                opacity: 0,
                scale_x: big ? 1.1 : 0.82,
                scale_y: big ? 1.1 : 0.82,
                duration: Math.round(110 / speed),
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (this._view !== old)
                        old.actor.hide();
                },
            });
        }
        if (!view) {
            this._setVisible(false);
            return;
        }
        view.actor.remove_all_transitions();
        view.actor.show();
        view.actor.set({opacity: 0, scale_x: big ? 0.8 : 1.12, scale_y: big ? 0.8 : 1.12});
        view.actor.ease({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            delay: Math.round((old ? 90 : 60) / speed),
            duration: Math.round(280 / speed),
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        this._setVisible(true);
        this._retarget(view);
    }

    _isPage(view) {
        return Object.values(this._pages).includes(view);
    }

    _setVisible(visible) {
        if (visible === this._visible) {
            if (!visible)
                this._retargetHidden();
            return;
        }
        this._visible = visible;
        this.actor.remove_transition('opacity');
        if (visible) {
            // Grows out of a small dot
            const h = this.settings.get_int('compact-art-size');
            this._w.jump(h * 0.8);
            this._h.jump(h * 0.6);
            this._r.jump(h * 0.3);
            this.actor.show();
            this.actor.ease({opacity: 255, duration: 180, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        } else {
            this._retargetHidden();
            this.actor.ease({
                opacity: 0,
                duration: 260,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => {
                    if (!this._visible)
                        this.actor.hide();
                },
            });
        }
        this._timeline.start();
    }

    _retargetHidden() {
        const h = this.settings.get_int('compact-art-size') * 0.6;
        this._w.target = h * 1.3;
        this._h.target = h;
        this._r.target = h / 2;
        this._timeline.start();
    }

    // Measures the view and sends the springs toward its size
    _retarget(view) {
        const [top, padRight, bottom, left] = view.padding();
        // Room for the privacy dots; in the pages they sit in the row of tabs
        const dots = Object.values(this._dots).filter(dot => dot._on).length;
        const right = padRight + (dots && !this._isPage(view) ? dots * 9 + 2 : 0);
        // Forget the size set while animating, or the view would measure as that size
        view.actor.set_size(view.fixedWidth ?? -1, -1);
        const [, nw] = view.actor.get_preferred_width(-1);
        const [, nh] = view.actor.get_preferred_height(nw);
        let width = nw + left + right;
        const height = nh + top + bottom;
        if (view === this._views.compact)
            width = Math.max(width, this.settings.get_int('compact-min-width'));
        // Stretched wider than its content: the content spreads out, cover at one end and visualizer at the other
        const spread = view === this._views.compact ? width - left - right : nw;
        view._metrics = {nw: spread, nh, top, left, width, height};
        this._w.target = width;
        this._h.target = height;
        const notch = this.settings.get_boolean('attach-to-top');
        this._r.target = view.radius ? view.radius(height) : view.expanded ? Math.min(this.settings.get_int('expanded-radius'), height / 2)
            : notch ? Math.min(height / 2, height > 40 ? 18 : 10) : height / 2;
        this._timeline.start();
    }

    _frame(dt) {
        const springs = [this._w, this._h, this._r, this._s, this._g, this._clockReveal];
        springs.forEach(s => s.advance(dt));
        this._apply();
        if (this._clockReveal.target === 0 && this._clockReveal.settled && this._clockBubble.actor.visible)
            this._clockBubble.actor.hide();
        // The pill waited for the island's edge to cover it; start peeling once it fits
        if (this._clockPending && this._clockBubbleShown && (this._clockFits() || springs.every(s => s.settled))) {
            this._clockPending = false;
            this._syncClockBubble();
        }
        if (springs.every(s => s.settled))
            this._timeline.stop();
    }

    _apply() {
        const W = Math.max(1, Math.round(this._w.value));
        const H = Math.max(1, Math.round(this._h.value));
        const R = Math.max(0, Math.min(Math.round(this._r.value), Math.floor(Math.min(W, H) / 2)));
        this.actor.set_size(W, H);
        const attach = this.settings.get_boolean('attach-to-top');
        const scale = Math.round(this._s.value * 10) / 1000;
        if (scale !== this._scale) {
            this._scale = scale;
            this.actor.set_pivot_point(0.5, attach ? 0 : 0.5);
            this.actor.set_scale(scale, scale);
        }
        const radius = `border-radius: ${attach ? `0 0 ${R}px ${R}px` : `${R}px`};`;
        // Blur my Shell rounds all four corners alike, so in notch style the top ones go off the screen
        const above = this._glassAbove = attach ? R : 0;
        const glassStyle = `border-radius: ${R}px;`;
        if (glassStyle !== this._glassRadius) {
            this._glassRadius = glassStyle;
            this._glass.style = glassStyle;
        }
        this._glass.set_size(W, H + above);
        this._glass.set_pivot_point(0.5, attach ? above / (H + above) : 0.5);
        this._glass.set_scale(scale, scale);
        this._syncGlass();
        const style = `${radius}${this._surface(this._glassAmount())}`;
        if (style !== this._lastStyle) {
            this._lastStyle = style;
            this.actor.style = style;
        }
        let dotX = this._isPage(this._view) ? W - 116 : W - 18;
        for (const dot of Object.values(this._dots)) {
            dot.set_position(dotX, Math.round(Math.min(H / 2, 16) - 3));
            if (dot._on)
                dotX -= 9;
        }
        for (const view of Object.values(this._views)) {
            const m = view._metrics;
            if (!view.actor.visible || !m)
                continue;
            view.actor.set_size(m.nw, m.nh);
            view.actor.set_position(Math.round((W - m.width) / 2 + m.left), Math.round((H - m.height) / 2 + m.top));
        }
        this._place();
        this._applyClockReveal();
    }

    // The clock pill tears out from under the island's left edge, stretching as it goes, then docks back into it
    _applyClockReveal() {
        const actor = this._clockBubble.actor;
        if (!actor.visible)
            return;
        const p = Math.max(0, Math.min(1.25, this._clockReveal.value / 100));
        // Only fade while it is still tucked behind the island, so a see-through island shows no ghost
        const opaque = this.settings.get_int('background-opacity') >= 100;
        actor.opacity = opaque ? 255 : Math.round(255 * Math.min(1, Math.max(0, (p - 0.06) / 0.14)));
        // Elastic pull along the way, squash as it docks back in
        const pull = Math.max(-0.12, Math.min(0.12, this._clockReveal.velocity * 0.00012));
        actor.set_scale(1 + pull, 1 - pull * 0.5);
        actor.translation_x = (actor.width + BUBBLE_GAP) * (1 - p);
    }

    // The island has to cover the pill before it starts sliding out from behind it
    _clockFits() {
        const actor = this._clockBubble.actor;
        const [, nw] = actor.get_preferred_width(-1);
        return this.actor.width >= Math.max(nw, actor.width) + 2;
    }

    _place() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        const attach = this.settings.get_boolean('attach-to-top');
        const x = Math.round(monitor.x + (monitor.width - this.actor.width) / 2 + this.settings.get_int('horizontal-offset'));
        const y = monitor.y + (attach ? 0 : this.settings.get_int('top-offset'));
        this.actor.set_position(x, y);
        this._glass.set_position(x, y - (this._glassAbove ?? 0));
        this._placeEars(monitor.y, x + this.actor.width / 2);
        if (this._bubble.visible) {
            // A circle as tall as the closed island, lined up with its top row when the island is open
            const row = Math.min(this.actor.height, Math.max(BUBBLE_MIN, this.settings.get_int('compact-art-size') + 8));
            const [, pw] = this._bubbleView.actor.get_preferred_width(-1);
            const [, ph] = this._bubbleView.actor.get_preferred_height(pw);
            const bh = Math.max(ph + 8, row);
            const bw = Math.max(pw + 8, bh);
            this._bubble.set_size(bw, bh);
            this._bubble.set_position(x + this.actor.width + BUBBLE_GAP + (this._ears[1]._allowed ? Math.round(this._ears[1].width * 0.7) : 0), Math.round(y + (row - bh) / 2));
            const style = `border-radius: ${Math.round(bh / 2)}px;${this._surface(0)}`;
            if (style !== this._bubbleStyle) {
                this._bubbleStyle = style;
                this._bubble.style = style;
            }
        }
        this._placeClockBubble();
    }

    _hasGlass() {
        return this._glass.has_style_class_name(GLASS_PRESENT);
    }

    _placeEars(top, centre) {
        const size = Math.round(Math.max(6, Math.min(16, this._r.value * 0.6)));
        const half = this.actor.width * this.actor.scale_x / 2;
        const on = this.settings.get_boolean('attach-to-top') && this.settings.get_boolean('notch-ears');
        const fill = this._fill?.(this._glassAmount());
        const key = `${fill}`;
        this._ears.forEach((ear, side) => {
            ear._allowed = on;
            ear.visible = on && this.actor.visible;
            ear.opacity = this.actor.opacity;
            ear.set_size(size, size);
            ear.set_position(Math.round(side ? centre + half : centre - half - size), top);
        });
        if (key !== this._earKey) {
            this._earKey = key;
            this._ears.forEach(ear => ear.queue_repaint());
        }
    }

    _drawEar(area, side) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const [r, g, b, a] = this._fill(this._glassAmount());
        cr.setSourceRGBA(r, g, b, a);
        if (side) {
            cr.translate(w, 0);
            cr.scale(-1, 1);
        }
        cr.moveTo(0, 0);
        cr.lineTo(w, 0);
        cr.lineTo(w, h);
        cr.arcNegative(0, h, w, 0, -Math.PI / 2);
        cr.fill();
        cr.$dispose();
    }

    // 0: solid, as when closed. 1: the expanded island's glass
    _glassAmount() {
        return this._hasGlass() ? Math.max(0, Math.min(1, this._g.value / 100)) : 0;
    }

    _syncGlass() {
        if (this._gone)
            return;
        // The glass is fully there early on, so the surface thins out over it rather than over the bare screen
        const opacity = Math.round(this.actor.opacity * Math.min(1, this._g.value / 25));
        this._glass.visible = this.actor.visible && opacity > 0;
        this._glass.opacity = Math.max(0, opacity);
        this._ears.forEach(ear => {
            ear.visible = !!ear._allowed && this.actor.visible;
            ear.opacity = this.actor.opacity;
        });
    }

    _syncBubble() {
        const want = this.settings.get_boolean('show-bubble') && this._live.size > 0 && !!this._view &&
            this._view !== this._views.live;
        if (want === this._bubbleShown)
            return;
        this._bubbleShown = want;
        this._bubble.remove_all_transitions();
        const speed = this.settings.get_int('animation-speed') / 100;
        if (want) {
            // Splits off the island: starts tucked under its right end and springs out sideways
            this._bubble.show();
            this._bubbleStyle = '';
            this._place();
            const [bw] = this._bubble.get_size();
            this._bubble.set_pivot_point(0, 0.5);
            this._bubble.set({translation_x: -(bw + BUBBLE_GAP), scale_x: 0.5, scale_y: 0.5, opacity: 0});
            this._bubble.ease({translation_x: 0, scale_x: 1, scale_y: 1, opacity: 255,
                duration: Math.round(520 / speed), mode: Clutter.AnimationMode.EASE_OUT_BACK});
            // The island gives a little squeeze as the bubble pops out of it
            if (this._visible) {
                this._w.velocity -= 220;
                this._h.velocity += 40;
                this._timeline.start();
            }
        } else {
            // Merges back in
            const [bw] = this._bubble.get_size();
            this._bubble.ease({translation_x: -(bw + BUBBLE_GAP), scale_x: 0.5, scale_y: 0.5, opacity: 0,
                duration: Math.round(320 / speed), mode: Clutter.AnimationMode.EASE_IN_BACK,
                onComplete: () => {
                    this._bubble.hide();
                    this._bubble.translation_x = 0;
                    if (this._visible) {
                        this._w.velocity += 160;
                        this._timeline.start();
                    }
                }});
        }
    }

    // The clock follows the music, since the island covers GNOME's top-bar clock
    _syncClockBubble() {
        if (this._gone)
            return;
        const want = this.settings.get_boolean('show-clock-island') && this._hasMusic() &&
            this._visible && !this._fullscreenHidden();
        if (want === this._clockBubbleShown) {
            if (want)
                this._placeClockBubble();
            return;
        }
        this._clockBubbleShown = want;
        const actor = this._clockBubble.actor;
        if (want) {
            this._place();
            if (!this._clockFits()) {
                // Still growing into its resting shape: peel out once the edge covers the pill
                this._clockPending = true;
                return;
            }
            this._clockPending = false;
            if (!actor.visible) {
                this._clockReveal.jump(0);
                actor.show();
                this._applyClockReveal();
            }
            actor.set_pivot_point(1, 0.5);
            this._clockReveal.target = 100;
            // The island gives as the piece tears off
            if (this._visible) {
                this._w.velocity -= 190;
                this._h.velocity += 30;
            }
            this._timeline.start();
        } else if (actor.visible) {
            this._clockReveal.target = 0;
            // And takes the piece back with a small bump
            if (this._visible) {
                this._w.velocity += 150;
                this._h.velocity -= 25;
            }
            this._timeline.start();
        }
    }

    _placeClockBubble() {
        if (this._gone || (!this._clockBubbleShown && !this._clockBubble.actor.visible))
            return;
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        const actor = this._clockBubble.actor;
        // Line the clock up with the island's top row, like the activity bubble
        const row = Math.min(this.actor.height, Math.max(BUBBLE_MIN, this.settings.get_int('compact-art-size') + 8));
        const [, nw] = actor.get_preferred_width(-1);
        const [, nh] = actor.get_preferred_height(nw);
        const bh = Math.max(nh, row);
        const bw = Math.max(nw, bh);
        actor.set_size(bw, bh);
        let x = Math.round(this.actor.x - BUBBLE_GAP - bw);
        if (x < monitor.x + 8)
            x = Math.round(Math.min(this.actor.x + this.actor.width + BUBBLE_GAP, monitor.x + monitor.width - bw - 8));
        const y = Math.round(this.actor.y + Math.max(0, (row - bh) / 2));
        actor.set_position(x, y);
        const style = `border-radius: ${Math.round(bh / 2)}px;${this._surface(0)}`;
        if (style !== this._clockBubbleStyle) {
            this._clockBubbleStyle = style;
            actor.style = style;
        }
    }

    // Colours, sizes and every view's look from the settings (and the cover's palette)
    _restyle() {
        const s = this.settings;
        const palette = this._art?.palette;
        const vivid = palette?.vivid;
        const accent = vivid && s.get_boolean('accent-from-art') ? accentFrom(vivid) : parseHex(s.get_string('accent-color'));
        const bgBase = vivid && s.get_boolean('background-from-art') ? backgroundFrom(vivid) : parseHex(s.get_string('background-color'), [0, 0, 0]);
        const text = parseHex(s.get_string('text-color'));
        const alpha = s.get_int('background-opacity') / 100;
        const outline = s.get_boolean('outline') ? ` border: 1px solid ${toCss(text, 0.16)};` : '';
        const glassAlpha = Math.min(alpha, GLASS_ALPHA);
        this._fill = glass => [...bgBase, alpha + (glassAlpha - alpha) * glass];
        this._surface = glass =>
            ` background-color: ${toCss(bgBase, alpha + (glassAlpha - alpha) * glass)}; color: ${toHex(text)};${outline}`;
        this._lastStyle = '';
        this._bubbleStyle = '';
        const speed = s.get_int('animation-speed') / 100, bounce = s.get_int('bounciness') / 100;
        [this._w, this._h, this._r].forEach(sp => sp.configure(speed, bounce));
        this._g.configure(speed, 0);
        this._clockReveal.configure(speed * 1.1, Math.min(1, bounce * 0.85));
        // The click squash is quicker and springier than the shape, so it reads as a bounce
        this._s.configure(speed * 1.6, 1);
        this._s.damping = 2 * Math.sqrt(this._s.stiffness) * Math.max(0.2, 0.55 - 0.35 * bounce);
        const colors = {accent, text, background: bgBase};
        for (const view of Object.values(this._views))
            view.restyle(colors);
        this._bubbleView.restyle(colors);
        this._update();
        if (this._view)
            this._retarget(this._view);
        else
            this._apply();
    }

    // ---- Pointer

    _clearHoverTimer() {
        if (this._hoverTimer)
            GLib.source_remove(this._hoverTimer);
        this._hoverTimer = 0;
    }

    _hoverAfter(delay, callback) {
        this._clearHoverTimer();
        this._hoverTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(1, delay), () => {
            this._hoverTimer = 0;
            callback();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Hover opens the full view; leaving closes it
    _onHover() {
        this._clearHoverTimer();
        if (!this.actor.hover) {
            this._squash(false);
            this._hoverAfter(this.settings.get_int('hover-close-delay'), () => {
                this._setExpanded(false);
                this._forgetAction();
            });
            return;
        }
        this._syncScale();
        this._scheduleExpand();
    }

    // Once the pointer is really gone, hovering may expand again. The island changing size (volume bar, shrink on
    // hover) also makes the pointer leave and come back, so wait until it's back to its resting shape.
    _forgetAction() {
        if (!this._actedInside)
            return;
        this._hoverAfter(400, () => {
            if (this._temp)
                this._forgetAction();
            else
                this._actedInside = false;
        });
    }

    _scheduleExpand() {
        if (this._expanded || this.settings.get_string('expand-on') === 'click')
            return;
        this._hoverAfter(this.settings.get_int('hover-open-delay'), () => {
            if (!this._actedInside)
                this._setExpanded(true);
        });
    }

    // Clicking or scrolling means the pointer is there to act, not to look: hold off hover-expanding until it leaves
    _onCaptured(event) {
        const type = event.type();
        if (type === Clutter.EventType.BUTTON_PRESS || type === Clutter.EventType.SCROLL) {
            if (!this._expanded) {
                this._actedInside = true;
                if (this.actor.hover)
                    this._clearHoverTimer();
            }
        }
        if (type === Clutter.EventType.BUTTON_PRESS) {
            if (!this._onControl(event))
                this._squash(true);
        } else if (type === Clutter.EventType.BUTTON_RELEASE) {
            this._squash(false);
        }
        return Clutter.EVENT_PROPAGATE;
    }

    // True when the press is on a button or the seek bar inside the island, which have their own feedback
    _onControl(event) {
        let actor = global.stage.get_event_actor(event);
        while (actor && actor !== this.actor) {
            if (actor.reactive)
                return true;
            actor = actor.get_parent();
        }
        return false;
    }

    // Pressed: shrinks a touch. Released: springs back with a little overshoot
    // Size the island settles at: a little smaller (or bigger) while the pointer rests on the closed island
    _restScale() {
        if (this._expanded || !this.actor.hover)
            return 100;
        return 100 + this.settings.get_int('hover-scale');
    }

    _syncScale() {
        const rest = this._restScale();
        if (!this._visible || this._s.target === rest || this._pressed)
            return;
        this._s.target = rest;
        this._timeline.start();
    }

    _squash(down) {
        this._pressed = down && this.settings.get_boolean('click-bounce');
        if (!this._visible)
            return;
        if (this._pressed) {
            this._s.target = this._restScale() - 6;
            this._s.velocity -= 90;
            this._timeline.start();
        } else {
            this._syncScale();
        }
    }

    _setExpanded(expanded) {
        if (expanded === this._expanded) {
            this._update();
            return;
        }
        this._expanded = expanded;
        if (expanded) {
            this._page = this._hasMusic() ? 'music' : this.timer.kind ? 'timer' : 'home';
            // A passing notice or volume bar makes way
            if (this._temp && this._temp !== 'notification')
                this._dismissTemp();
        }
        this._update();
        this._syncScale();
    }

    _onClick(event) {
        const button = event.get_button();
        if (button === Clutter.BUTTON_SECONDARY) {
            this._runAction(this.settings.get_string('right-click'));
            return Clutter.EVENT_STOP;
        }
        if (button === Clutter.BUTTON_MIDDLE) {
            this._runAction(this.settings.get_string('middle-click'));
            return Clutter.EVENT_STOP;
        }
        if (button !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        for (const kind of ['notice', 'notification']) {
            if (this._view === this._views[kind] && this._views[kind].onClick) {
                this._views[kind].onClick();
                this._dismissTemp();
                return Clutter.EVENT_STOP;
            }
        }
        if (this._view === this._views.idle || this._view === this._views.live) {
            if (this.settings.get_string('expand-on') === 'click')
                this._setExpanded(true);
            return Clutter.EVENT_STOP;
        }
        if (!this._musicViews().includes(this._view))
            return Clutter.EVENT_STOP;
        const double = this.settings.get_string('double-click');
        if (double === 'none') {
            this._singleClick();
            return Clutter.EVENT_STOP;
        }
        // Wait a moment: a second click turns it into a double click
        if (this._clickTimer) {
            GLib.source_remove(this._clickTimer);
            this._clickTimer = 0;
            this._runAction(double);
            return Clutter.EVENT_STOP;
        }
        const interval = this._mouseSettings.get_int('double-click') || 400;
        this._clickTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, interval, () => {
            this._clickTimer = 0;
            this._singleClick();
            return GLib.SOURCE_REMOVE;
        });
        return Clutter.EVENT_STOP;
    }

    _singleClick() {
        const resting = this._view === this._views.compact;
        if (resting && this.settings.get_string('expand-on') !== 'hover')
            this._setExpanded(true);
        else if (this._musicViews().includes(this._view))
            this._runAction(this.settings.get_string('click-action'));
    }

    _dismissTemp() {
        if (this._tempTimer)
            GLib.source_remove(this._tempTimer);
        this._tempTimer = 0;
        this._temp = null;
        this._update();
    }

    _runAction(action) {
        const p = this._player;
        switch (action) {
        case 'play-pause':
            p?.playPause();
            break;
        case 'next':
            p?.next();
            break;
        case 'previous':
            p?.previous();
            break;
        case 'open-player':
            p?.raise();
            break;
        case 'expand':
            if (this._hasMusic())
                this._setExpanded(!this._expanded);
            break;
        case 'settings':
            this._openPrefs();
            break;
        }
    }

    _onScroll(event) {
        const action = this.settings.get_string('scroll-action');
        if (action === 'none')
            return Clutter.EVENT_PROPAGATE;
        // A wheel notch arrives twice: as a discrete event and as an emulated copy
        // (smooth from discrete or the reverse). Count only the real one.
        if (event.is_pointer_emulated())
            return Clutter.EVENT_STOP;
        let step = 0;
        const direction = event.get_scroll_direction();
        if (direction === Clutter.ScrollDirection.UP)
            step = 1;
        else if (direction === Clutter.ScrollDirection.DOWN)
            step = -1;
        else if (direction === Clutter.ScrollDirection.SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();
            // Two fingers sideways: next or previous song
            if (Math.abs(dx) > Math.abs(dy) && this.settings.get_boolean('swipe-tracks')) {
                this._swipe(dx);
                return Clutter.EVENT_STOP;
            }
            this._scrollSum -= dy;
            if (Math.abs(this._scrollSum) >= 1) {
                step = Math.sign(this._scrollSum);
                this._scrollSum = 0;
            }
        }
        if (!step)
            return Clutter.EVENT_STOP;
        if (action === 'volume') {
            this._nudgeVolume(step);
        } else if (action === 'track' && this._player) {
            const now = GLib.get_monotonic_time();
            if (now - this._lastTrackScroll > 450000) {
                this._lastTrackScroll = now;
                if (step > 0)
                    this._player.previous();
                else
                    this._player.next();
            }
        }
        return Clutter.EVENT_STOP;
    }

    _swipe(dx) {
        const now = GLib.get_monotonic_time();
        if (now - (this._swipeAt ?? 0) > 300000)
            this._swipeSum = 0;
        this._swipeAt = now;
        this._swipeSum += dx;
        // One song per swipe
        if (Math.abs(this._swipeSum) < 4 || now - this._lastTrackScroll < 700000 || !this._player)
            return;
        this._lastTrackScroll = now;
        if (this._swipeSum > 0)
            this._player.next();
        else
            this._player.previous();
        this._swipeSum = 0;
    }

    _nudgeVolume(step) {
        const control = Volume.getMixerControl();
        const sink = control?.get_default_sink();
        if (!sink)
            return;
        const max = control.get_vol_max_norm();
        const value = Math.max(0, Math.min(max, sink.volume + step * max * this.settings.get_int('volume-step') / 100));
        sink.volume = value;
        sink.push_volume();
        if (sink.is_muted && value > 0)
            sink.change_is_muted(false);
        const level = value / max;
        const icon = level === 0 ? 'audio-volume-muted-symbolic'
            : level < 0.34 ? 'audio-volume-low-symbolic'
                : level < 0.67 ? 'audio-volume-medium-symbolic' : 'audio-volume-high-symbolic';
        this.hud({icon, level});
    }
}
