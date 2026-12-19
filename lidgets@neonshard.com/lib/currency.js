/*
 * Currency converter backed by Frankfurter's keyless reference-rate API.
 *
 * The panel shows only "$". Clicking it opens a floating converter card that
 * stays on screen, without taking a modal grab, until its close button,
 * Escape or another click on "$" dismisses it. Rates change only a few times
 * each working day; a six-hour refresh is deliberately gentler than weather.
 */

import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {makeJsonFetcher, watchNetworkRecovery} from './geocode.js';
import {CURRENCIES, MAX_CURRENCY_PAIRS} from './currencies.js';

const API_ROOT = 'https://api.frankfurter.dev/v2/rate';
const HTTP_TIMEOUT_SECONDS = 15;
const REFRESH_SECONDS = 6 * 60 * 60;
const PLACEHOLDER = '$';
const MIN_AMOUNT = 0.000001;
const MAX_AMOUNT = 1_000_000_000_000;
const CHOOSER_COLUMNS = 6;
const EDGE_GAP = 6;


function validCurrency(value, fallback) {
    return CURRENCIES.includes(value) ? value : fallback;
}

function validAmount(value) {
    return Number.isFinite(value) && value >= MIN_AMOUNT && value <= MAX_AMOUNT;
}

function parseAmount(text) {
    const trimmed = text.trim();
    if (trimmed === '')
        return null;
    const value = Number(trimmed.replace(',', '.'));
    return validAmount(value) ? value : null;
}

function formatCurrency(value, currency) {
    return new Intl.NumberFormat(undefined, {
        style: 'currency',
        currency,
        currencyDisplay: 'narrowSymbol',
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    }).format(value);
}

export const CurrencyIndicator = GObject.registerClass(
class CurrencyIndicator extends PanelMenu.Button {
    _init(settings) {
        // No dropdown menu: the button toggles a card that outlives clicks elsewhere.
        super._init(0.0, _('Currency converter'), true);

        this._settings = settings;
        this._destroyed = false;
        this._rate = null;
        this._rateDate = '';
        this._failed = false;
        this._refreshId = 0;
        this._pairReloadId = 0;
        this._requestGeneration = 0;
        // Saved pairs share rates by "FROM/TO", so duplicates cost one request.
        this._pairRates = new Map();
        this._card = null;
        this._chooserKey = null;

        this.add_child(new St.Label({
            text: PLACEHOLDER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'lidgets-label',
        }));

        if (Clutter.ClickGesture) {
            const click = new Clutter.ClickGesture();
            click.set_recognize_on_press(true);
            click.set_required_button(Clutter.BUTTON_PRIMARY);
            click.connect('recognize', () => this._toggleCard());
            this.add_action(click);
        } else {
            this.connect('button-press-event', (_actor, event) => {
                if (event.get_button() !== Clutter.BUTTON_PRIMARY)
                    return Clutter.EVENT_PROPAGATE;
                this._toggleCard();
                return Clutter.EVENT_STOP;
            });
        }

        this._session = new Soup.Session({timeout: HTTP_TIMEOUT_SECONDS});
        this._cancellable = new Gio.Cancellable();
        this._fetchJson = makeJsonFetcher(this._session, this._cancellable);

        this._settingsIds = [
            settings.connect('changed::currency-amount', () => this._render()),
            settings.connect('changed::currency-from', () => this._queuePairReload()),
            settings.connect('changed::currency-to', () => this._queuePairReload()),
            settings.connect('changed::currency-pairs', () => {
                this._renderPairs();
                this._fetchPairRates(false);
            }),
        ];

        this.connect('destroy', () => this._onDestroy());
        this._fetchRate();
        this._fetchPairRates(true);
        this._refreshId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, REFRESH_SECONDS, () => {
                this._fetchRate();
                this._fetchPairRates(true);
                return GLib.SOURCE_CONTINUE;
            });
        this._stopNetworkWatch = watchNetworkRecovery(() => {
            if (this._rate === null || this._failed)
                this._fetchRate();
            this._fetchPairRates(false);
        });
    }

    /*
     * Called once it is in the panel: addToStatusArea hands the dummy menu to
     * the panel's menu manager, which would "open" it -- with a modal grab --
     * whenever the pointer crosses this button while another panel menu is open.
     */
    detachFromMenuManager() {
        Main.panel.menuManager.removeMenu(this.menu);
    }

    _pair() {
        return {
            from: validCurrency(this._settings.get_string('currency-from'), 'EUR'),
            to: validCurrency(this._settings.get_string('currency-to'), 'USD'),
        };
    }

    _amount() {
        const value = this._settings.get_double('currency-amount');
        return validAmount(value) ? value : 100;
    }

    _savedPairs() {
        return this._settings.get_value('currency-pairs').deepUnpack()
            .filter(([amount, from, to]) => validAmount(amount) &&
                CURRENCIES.includes(from) && CURRENCIES.includes(to))
            .slice(0, MAX_CURRENCY_PAIRS)
            .map(([amount, from, to]) => ({amount, from, to}));
    }

    /*
     * With force unset, only pairs that have no rate yet or whose last
     * request failed are fetched: enough after an edit or a reconnect.
     */
    _fetchPairRates(force) {
        if (this._destroyed)
            return;
        const keys = new Set(this._savedPairs()
            .filter(pair => pair.from !== pair.to)
            .map(pair => `${pair.from}/${pair.to}`));
        for (const key of keys) {
            const known = this._pairRates.get(key);
            if (!force && known && !known.failed)
                continue;
            const [from, to] = key.split('/');
            const url = `${API_ROOT}/${from.toLowerCase()}/${to.toLowerCase()}`;
            this._fetchJson(url, data => {
                if (this._destroyed)
                    return;
                const rate = Number(data?.rate);
                const previous = this._pairRates.get(key);
                if (Number.isFinite(rate) && rate > 0 &&
                    data?.base === from && data?.quote === to)
                    this._pairRates.set(key, {rate, failed: false});
                else
                    this._pairRates.set(key, {rate: previous?.rate ?? null, failed: true});
                this._renderPairs();
            });
        }
    }

    _loadPair(pair) {
        this._settings.set_string('currency-from', pair.from);
        this._settings.set_string('currency-to', pair.to);
        this._settings.set_double('currency-amount', pair.amount);
        this._amountEntry?.set_text(String(pair.amount));
    }

    _queuePairReload() {
        if (this._pairReloadId !== 0)
            return;
        this._pairReloadId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._pairReloadId = 0;
            this._rate = null;
            this._failed = false;
            this._renderPairButtons();
            this._render();
            this._fetchRate();
            return GLib.SOURCE_REMOVE;
        });
    }

    _fetchRate() {
        if (this._destroyed)
            return;

        const generation = ++this._requestGeneration;
        const {from, to} = this._pair();
        if (from === to) {
            this._rate = 1;
            this._rateDate = '';
            this._failed = false;
            this._render();
            return;
        }

        const url = `${API_ROOT}/${from.toLowerCase()}/${to.toLowerCase()}`;
        this._fetchJson(url, data => {
            if (this._destroyed || generation !== this._requestGeneration)
                return;

            const rate = Number(data?.rate);
            if (Number.isFinite(rate) && rate > 0 &&
                data?.base === from && data?.quote === to) {
                this._rate = rate;
                this._rateDate = typeof data.date === 'string' ? data.date : '';
                this._failed = false;
            } else {
                // Keep a previous answer useful while making its age visible.
                this._failed = true;
            }
            this._render();
        });
    }

    /* ----------------------------------------------------------------- card */

    _toggleCard() {
        if (this._card)
            this._closeCard();
        else
            this._openCard();
    }

    _button(label, callback, extraClass = '') {
        const button = new St.Button({
            label,
            style_class: `button lidgets-currency-button ${extraClass}`,
            can_focus: true,
        });
        button.connect('clicked', callback);
        return button;
    }

    _openCard() {
        const card = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'popup-menu-content lidgets-currency-card',
            reactive: true,
        });

        const header = new St.BoxLayout({style_class: 'lidgets-currency-row'});
        const title = new St.Label({
            text: _('Currency converter'),
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'font-weight: bold;',
        });
        const close = new St.Button({
            style_class: 'button lidgets-currency-close',
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 14}),
            accessible_name: _('Close'),
            can_focus: true,
        });
        close.connect('clicked', () => this._closeCard());
        header.add_child(title);
        header.add_child(close);
        card.add_child(header);

        const amountRow = new St.BoxLayout({style_class: 'lidgets-currency-row'});
        amountRow.add_child(new St.Label({
            text: _('Amount'),
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._amountEntry = new St.Entry({
            text: String(this._amount()),
            can_focus: true,
            style_class: 'lidgets-currency-entry',
            accessible_name: _('Amount to convert'),
        });
        this._amountEntry.clutter_text.connect('text-changed', () => {
            const amount = parseAmount(this._amountEntry.get_text());
            if (amount === null)
                this._render();
            else
                this._settings.set_double('currency-amount', amount);
        });
        amountRow.add_child(this._amountEntry);
        card.add_child(amountRow);

        const pairRow = new St.BoxLayout({style_class: 'lidgets-currency-row'});
        this._fromButton = this._button('', () => this._toggleChooser('currency-from'));
        this._toButton = this._button('', () => this._toggleChooser('currency-to'));
        const swap = this._button('⇄', () => {
            const pair = this._pair();
            this._settings.set_string('currency-from', pair.to);
            this._settings.set_string('currency-to', pair.from);
        });
        swap.accessible_name = _('Swap currencies');
        this._fromButton.x_expand = true;
        this._toButton.x_expand = true;
        pairRow.add_child(this._fromButton);
        pairRow.add_child(swap);
        pairRow.add_child(this._toButton);
        card.add_child(pairRow);

        this._chooser = new St.Widget({
            layout_manager: new Clutter.GridLayout({
                column_homogeneous: true, column_spacing: 4, row_spacing: 4,
            }),
            style_class: 'lidgets-currency-chooser',
            visible: false,
        });
        card.add_child(this._chooser);

        this._resultLabel = new St.Label({
            style_class: 'lidgets-currency-result',
        });
        this._dateLabel = new St.Label({style_class: 'lidgets-dim'});
        this._dateLabel.opacity = 160;
        card.add_child(this._resultLabel);
        card.add_child(this._dateLabel);

        this._pairsBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL});
        card.add_child(this._pairsBox);

        const footer = new St.BoxLayout({style_class: 'lidgets-currency-row'});
        footer.add_child(new St.Widget({x_expand: true}));
        footer.add_child(this._button(_('Refresh rate'), () => {
            this._fetchRate();
            this._fetchPairRates(true);
        }));
        card.add_child(footer);

        card.connect('key-press-event', (_actor, event) => {
            if (event.get_key_symbol() !== Clutter.KEY_Escape)
                return Clutter.EVENT_PROPAGATE;
            this._closeCard();
            return Clutter.EVENT_STOP;
        });
        card.connect('notify::size', () => this._placeCard());

        this._card = card;
        this._chooserKey = null;
        Main.layoutManager.addTopChrome(card);
        this.add_style_pseudo_class('active');

        this._renderPairButtons();
        this._renderPairs();
        this._render();
        this._placeCard();
        this._amountEntry.grab_key_focus();
        this._amountEntry.clutter_text.set_selection(0, -1);
    }

    _closeCard() {
        if (!this._card)
            return;
        const card = this._card;
        this._card = null;
        this._amountEntry = null;
        this._resultLabel = null;
        this._dateLabel = null;
        this._pairsBox = null;
        this._chooser = null;
        this._fromButton = null;
        this._toButton = null;
        this.remove_style_pseudo_class('active');
        Main.layoutManager.removeChrome(card);
        card.destroy();
    }

    /*
     * Under the button for a top panel, above it for a bottom one such as
     * Dash to Panel, kept inside the button's monitor either way.
     */
    _placeCard() {
        if (!this._card)
            return;
        const monitor = Main.layoutManager.findMonitorForActor(this) ??
            Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        const [bx, by] = this.get_transformed_position();
        const [bw, bh] = this.get_transformed_size();
        const [, width] = this._card.get_preferred_width(-1);
        const [, height] = this._card.get_preferred_height(width);

        const x = Math.max(monitor.x + EDGE_GAP, Math.min(
            bx + bw / 2 - width / 2, monitor.x + monitor.width - width - EDGE_GAP));
        const below = by + bh / 2 < monitor.y + monitor.height / 2;
        const y = below
            ? by + bh + EDGE_GAP
            : by - height - EDGE_GAP;
        this._card.set_position(Math.round(x), Math.round(Math.max(monitor.y, y)));
    }

    _toggleChooser(key) {
        if (!this._chooser)
            return;
        this._chooserKey = this._chooserKey === key ? null : key;
        this._chooser.destroy_all_children();
        this._chooser.visible = this._chooserKey !== null;
        if (!this._chooserKey)
            return;

        const current = this._settings.get_string(this._chooserKey);
        const grid = this._chooser.layout_manager;
        CURRENCIES.forEach((code, index) => {
            const button = this._button(code, () => {
                this._settings.set_string(key, code);
                this._toggleChooser(key);
            }, code === current ? 'lidgets-currency-current' : '');
            grid.attach(button, index % CHOOSER_COLUMNS,
                Math.floor(index / CHOOSER_COLUMNS), 1, 1);
        });
    }

    _renderPairButtons() {
        if (!this._fromButton)
            return;
        const {from, to} = this._pair();
        this._fromButton.label = `${from} ▾`;
        this._toButton.label = `${to} ▾`;
    }

    _renderPairs() {
        if (!this._pairsBox)
            return;
        this._pairsBox.destroy_all_children();
        const pairs = this._savedPairs();
        if (pairs.length === 0)
            return;

        this._pairsBox.add_child(new St.Label({
            text: _('Saved pairs'),
            style_class: 'lidgets-currency-section',
        }));
        for (const pair of pairs) {
            const known = pair.from === pair.to
                ? {rate: 1, failed: false}
                : this._pairRates.get(`${pair.from}/${pair.to}`);
            let result;
            if (known?.rate)
                result = formatCurrency(pair.amount * known.rate, pair.to) +
                    (known.failed ? '*' : '');
            else
                result = known?.failed ? '⚠' : '…';
            const button = this._button(
                `${formatCurrency(pair.amount, pair.from)} = ${result}`,
                () => this._loadPair(pair), 'lidgets-currency-pair');
            button.accessible_name = _('Load this pair into the converter');
            this._pairsBox.add_child(button);
        }
    }

    _render() {
        if (!this._resultLabel)
            return;
        this._renderPairButtons();
        const amount = parseAmount(this._amountEntry?.get_text() ?? String(this._amount()));
        const {from, to} = this._pair();
        if (amount === null) {
            this._resultLabel.text = _('Enter a positive amount');
            this._dateLabel.text = '';
            return;
        }
        if (this._rate === null) {
            this._resultLabel.text = this._failed
                ? _('Could not refresh the exchange rate')
                : _('Loading exchange rate…');
            this._dateLabel.text = '';
            return;
        }

        this._resultLabel.text =
            `${formatCurrency(amount, from)} = ` +
            formatCurrency(amount * this._rate, to) + (this._failed ? '*' : '');
        if (from === to)
            this._dateLabel.text = _('The currencies are the same');
        else if (this._rateDate)
            this._dateLabel.text = this._failed
                ? `${_('Reference rate')} · ${this._rateDate} · ${_('refresh failed')}`
                : `${_('Reference rate')} · ${this._rateDate}`;
        else
            this._dateLabel.text = '';
    }

    _onDestroy() {
        this._closeCard();
        this._destroyed = true;
        this._requestGeneration++;
        for (const id of [this._refreshId, this._pairReloadId]) {
            if (id !== 0)
                GLib.source_remove(id);
        }
        this._refreshId = 0;
        this._pairReloadId = 0;
        this._stopNetworkWatch?.();
        this._stopNetworkWatch = null;
        this._cancellable?.cancel();
        this._cancellable = null;
        this._session = null;
        this._fetchJson = null;
        for (const id of this._settingsIds ?? [])
            this._settings.disconnect(id);
        this._settingsIds = [];
    }
});
