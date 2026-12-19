/*
 * World clocks: a compact strip of times in the panel, and a dropdown with a
 * day/night world map and the full date and UTC offset for each zone.
 *
 * The map exists only while the dropdown is open: its actor and the decoded
 * land image are built on open and dropped on close, so a closed menu costs
 * nothing, and it repaints once a minute with the clocks while open.
 */

import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Cairo from 'cairo';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import {
    log, monotonicMs, warn, warnRateLimited,
} from './diagnostics.js';
import {clockLabel} from './timezones.js';
import {subsolarPoint, terminatorLatitude, zoneCoordinates} from './daynight.js';

const MAP_WIDTH = 360;
const MAP_HEIGHT = 180;
const MAP_IMAGE_WIDTH = 720;
const MAP_IMAGE_HEIGHT = 360;
const ZONE_TABLES = [
    `${GLib.getenv('TZDIR') || '/usr/share/zoneinfo'}/zone1970.tab`,
    '/usr/share/zoneinfo/zone.tab',
];

/*
 * Preferences enforce the same limit, but settings can also be changed with
 * gsettings or by an older extension version. Keep the Shell-side loop bounded
 * so malformed state cannot make one refresh monopolize the compositor.
 */
const MAX_CLOCKS = 10;
const MAX_LABEL_LENGTH = 128;
const MAX_SEPARATOR_LENGTH = 32;
const SLOW_REFRESH_MS = 100;

function boundedText(text, maxLength) {
    let result = text.slice(0, maxLength);
    const last = result.charCodeAt(result.length - 1);
    if (last >= 0xD800 && last <= 0xDBFF)
        result = result.slice(0, -1);
    return result;
}

function formatTime(timeZone, use24h) {
    try {
        return new Intl.DateTimeFormat('en-GB', {
            timeZone,
            hour: '2-digit',
            minute: '2-digit',
            hour12: !use24h,
        }).format(new Date());
    } catch {
        // An invalid zone in settings should degrade, not break the panel.
        return '--:--';
    }
}

function formatDate(timeZone) {
    try {
        return new Intl.DateTimeFormat(undefined, {
            timeZone,
            weekday: 'short',
            day: 'numeric',
            month: 'short',
        }).format(new Date());
    } catch {
        return '';
    }
}

function formatOffset(timeZone) {
    try {
        const parts = new Intl.DateTimeFormat('en-GB', {
            timeZone,
            timeZoneName: 'shortOffset',
        }).formatToParts(new Date());
        return parts.find(part => part.type === 'timeZoneName')?.value ?? '';
    } catch {
        return '';
    }
}

export const ClocksIndicator = GObject.registerClass(
class ClocksIndicator extends PanelMenu.Button {
    _init(settings, path) {
        super._init(0.0, _('World Clocks'), false);

        this._settings = settings;
        this._landPath = `${path}/images/world-land.png`;
        this._map = null;
        this._land = null;
        this._zonePoints = new Map();
        this._zonePointsKey = null;
        this._tickId = 0;
        this._refreshIdleId = 0;
        this._refreshing = false;
        this._destroyed = false;
        this._warnedClockOverflow = false;
        this._refreshSequence = 0;
        this._pendingRefreshTrace = null;

        this._label = new St.Label({
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'lidgets-label',
        });
        this.add_child(this._label);

        this._settingsIds =
            ['clock-entries', 'clock-24h', 'clock-separator'].map(
            key => settings.connect(
                `changed::${key}`, () => this._queueRefresh(key)));

        this.connect('destroy', () => this._onDestroy());

        this._mapSection = new PopupMenu.PopupMenuSection();
        this._clocksSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._mapSection);
        this.menu.addMenuItem(this._clocksSection);
        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open)
                this._showMap();
            else
                this._hideMap();
        });

        this._refresh();
        this._scheduleTick();
    }

    _clocks() {
        const clocks = this._settings.get_value('clock-entries').deepUnpack();
        if (clocks.length <= MAX_CLOCKS) {
            this._warnedClockOverflow = false;
            return clocks;
        }

        if (!this._warnedClockOverflow) {
            warn(`Ignoring clocks beyond the ${MAX_CLOCKS}-clock limit`);
            this._warnedClockOverflow = true;
        }
        return clocks.slice(0, MAX_CLOCKS);
    }

    /*
     * GSettings signals are synchronous. Coalesce a burst onto one idle pass,
     * keeping preferences changes out of the signal callback itself.
     */
    _queueRefresh(settingKey = null) {
        if (this._destroyed) {
            if (settingKey) {
                warnRateLimited('clock-refresh-after-destroy',
                    'Ignored a clock setting change after destruction');
            }
            return;
        }

        if (settingKey) {
            if (!this._pendingRefreshTrace) {
                const id = ++this._refreshSequence;
                this._pendingRefreshTrace = {id, keys: new Set()};
                log(`Clock settings change #${id} received key=${settingKey}`);
            }
            this._pendingRefreshTrace.keys.add(settingKey);
        }

        if (this._refreshIdleId !== 0)
            return;

        this._refreshIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._refreshIdleId = 0;
            const trace = this._pendingRefreshTrace;
            this._pendingRefreshTrace = null;
            this._refresh(trace);
            return GLib.SOURCE_REMOVE;
        });
    }

    _refresh(trace = null) {
        if (this._destroyed)
            return;
        if (this._refreshing) {
            warnRateLimited('clock-refresh-reentry',
                'Prevented a re-entrant clock refresh');
            return;
        }

        const started = monotonicMs();
        let phase = 'reading settings';
        this._refreshing = true;
        try {
            const use24h = this._settings.get_boolean('clock-24h');
            const separator = boundedText(
                this._settings.get_string('clock-separator'), MAX_SEPARATOR_LENGTH);
            const clocks = this._clocks();

            if (trace) {
                const keys = [...trace.keys].sort().join(',');
                log(`Clock refresh #${trace.id} started ` +
                    `keys=${keys} count=${clocks.length}`);
            }

            phase = 'updating panel label';
            this._label.text = clocks
                .map(entry => (
                    `${boundedText(clockLabel(entry), MAX_LABEL_LENGTH)} ` +
                    formatTime(entry[0], use24h)).trim())
                .join(separator);

            phase = 'rebuilding menu';
            if (trace)
                log(`Clock menu rebuild #${trace.id} started`);
            this._rebuildMenu(clocks, use24h);

            const elapsed = monotonicMs() - started;
            if (trace) {
                log(`Clock refresh #${trace.id} completed ` +
                    `elapsedMs=${elapsed.toFixed(1)}`);
            }
            if (elapsed > SLOW_REFRESH_MS) {
                warnRateLimited('slow-clock-refresh',
                    `Slow clock refresh phase=complete ` +
                    `elapsedMs=${elapsed.toFixed(1)} count=${clocks.length}`);
            }
        } catch (e) {
            const id = trace ? ` #${trace.id}` : '';
            console.error(`[Lidgets] Clock refresh${id} failed ` +
                `phase=${phase}: ${e.message}`);
            throw e;
        } finally {
            this._refreshing = false;
        }
    }

    _rebuildMenu(clocks, use24h) {
        this._clocksSection.removeAll();
        this._map?.queue_repaint();

        if (clocks.length === 0) {
            this._clocksSection.addMenuItem(new PopupMenu.PopupMenuItem(
                _('No clocks configured'), {reactive: false}));
            return;
        }

        for (const entry of clocks) {
            const zone = entry[0];
            const displayName = boundedText(clockLabel(entry), MAX_LABEL_LENGTH);
            const item = new PopupMenu.PopupBaseMenuItem({
                reactive: false,
                can_focus: false,
            });

            const box = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
            });
            box.add_child(new St.Label({
                text: `${displayName || zone}   ${formatTime(zone, use24h)}`,
                style: 'font-weight: bold;',
            }));
            box.add_child(new St.Label({
                text: `${formatDate(zone)}  ·  ${zone}  ${formatOffset(zone)}`,
                style_class: 'lidgets-dim',
                // Relative to the theme's own colour, so light themes work too.
                opacity: 160,
            }));

            item.add_child(box);
            this._clocksSection.addMenuItem(item);
        }
    }

    /* ------------------------------------------------------------------ map */

    _showMap() {
        if (this._map)
            return;
        try {
            this._land = Cairo.ImageSurface.createFromPNG(this._landPath);
        } catch (e) {
            warn(`Day/night map image unavailable: ${e.message}`);
            this._land = null;
        }
        this._loadZonePoints();

        const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this._map = new St.DrawingArea({
            width: MAP_WIDTH,
            height: MAP_HEIGHT,
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            accessible_name: _('Map of where it is day and night'),
        });
        this._map.connect('repaint', area => {
            const cr = area.get_context();
            try {
                this._paintMap(cr, ...area.get_surface_size());
            } finally {
                cr.$dispose();
            }
        });
        item.add_child(this._map);
        this._mapSection.addMenuItem(item);
    }

    _hideMap() {
        this._mapSection.removeAll();
        this._map = null;
        this._land?.finish();
        this._land = null;
    }

    /*
     * Each clock's zone has its main city's coordinates in tzdata's own
     * table. Only the zones on screen are kept, and the file is only read
     * again when the clock list changes.
     */
    _loadZonePoints() {
        const zones = this._clocks().map(entry => entry[0]);
        const key = zones.join('\n');
        if (key === this._zonePointsKey)
            return;
        this._zonePointsKey = key;
        this._zonePoints = new Map();
        for (const file of ZONE_TABLES) {
            try {
                const [, bytes] = GLib.file_get_contents(file);
                this._zonePoints = zoneCoordinates(new TextDecoder().decode(bytes), zones);
                return;
            } catch {
                // Try the next table; no dots is fine.
            }
        }
    }

    _paintMap(cr, width, height) {
        const x = lon => (lon + 180) / 360 * width;
        const y = lat => (90 - lat) / 180 * height;

        cr.setSourceRGB(0.13, 0.24, 0.36);
        cr.rectangle(0, 0, width, height);
        cr.fill();

        if (this._land) {
            cr.save();
            cr.scale(width / MAP_IMAGE_WIDTH, height / MAP_IMAGE_HEIGHT);
            cr.setSourceRGB(0.47, 0.62, 0.40);
            cr.maskSurface(this._land, 0, 0);
            cr.restore();
        }

        // Night: everything beyond the terminator, towards the dark pole.
        const sun = subsolarPoint(new Date());
        const darkEdge = sun.lat > 0 ? height : 0;
        cr.moveTo(0, darkEdge);
        for (let px = 0; px <= width; px += 2)
            cr.lineTo(px, y(terminatorLatitude(sun, px / width * 360 - 180)));
        cr.lineTo(width, darkEdge);
        cr.closePath();
        cr.setSourceRGBA(0.02, 0.03, 0.10, 0.55);
        cr.fill();

        cr.setSourceRGB(1.0, 0.85, 0.25);
        cr.arc(x(sun.lon), y(sun.lat), 5, 0, 2 * Math.PI);
        cr.fill();

        cr.setLineWidth(1.5);
        for (const point of this._zonePoints.values()) {
            cr.arc(x(point.lon), y(point.lat), 3, 0, 2 * Math.PI);
            cr.setSourceRGB(1, 1, 1);
            cr.fillPreserve();
            cr.setSourceRGB(0.85, 0.15, 0.15);
            cr.stroke();
        }
    }

    /*
     * Tick on the minute boundary rather than every N seconds, so the displayed
     * minute is never stale and the shell wakes up exactly once a minute.
     */
    _scheduleTick() {
        const delay = Math.max(1, 60 - new Date().getSeconds());
        this._tickId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, delay, () => {
                this._tickId = 0;
                this._queueRefresh();
                this._scheduleTick();
                return GLib.SOURCE_REMOVE;
            });
    }

    _onDestroy() {
        this._destroyed = true;
        this._land?.finish();
        this._land = null;
        this._map = null;
        if (this._tickId !== 0) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        if (this._refreshIdleId !== 0) {
            GLib.source_remove(this._refreshIdleId);
            this._refreshIdleId = 0;
        }
        this._pendingRefreshTrace = null;
        for (const id of this._settingsIds ?? [])
            this._settings.disconnect(id);
        this._settingsIds = [];
    }
});
