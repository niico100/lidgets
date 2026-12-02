/*
 * Connected displays: resolution in the panel for the ones picked in prefs,
 * or a monitor icon, and a dropdown listing every display with buttons to
 * switch to native resolution or change refresh rate.
 *
 * Talks to Mutter over D-Bus. Mutter lives in this same process, so every
 * call must be asynchronous or the shell deadlocks.
 */

import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {
    buildConfig, formatHz, formatRes, maxRefresh, nativeMode, nativeTarget,
    orientation, parseState, refreshOptions,
} from './display-config.js';

const BUS_NAME = 'org.gnome.Mutter.DisplayConfig';
const OBJECT_PATH = '/org/gnome/Mutter/DisplayConfig';
const INTERFACE = 'org.gnome.Mutter.DisplayConfig';
const METHOD_VERIFY = 0;
const METHOD_PERSISTENT = 2;
const PROP_TYPES = {'enable_underscanning': 'b', 'color-mode': 'u', 'rgb-range': 'u'};

export const DisplaysIndicator = GObject.registerClass(
class DisplaysIndicator extends PanelMenu.Button {
    _init(settings) {
        super._init(0.0, _('Displays'), false);
        this._settings = settings;
        this._state = null;
        this._error = null;
        this._applyError = null;
        this._cancellable = new Gio.Cancellable();

        const box = new St.BoxLayout({style_class: 'lidgets-label'});
        this._icon = new St.Icon({
            icon_name: 'video-display-symbolic',
            style_class: 'system-status-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._label = new St.Label({y_align: Clutter.ActorAlign.CENTER});
        box.add_child(this._icon);
        box.add_child(this._label);
        this.add_child(box);

        this._signalId = Gio.DBus.session.signal_subscribe(BUS_NAME, INTERFACE,
            'MonitorsChanged', OBJECT_PATH, null, Gio.DBusSignalFlags.NONE,
            () => this._refresh());
        this._settingsId = settings.connect('changed::displays-show', () => this._renderLabel());
        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open)
                this._refresh();
        });
        this.connect('destroy', () => {
            this._cancellable.cancel();
            Gio.DBus.session.signal_unsubscribe(this._signalId);
            settings.disconnect(this._settingsId);
        });
        this._render();
        this._refresh();
    }

    _call(method, params, callback) {
        Gio.DBus.session.call(BUS_NAME, OBJECT_PATH, INTERFACE, method, params,
            null, Gio.DBusCallFlags.NONE, -1, this._cancellable, (bus, result) => {
                let reply = null, error = null;
                try {
                    reply = bus.call_finish(result);
                } catch (e) {
                    if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    error = e;
                }
                callback(reply, error);
            });
    }

    _refresh() {
        this._call('GetCurrentState', null, (reply, error) => {
            if (error) {
                this._error = _('Display information unavailable');
            } else {
                this._state = parseState(reply.recursiveUnpack());
                this._error = null;
            }
            this._render();
        });
    }

    _render() {
        this._renderLabel();
        this._renderMenu();
    }

    _renderLabel() {
        const shown = new Set(this._settings.get_strv('displays-show'));
        const text = (this._state?.displays ?? [])
            .filter(d => shown.has(d.key) && d.current)
            .map(d => formatRes(d.current))
            .join(' · ');
        this._label.text = text;
        this._label.visible = Boolean(text);
        this._icon.visible = !text;
    }

    _info(text) {
        const item = new PopupMenu.PopupMenuItem(text, {reactive: false});
        item.label.add_style_class_name('lidgets-dim');
        this.menu.addMenuItem(item);
    }

    _renderMenu() {
        this.menu.removeAll();
        if (!this._state) {
            this.menu.addMenuItem(new PopupMenu.PopupMenuItem(
                this._error ?? _('Reading displays…'), {reactive: false}));
            return;
        }
        for (const message of [this._error, this._applyError].filter(Boolean))
            this._info(message);

        const displays = [...this._state.displays].sort((a, b) => a.number - b.number);
        displays.forEach((display, index) => {
            if (index > 0)
                this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this._renderDisplay(display);
        });
    }

    _renderDisplay(display) {
        const {current, spec} = display;
        const native = nativeMode(display);
        const active = Boolean(current && display.logical);
        const primary = display.logical?.primary ? `, ${_('primary')}` : '';

        this.menu.addMenuItem(new PopupMenu.PopupMenuItem(
            `${_('Display')} ${display.number} — ${display.name} (${spec.connector}${primary})`,
            {reactive: false}));
        this._info(`${_('Model')}: ${spec.vendor} ${spec.product}`);
        this._info(`${_('Resolution')}: ${active ? formatRes(current) : _('Disabled')}` +
            ` · ${_('native')} ${formatRes(native)}`);
        const here = active ? maxRefresh(display, current) : 0;
        const overall = maxRefresh(display);
        const best = display.modes.find(m => m.refresh === overall);
        const max = here === overall || !active
            ? formatHz(overall) : `${formatHz(here)} · ${formatHz(overall)} @ ${formatRes(best)}`;
        this._info(`${_('Refresh')}: ${active ? formatHz(current.refresh) : '—'} · ${_('max')} ${max}`);
        this._info(`${_('Orientation')}: ${orientation(display)}`);

        if (!active)
            return;

        const target = nativeTarget(display);
        if (target && (target.width !== current.width || target.height !== current.height)) {
            this.menu.addAction(`${_('Switch to native')} ${formatRes(target)} @ ${formatHz(target.refresh)}`,
                () => this._apply(display, target));
        }

        const rates = refreshOptions(display, current);
        if (rates.length > 1) {
            const sub = new PopupMenu.PopupSubMenuMenuItem(
                `${_('Refresh rate')}: ${formatHz(current.refresh)}`);
            for (const mode of rates) {
                const item = sub.menu.addAction(formatHz(mode.refresh), () => this._apply(display, mode));
                if (formatHz(mode.refresh) === formatHz(current.refresh))
                    item.setOrnament(PopupMenu.Ornament.CHECK);
            }
            this.menu.addMenuItem(sub);
        }
    }

    _configVariant(method, logical) {
        const monitors = logical.map(([x, y, scale, transform, primary, specs]) => [
            x, y, scale, transform, primary,
            specs.map(([connector, modeId, props]) => [connector, modeId,
                Object.fromEntries(Object.entries(props).map(
                    ([key, value]) => [key, new GLib.Variant(PROP_TYPES[key], value)]))]),
        ]);
        return new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})',
            [this._state.serial, method, monitors, {}]);
    }

    /* Verify first so an impossible layout reports an error instead of half-applying. */
    _apply(display, mode) {
        const logical = buildConfig(this._state, display.spec.connector, mode.id);
        if (!logical)
            return;
        const fail = error => {
            this._applyError = `${_('Could not change display')}: ${error.message}`;
            console.warn(`[Lidgets] ApplyMonitorsConfig failed: ${error.message}`);
            this._refresh();
        };
        this._call('ApplyMonitorsConfig', this._configVariant(METHOD_VERIFY, logical), (_r, error) => {
            if (error) {
                fail(error);
                return;
            }
            this._call('ApplyMonitorsConfig', this._configVariant(METHOD_PERSISTENT, logical),
                (_reply, applyError) => {
                    if (applyError) {
                        fail(applyError);
                        return;
                    }
                    this._applyError = null;
                    this._refresh();
                });
        });
    }
});
