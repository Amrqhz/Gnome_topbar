/**
 * Floating Pill Top Bar  v4.2
 * UUID: floating-pill@amrqhz.github.io
 *
 * Fixes in v4.2:
 *  - Pill stays fixed at top — only hides for true fullscreen, NOT maximized windows.
 *  - get_maximized() replaced with is_fullscreen() only (cross-version safe).
 *  - Expanded width grows when any MPRIS media player is active (W_EXPANDED_MEDIA).
 *  - Quick settings / panel menus keep pill expanded via menuManager check.
 */

import St from 'gi://St';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// ── tuneable ──────────────────────────────────────────────────────────────────
const TOP_MARGIN = 8;    // px from top of screen
const PILL_H = 36;   // pill height
const W_COLLAPSED = 220;  // collapsed (clock only)
const W_EXPANDED = 660;  // expanded, no media player
const W_EXPANDED_MEDIA = 850;  // expanded with active media player
const ANIM_MS = 280;  // expand/collapse animation ms
const FADE_MS = 200;  // side-content fade ms
const POLL_MS = 50;   // pointer poll interval ms
const COLLAPSE_GRACE = 500;  // ms after pointer leaves before collapsing
// ─────────────────────────────────────────────────────────────────────────────

export default class FloatingPillExtension extends Extension {

    enable() {
        this._panel = Main.panel;
        this._panelBox = Main.layoutManager.panelBox;
        this._leftBox = this._panel._leftBox;
        this._rightBox = this._panel._rightBox;
        this._centerBox = this._panel._centerBox;

        this._expanded = false;
        this._leaveAt = null;
        this._tweenId = null;
        this._pollId = null;
        this._mprisIds = [];
        this._mprisMap = new Map();
        this._hasMedia = false;

        this._origWidth = this._panelBox.width;
        this._origHeight = this._panelBox.height;
        this._origX = this._panelBox.x;
        this._origY = this._panelBox.y;

        this._panel.add_style_class_name('fp-panel');

        this._applySize(W_COLLAPSED, true);
        this._setSideVisibility(false, true);

        this._buildMediaWidget();

        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS,
            () => { this._tick(); return GLib.SOURCE_CONTINUE; });

        this._guardId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
            if (!this._tweenId) this._applySize(
                this._expanded ? this._expandedWidth() : W_COLLAPSED, true);
            return GLib.SOURCE_CONTINUE;
        });

        this._startMpris();

        this._monitorId = Main.layoutManager.connect(
            'monitors-changed', () => this._applySize(
                this._expanded ? this._expandedWidth() : W_COLLAPSED, true));

        this._workspaceManager = global.workspace_manager;

        this._windowTrackerId = global.display.connect(
            'notify::focus-window', () => this._updateVisibility());

        this._wsChangedId = this._workspaceManager.connect(
            'active-workspace-changed', () => this._updateVisibility());

        this._restackedId = global.display.connect(
            'restacked', () => this._updateVisibility());

        this._updateVisibility();
    }

    disable() {
        [this._pollId, this._guardId, this._tweenId].forEach(id => {
            if (id) GLib.source_remove(id);
        });
        this._pollId = this._guardId = this._tweenId = null;

        if (this._monitorId)
            Main.layoutManager.disconnect(this._monitorId);

        if (this._windowTrackerId)
            global.display.disconnect(this._windowTrackerId);
        if (this._wsChangedId && this._workspaceManager)
            this._workspaceManager.disconnect(this._wsChangedId);
        if (this._restackedId)
            global.display.disconnect(this._restackedId);

        this._windowTrackerId = this._wsChangedId = this._restackedId = null;
        this._workspaceManager = null;

        this._stopMpris();
        this._destroyMediaWidget();

        this._panel.remove_style_class_name('fp-panel');
        this._panel.remove_style_class_name('fp-collapsed');
        this._panel.remove_style_class_name('fp-expanded');

        this._leftBox.show();
        this._leftBox.opacity = 255;
        this._rightBox.show();
        this._rightBox.opacity = 255;

        this._panelBox.show();
        this._panelBox.opacity = 255;

        const m = Main.layoutManager.primaryMonitor;
        if (m) {
            this._panelBox.set_position(m.x, m.y);
            this._panelBox.set_size(m.width, this._origHeight || -1);
        }

        this._panel = this._panelBox = this._leftBox =
            this._rightBox = this._centerBox = null;
    }

    // ── helpers ───────────────────────────────────────────────────────────────

    _expandedWidth() {
        return this._hasMedia ? W_EXPANDED_MEDIA : W_EXPANDED;
    }

    // ── geometry ──────────────────────────────────────────────────────────────
    _getReservedPanelHeight() {
        return Main.panel?.height ?? 48;
    }
    _applySize(w, instant = false) {
        const m = Main.layoutManager.primaryMonitor;
        if (!m || !this._panelBox) return;

        const reservedH = this._getReservedPanelHeight();
        const x = m.x + Math.floor((m.width - w) / 2);
        const y = m.y;

        if (instant) {
            this._panelBox.set_size(w, reservedH);
            this._panelBox.set_position(x, y);
        }
    }

    _tweenTo(targetW) {
        const m = Main.layoutManager.primaryMonitor;
        if (!m || !this._panelBox) return;

        if (this._tweenId) {
            GLib.source_remove(this._tweenId);
            this._tweenId = null;
        }

        const reservedH = this._getReservedPanelHeight();
        const startW = this._panelBox.width || W_COLLAPSED;
        const startX = this._panelBox.x;
        const endX = m.x + Math.floor((m.width - targetW) / 2);
        const endY = m.y;
        const t0 = GLib.get_monotonic_time() / 1000;

        this._tweenId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            if (!this._panelBox) return GLib.SOURCE_REMOVE;
            const p = Math.min((GLib.get_monotonic_time() / 1000 - t0) / ANIM_MS, 1);
            const e = 1 - Math.pow(2, -10 * p);
            const w = Math.round(startW + (targetW - startW) * e);
            const x = Math.round(startX + (endX - startX) * e);

            this._panelBox.set_size(w, reservedH);
            this._panelBox.set_position(x, endY);

            if (p >= 1) {
                this._tweenId = null;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    // ── window visibility — fullscreen only ───────────────────────────────────

    _updateVisibility() {
        if (!this._panelBox) return;

        const ws = global.workspace_manager.get_active_workspace();
        const windows = ws.list_windows();
        const primary = Main.layoutManager.primaryIndex;

        // Only hide for true fullscreen — maximized windows keep the pill visible
        const shouldHide = windows.some(win => {
            try {
                if (win.get_monitor() !== primary) return false;
                if (win.minimized) return false;
                return win.is_fullscreen();
            } catch (_) { return false; }
        });

        if (shouldHide) {
            this._panelBox.ease({
                opacity: 0,
                duration: 180,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => { if (this._panelBox) this._panelBox.hide(); },
            });
        } else {
            this._panelBox.show();
            this._panelBox.ease({
                opacity: 255,
                duration: 180,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
    }

    // ── collapse / expand ─────────────────────────────────────────────────────

    _expand() {
        if (this._expanded) return;
        this._expanded = true;
        this._panel.remove_style_class_name('fp-collapsed');
        this._panel.add_style_class_name('fp-expanded');
        this._setSideVisibility(true, false);
        this._tweenTo(this._expandedWidth());
    }

    _collapse() {
        if (!this._expanded) return;
        this._expanded = false;
        this._panel.remove_style_class_name('fp-expanded');
        this._panel.add_style_class_name('fp-collapsed');
        this._setSideVisibility(false, false);
        this._tweenTo(W_COLLAPSED);
    }

    _setSideVisibility(show, instant) {
        const dur = instant ? 0 : FADE_MS;
        const mode = show
            ? Clutter.AnimationMode.EASE_OUT_QUAD
            : Clutter.AnimationMode.EASE_IN_QUAD;

        if (show) {
            this._leftBox.show();
            this._rightBox.show();
        }

        this._leftBox.ease({
            opacity: show ? 255 : 0,
            duration: dur, mode,
            onComplete: () => { if (!show && this._leftBox) this._leftBox.hide(); },
        });
        this._rightBox.ease({
            opacity: show ? 255 : 0,
            duration: dur, mode,
            onComplete: () => { if (!show && this._rightBox) this._rightBox.hide(); },
        });
    }

    // ── pointer poll ──────────────────────────────────────────────────────────

    _tick() {
        if (!this._panelBox) return;
        const [px, py] = global.get_pointer();
        const inside = this._hitTest(px, py);

        if (inside) {
            this._leaveAt = null;
            if (!this._expanded) this._expand();
        } else if (this._expanded) {
            if (this._leaveAt === null) {
                this._leaveAt = GLib.get_monotonic_time() / 1000;
            } else if ((GLib.get_monotonic_time() / 1000 - this._leaveAt) * 1000 >= COLLAPSE_GRACE) {
                this._leaveAt = null;
                this._collapse();
            }
        } else {
            this._leaveAt = null;
        }
    }

    _hitTest(px, py) {
        if (!this._panelBox) return false;
        try {
            const x = this._panelBox.x;
            const y = this._panelBox.y;
            const w = this._panelBox.width;
            const h = this._panelBox.height;

            if (px >= x && px <= x + w && py >= y && py <= y + h + 10)
                return true;

            // Keep expanded while any panel menu is open (quick settings, calendar…)
            const mm = Main.panel.menuManager;
            if (mm && mm.activeMenu && mm.activeMenu.isOpen)
                return true;

            return false;
        } catch (_) { return false; }
    }

    // ── media widget ──────────────────────────────────────────────────────────

    _buildMediaWidget() {
        this._mediaBin = new St.BoxLayout({
            style_class: 'fp-media',
            vertical: false,
            reactive: false,
            x_expand: false,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._mediaDot = new St.Label({
            style_class: 'fp-media-dot',
            text: '●',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._mediaTitle = new St.Label({
            style_class: 'fp-media-title',
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._mediaTitle.clutter_text.ellipsize = 3;

        this._mediaSep = new St.Label({
            style_class: 'fp-media-sep',
            text: '·',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._mediaArtist = new St.Label({
            style_class: 'fp-media-artist',
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._mediaArtist.clutter_text.ellipsize = 3;

        this._mediaBin.add_child(this._mediaDot);
        this._mediaBin.add_child(this._mediaTitle);
        this._mediaBin.add_child(this._mediaSep);
        this._mediaBin.add_child(this._mediaArtist);
        this._mediaBin.hide();

        this._leftBox.insert_child_at_index(this._mediaBin, 0);
    }

    _destroyMediaWidget() {
        if (this._mediaBin) {
            this._mediaBin.get_parent()?.remove_child(this._mediaBin);
            this._mediaBin.destroy();
        }
        this._mediaBin = this._mediaDot = this._mediaTitle =
            this._mediaSep = this._mediaArtist = null;
    }

    // ── MPRIS ─────────────────────────────────────────────────────────────────

    _startMpris() {
        this._mprisMap = new Map();

        const subId = Gio.DBus.session.signal_subscribe(
            null, 'org.freedesktop.DBus', 'NameOwnerChanged',
            '/org/freedesktop/DBus', null, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _sg, params) => {
                const [name, , newOwner] = params.deepUnpack();
                if (!name.startsWith('org.mpris.MediaPlayer2.')) return;
                if (newOwner) this._connectMpris(name);
                else this._disconnectMpris(name);
            });
        this._mprisSubId = subId;

        Gio.DBus.session.call(
            'org.freedesktop.DBus', '/org/freedesktop/DBus',
            'org.freedesktop.DBus', 'ListNames',
            null, new GLib.VariantType('(as)'),
            Gio.DBusCallFlags.NONE, -1, null,
            (conn, res) => {
                try {
                    const [names] = conn.call_finish(res).deepUnpack();
                    names.filter(n => n.startsWith('org.mpris.MediaPlayer2.'))
                        .forEach(n => this._connectMpris(n));
                } catch (_) { }
            });
    }

    _stopMpris() {
        if (this._mprisSubId) {
            Gio.DBus.session.signal_unsubscribe(this._mprisSubId);
            this._mprisSubId = null;
        }
        this._mprisMap.clear();
    }

    _connectMpris(bus) {
        if (this._mprisMap.has(bus)) return;
        const xml = `<node><interface name="org.mpris.MediaPlayer2.Player">
            <property name="Metadata" type="a{sv}" access="read"/>
            <property name="PlaybackStatus" type="s" access="read"/>
        </interface></node>`;
        try {
            const P = Gio.DBusProxy.makeProxyWrapper(xml);
            new P(Gio.DBus.session, bus, '/org/mpris/MediaPlayer2', (proxy, err) => {
                if (err) return;
                this._mprisMap.set(bus, proxy);
                this._refreshMedia(proxy);
                proxy.connect('g-properties-changed', () => this._refreshMedia(proxy));
            });
        } catch (_) { }
    }

    _disconnectMpris(bus) {
        this._mprisMap.delete(bus);
        if (!this._mprisMap.size) this._clearMedia();
    }

    _refreshMedia(proxy) {
        try {
            const meta = proxy.Metadata;
            const status = proxy.PlaybackStatus;
            if (!meta || status === 'Stopped') { this._clearMedia(); return; }
            const title = meta['xesam:title']?.deepUnpack() ?? '';
            const arr = meta['xesam:artist']?.deepUnpack() ?? [];
            const artist = Array.isArray(arr) ? (arr[0] ?? '') : String(arr);
            if (!title) { this._clearMedia(); return; }

            const wasActive = this._hasMedia;
            this._hasMedia = true;

            if (this._mediaTitle) this._mediaTitle.set_text(title);
            if (this._mediaArtist) this._mediaArtist.set_text(artist);
            if (this._mediaSep) this._mediaSep.visible = !!artist;

            const playing = status === 'Playing';
            if (this._mediaDot) {
                this._mediaDot.remove_style_class_name('fp-dot-paused');
                this._mediaDot.remove_style_class_name('fp-dot-playing');
                this._mediaDot.add_style_class_name(playing ? 'fp-dot-playing' : 'fp-dot-paused');
            }
            this._mediaBin?.show();

            // Widen the pill live if it is already expanded
            if (!wasActive && this._expanded)
                this._tweenTo(W_EXPANDED_MEDIA);

        } catch (_) { this._clearMedia(); }
    }

    _clearMedia() {
        const wasActive = this._hasMedia;
        this._hasMedia = false;
        this._mediaBin?.hide();
        if (this._mediaTitle) this._mediaTitle.set_text('');
        if (this._mediaArtist) this._mediaArtist.set_text('');

        // Shrink back if expanded and media just stopped
        if (wasActive && this._expanded)
            this._tweenTo(W_EXPANDED);
    }
}