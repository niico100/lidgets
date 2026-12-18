/*
 * Public IP address with the flag of the country it is in, and "VPN" while
 * internet traffic leaves through a tunnel.
 *
 * The VPN check asks the kernel which interface carries internet traffic. A
 * tunnel that is merely up, like Tailscale without an exit node, therefore
 * does not count. A VPN running on the router cannot be seen from here.
 */

import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {monotonicMs} from './diagnostics.js';
import {makeJsonFetcher, watchNetworkRecovery} from './geocode.js';
import {family, isVpnLink, nextLookupSeconds, parseLookup, parseRoute} from './ip-info.js';
import {countryFlag} from './timezones.js';

// api.ipify.org has no IPv6 address, so it always answers with the IPv4 one.
const IPV4_URL = 'https://api.ipify.org?format=json';
const LOOKUP_ROOT = 'https://ipwho.is/';
const LOOKUP_FIELDS = '?fields=success,message,ip,country,country_code';
const HTTP_TIMEOUT_SECONDS = 15;
// Exit-node switches change routes without any network-changed signal.
const ROUTE_CHECK_SECONDS = 10;
// Network events come in bursts; do not look the address up for each one.
const MIN_EVENT_LOOKUP_MS = 30_000;
// Only used to ask the kernel for a route; nothing is sent to them.
const PROBES = {4: '1.1.1.1', 6: '2606:4700:4700::1111'};

export const IpIndicator = GObject.registerClass(
class IpIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.5, _('IP address'), false);

        this._address = null;
        this._routes = null;
        this._routeId = null;
        this._checking = false;
        this._failures = 0;
        this._generation = 0;
        this._lookupAt = 0;
        this._lastLookup = 0;

        this._label = new St.Label({
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'lidgets-label',
        });
        this.add_child(this._label);

        this._country = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._connection = new PopupMenu.PopupMenuItem('', {reactive: false});
        this.menu.addMenuItem(this._country);
        this.menu.addMenuItem(this._connection);
        this.menu.addAction(_('Refresh'), () => this._check(0));

        this._session = new Soup.Session({timeout: HTTP_TIMEOUT_SECONDS});
        this._cancellable = new Gio.Cancellable();
        this._fetchJson = makeJsonFetcher(this._session, this._cancellable);

        this.connect('destroy', () => this._onDestroy());
        this._render();
        this._check();
        this._timerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, ROUTE_CHECK_SECONDS, () => {
                this._check();
                return GLib.SOURCE_CONTINUE;
            });
        this._stopNetworkWatch = watchNetworkRecovery(() => this._check(MIN_EVENT_LOOKUP_MS));
    }

    /* Runs `ip` and hands its output over, or null when it fails. */
    _ip(args, onDone) {
        let process;
        try {
            process = Gio.Subprocess.new(['ip', '-json', ...args],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch {
            onDone(null);
            return;
        }
        process.communicate_utf8_async(null, this._cancellable, (source, result) => {
            let output = null;
            try {
                const [, stdout] = source.communicate_utf8_finish(result);
                if (source.get_successful())
                    output = stdout;
            } catch {
                // Cancelled or unreadable: no answer.
            }
            if (!this._destroyed)
                onDone(output);
        });
    }

    _readRoute(version, onDone) {
        this._ip([`-${version}`, 'route', 'get', PROBES[version]], routeText => {
            const route = parseRoute(routeText);
            if (!route) {
                onDone(null);
                return;
            }
            this._ip(['-details', 'link', 'show', 'dev', route.dev], linkText =>
                onDone({...route, vpn: isVpnLink(linkText)}));
        });
    }

    /*
     * Looks the address up again if the route changed, a lookup is due, or the
     * last one is older than `maxAgeMs`.
     */
    _check(maxAgeMs = Infinity) {
        if (this._checking) {
            this._pendingAge = Math.min(this._pendingAge ?? Infinity, maxAgeMs);
            return;
        }
        this._checking = true;
        this._readRoute(4, v4 => this._readRoute(6, v6 => {
            this._checking = false;
            this._routes = {4: v4, 6: v6};
            const id = [v4, v6].map(r => r ? `${r.id}|${r.vpn}` : '').join(' ');
            const changed = id !== this._routeId;
            this._routeId = id;

            if (changed) {
                // The old address may belong to another country now.
                this._address = null;
                this._failures = 0;
                this._generation++;
            }
            const now = monotonicMs();
            if ((v4 || v6) && (changed || now >= this._lookupAt ||
                now - this._lastLookup >= maxAgeMs))
                this._lookup();
            this._render();

            if (this._pendingAge !== undefined) {
                const age = this._pendingAge;
                this._pendingAge = undefined;
                this._check(age);
            }
        }));
    }

    _lookup() {
        const generation = ++this._generation;
        this._lastLookup = monotonicMs();
        this._lookupAt = this._lastLookup + nextLookupSeconds(0) * 1000;
        // A kept-alive connection would still report the address from before
        // a VPN came up, or hang; start on a fresh one.
        this._session.abort();
        // Prefer the IPv4 address; an IPv6-only network falls back to the
        // caller's own address, whichever family it is.
        this._fetchJson(IPV4_URL, v4 => {
            if (this._destroyed || generation !== this._generation)
                return;
            const ip = typeof v4?.ip === 'string' && /^[0-9.]+$/.test(v4.ip) ? v4.ip : '';
            this._fetchJson(`${LOOKUP_ROOT}${ip}${LOOKUP_FIELDS}`, data =>
                this._onLookup(generation, data));
        });
    }

    _onLookup(generation, data) {
        if (this._destroyed || generation !== this._generation)
            return;
        const address = parseLookup(data);
        this._failures = address ? 0 : this._failures + 1;
        this._lookupAt = monotonicMs() + nextLookupSeconds(this._failures) * 1000;
        // After a failure the route is unchanged, so the last answer stands.
        this._address = address ?? this._address;
        this._render();
    }

    _render() {
        const offline = this._routes && !this._routes[4] && !this._routes[6];
        const address = offline ? null : this._address;
        const route = address
            ? this._routes[family(address.ip)]
            : this._routes?.[4] ?? this._routes?.[6];
        const vpn = route?.vpn ? ' VPN' : '';

        if (address) {
            const flag = (address.code && countryFlag(address.code)) || '🌐';
            this._label.text = `${flag} ${address.ip}${vpn}`;
            this._country.label.text = address.country || _('Unknown country');
        } else {
            const status = offline ? _('Offline')
                : this._failures > 0 ? _('IP unavailable') : '…';
            this._label.text = `🌐 ${status}${vpn}`;
            this._country.label.text = status;
        }
        this._connection.label.text = !route ? _('No internet connection')
            : route.vpn ? `${_('VPN through')} ${route.dev}`
                : `${_('No VPN')} · ${route.dev}`;
    }

    _onDestroy() {
        // The shell can emit destroy twice.
        if (this._destroyed)
            return;
        this._destroyed = true;
        GLib.source_remove(this._timerId);
        this._stopNetworkWatch();
        this._cancellable.cancel();
        this._session.abort();
    }
});
