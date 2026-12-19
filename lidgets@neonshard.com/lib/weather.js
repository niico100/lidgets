/*
 * Weather from Open-Meteo, with an 8-hour temperature and rain dropdown.
 *
 * The location is always one the user picked, in preferences or in the
 * dropdown's search box. Nothing here
 * looks up the IP address: that used to mean a plaintext request to a third
 * party that answered with the user's city, which is a poor default to ship.
 * On first run the place is guessed from the machine's own timezone instead,
 * which needs no network round trip to learn anything about the user.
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

import {describePlace, geocode, makeJsonFetcher, watchNetworkRecovery} from './geocode.js';
import {panelText} from './weather-panel.js';


// WMO weather code -> symbol, per https://open-meteo.com/en/docs
const WMO_SYMBOLS = {
    0: '☀️',
    1: '🌤️',
    2: '⛅',
    3: '☁️',
    45: '🌫️', 48: '🌫️',
    51: '🌦️', 53: '🌦️', 55: '🌦️',
    56: '🌧️', 57: '🌧️',
    61: '🌧️', 63: '🌧️', 65: '🌧️',
    66: '🌧️', 67: '🌧️',
    71: '🌨️', 73: '🌨️', 75: '🌨️',
    77: '🌨️',
    80: '🌦️', 81: '🌦️', 82: '⛈️',
    85: '🌨️', 86: '🌨️',
    95: '⛈️', 96: '⛈️', 99: '⛈️',
};

/*
 * After dark the daytime symbols for these codes still draw a sun, which is
 * the one thing the sky definitely is not. Clear skies become the moon in its
 * actual phase; the rest just lose the sun and keep their weather.
 */
const NIGHT_SYMBOLS = {
    2: '☁️',
    51: '🌧️', 53: '🌧️', 55: '🌧️',
    80: '🌧️', 81: '🌧️',
};

const MOON_PHASES = ['🌑', '🌒', '🌓', '🌔', '🌕', '🌖', '🌗', '🌘'];

const HTTP_TIMEOUT_SECONDS = 15;
const MAX_DISPLAY_CITY_LENGTH = 160;
const SEARCH_DEBOUNCE_MS = 400;

// Resolved lazily: at module scope the gettext domain is not bound yet.
const noLocationText = () => _('\u26a0 Set a weather location');

const DEGREES = Math.PI / 180;

/*
 * How far round the cycle the moon is, 0 at new and 0.5 at full, from the
 * elongation between the moon and the sun.
 *
 * Counting mean synodic months from a known new moon is the shorter sum, but
 * the moon's orbit is eccentric enough that it drifts up to a day out -- one
 * night in ten it would draw the neighbouring phase. These are Meeus' low
 * precision terms, which hold to a fraction of a degree: far more than eight
 * symbols can resolve, and cheap enough to redo on every draw.
 */
function moonPhaseFraction(date) {
    const days = (date.getTime() - Date.UTC(2000, 0, 1, 12, 0)) / 86400000;

    const sunAnomaly = (357.528 + 0.9856003 * days) * DEGREES;
    const sun = 280.460 + 0.9856474 * days +
        1.915 * Math.sin(sunAnomaly) + 0.020 * Math.sin(2 * sunAnomaly);

    const anomaly = (134.963 + 13.064993 * days) * DEGREES;
    const elongation = (297.850 + 12.190749 * days) * DEGREES;
    const argument = (93.272 + 13.229350 * days) * DEGREES;
    const moon = 218.316 + 13.176396 * days +
        6.289 * Math.sin(anomaly) +
        1.274 * Math.sin(2 * elongation - anomaly) +
        0.658 * Math.sin(2 * elongation) +
        0.214 * Math.sin(2 * anomaly) -
        0.186 * Math.sin(sunAnomaly) -
        0.114 * Math.sin(2 * argument);

    const phase = (moon - sun) % 360;
    return (phase < 0 ? phase + 360 : phase) / 360;
}

/*
 * The moon keeps its phase but not its handedness: south of the equator the
 * lit limb is on the other side, so every symbol except new and full is its
 * own mirror image.
 */
function moonSymbol(date, latitude) {
    const phase = Math.round(moonPhaseFraction(date) * 8) % 8;
    const mirrored = latitude < 0 && phase !== 0 && phase !== 4
        ? 8 - phase
        : phase;
    return MOON_PHASES[mirrored];
}

function symbolFor(code, {night = false, latitude = 0, when = null} = {}) {
    if (!night)
        return WMO_SYMBOLS[code] ?? '❓';
    // 0 clear, 1 mainly clear: enough sky to see which moon is up there.
    if (code === 0 || code === 1)
        return moonSymbol(when ?? new Date(), latitude);
    return NIGHT_SYMBOLS[code] ?? WMO_SYMBOLS[code] ?? '❓';
}

/*
 * Open-Meteo timestamps carry no zone -- they are already local to the
 * forecast -- so this reads them as local time, which is close enough for a
 * phase that moves one symbol every three and a half days.
 */
function forecastTime(timestamp) {
    const ms = Date.parse(timestamp);
    return Number.isFinite(ms) ? new Date(ms) : new Date();
}

export const WeatherIndicator = GObject.registerClass(
class WeatherIndicator extends PanelMenu.Button {
    _init(settings) {
        super._init(0.0, _('Weather'), false);

        this._settings = settings;
        this._weatherTimeoutId = 0;
        this._reloadId = 0;
        this._lat = null;
        this._lon = null;
        this._city = null;
        this._forecast = null;
        this._failed = false;
        this._destroyed = false;
        this._requestGeneration = 0;
        this._searchTimeoutId = 0;
        this._searchSerial = 0;
        this._places = [];

        this._label = new St.Label({
            text: '⏳ …',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'lidgets-label',
        });
        this.add_child(this._label);

        this._session = new Soup.Session({timeout: HTTP_TIMEOUT_SECONDS});
        this._cancellable = new Gio.Cancellable();
        this._fetchJson = makeJsonFetcher(this._session, this._cancellable);

        // A location or unit change invalidates the cached forecast entirely.
        this._settingsIds = [
            ...['weather-latitude', 'weather-longitude',
                'weather-city', 'weather-units'].map(
                key => settings.connect(`changed::${key}`, () => this._reload())),
            settings.connect('changed::weather-refresh-minutes',
                () => this._restartWeatherTimer()),
            settings.connect('changed::weather-show', () => this._render()),
        ];

        this.connect('destroy', () => this._onDestroy());

        // The forecast part is rebuilt on every refresh; the search box is
        // built once below it so a refresh never wipes what is being typed.
        this._forecastSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._forecastSection);
        this._buildSearch();
        this.menu.connect('open-state-changed', (_menu, open) => {
            if (!open)
                this._clearSearch();
        });

        this._buildMenu();
        this._doReload();
        this._restartWeatherTimer();

        // Starting offline also fails the timezone geocode, so with no
        // forecast at all redo the whole load rather than just the fetch.
        this._stopNetworkWatch = watchNetworkRecovery(() => {
            if (!this._forecast)
                this._doReload();
            else if (this._failed)
                this._fetchWeather();
        });
    }

    _restartWeatherTimer() {
        if (this._weatherTimeoutId !== 0) {
            GLib.source_remove(this._weatherTimeoutId);
            this._weatherTimeoutId = 0;
        }
        const minutes = this._settings.get_int('weather-refresh-minutes');
        this._weatherTimeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, minutes * 60, () => {
                this._fetchWeather();
                return GLib.SOURCE_CONTINUE;
            });
    }

    /*
     * Dragging a coordinate spinner or typing a place name in prefs emits
     * changed:: on every step, so coalesce a burst of edits into one fetch
     * rather than hammering the API while the user is still adjusting.
     */
    _reload() {
        if (this._destroyed)
            return;
        this._requestGeneration++;
        if (this._reloadId !== 0)
            GLib.source_remove(this._reloadId);

        this._reloadId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
            this._reloadId = 0;
            this._doReload();
            return GLib.SOURCE_REMOVE;
        });
    }

    _doReload() {
        const generation = ++this._requestGeneration;
        this._forecast = null;

        const city = this._settings.get_string('weather-city');
        if (city === '') {
            this._seedFromTimezone(generation);
            return;
        }

        this._lat = this._settings.get_double('weather-latitude');
        this._lon = this._settings.get_double('weather-longitude');
        this._city = city;
        this._fetchWeather();
    }

    /*
     * A first guess with no network lookup of who the user is: the IANA zone
     * the machine is already set to names a city, so "Europe/London" becomes
     * "London" and "America/Argentina/Buenos_Aires" becomes "Buenos Aires".
     * That name is geocoded like any the user could have typed. If it does not
     * resolve -- "UTC", say -- the panel simply asks them to pick one.
     */
    _seedFromTimezone(generation) {
        let zone;
        try {
            zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        } catch {
            zone = null;
        }

        const guess = zone ? zone.split('/').pop().replace(/_/g, ' ') : '';
        if (guess === '' || guess === 'UTC') {
            this._label.text = noLocationText();
            return;
        }

        this._label.text = '\u23f3 …';
        geocode(this._fetchJson, guess, places => {
            if (this._destroyed || generation !== this._requestGeneration)
                return;
            const place = places?.[0];
            if (!place) {
                this._label.text = noLocationText();
                return;
            }
            /*
             * Writing these back fires changed::, which reloads through the
             * normal path -- so the seeded place behaves exactly like one
             * chosen by hand, and is visible in preferences as such.
             */
            this._settings.set_double('weather-latitude', place.latitude);
            this._settings.set_double('weather-longitude', place.longitude);
            this._settings.set_string('weather-city', place.name);
        });
    }

    _fetchWeather() {
        if (this._destroyed || this._lat === null || this._lon === null)
            return;

        const generation = ++this._requestGeneration;

        const imperial = this._settings.get_string('weather-units') === 'imperial';

        /*
         * best_match auto-selects the highest-resolution model available for
         * these coordinates (regional nests like ICON-D2/AROME/HRRR/UKV where
         * covered, falling back to ECMWF/GFS globally) -- Open-Meteo's own
         * recommendation rather than hardcoding one global model everywhere.
         */
        const url =
            `https://api.open-meteo.com/v1/forecast?latitude=${this._lat}&longitude=${this._lon}` +
            '&models=best_match' +
            '&current=temperature_2m,weather_code,is_day' +
            '&hourly=temperature_2m,precipitation_probability,weather_code,is_day' +
            '&daily=temperature_2m_max,temperature_2m_min' +
            (imperial ? '&temperature_unit=fahrenheit' : '') +
            '&forecast_days=2&timezone=auto';

        this._fetchJson(url, data => {
            if (this._destroyed || generation !== this._requestGeneration)
                return;
            if (!data || !data.current || !data.hourly || !data.daily) {
                this._failed = true;
                if (!this._forecast)
                    this._label.text = '🌐 weather unavailable';
                return;
            }
            this._forecast = data;
            this._failed = false;
            this._render();
        });
    }

    /* ------------------------------------------------------------------- ui */

    /*
     * is_day is missing if a model does not report it, in which case this
     * reads as daytime and the symbols are exactly what they were before.
     */
    _symbolNow() {
        return symbolFor(this._forecast.current.weather_code, {
            night: this._forecast.current.is_day === 0,
            latitude: this._lat ?? 0,
        });
    }

    _degreeSuffix() {
        return this._settings.get_string('weather-units') === 'imperial' ? '°F' : '°C';
    }

    /*
     * The hourly arrays start at midnight, so find where "now" sits before
     * slicing the next eight entries out of them.
     */
    _currentHourIndex(data) {
        const currentHour = `${data.current.time.slice(0, 13)}:00`;
        const index = data.hourly.time.indexOf(currentHour);
        return index === -1 ? 0 : index;
    }

    _render() {
        const data = this._forecast;
        if (!data)
            return;

        const start = this._currentHourIndex(data);
        const nextEight = data.hourly.precipitation_probability.slice(start, start + 8);
        const rainChance = nextEight.length > 0 ? Math.max(...nextEight) : 0;

        const current = Math.round(data.current.temperature_2m);
        const high = Math.round(data.daily.temperature_2m_max[0]);
        const low = Math.round(data.daily.temperature_2m_min[0]);

        this._label.text = panelText(this._settings.get_strv('weather-show'), {
            symbol: this._symbolNow(), temperature: current, rain: rainChance, high, low,
        });

        this._buildMenu();
    }

    /* --------------------------------------------------------------- search */

    _buildSearch() {
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem(_('Change location')));

        const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this._searchEntry = new St.Entry({
            hint_text: _('Type a town or city…'),
            can_focus: true,
            x_expand: true,
            accessible_name: _('Search for a weather location'),
        });
        this._searchEntry.clutter_text.connect('text-changed', () => this._queueSearch());
        // Enter picks the top match, so a quick "paris⏎" just works.
        this._searchEntry.clutter_text.connect('activate', () => {
            if (this._places.length > 0)
                this._choosePlace(this._places[0]);
        });
        item.add_child(this._searchEntry);
        this.menu.addMenuItem(item);

        this._resultsSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._resultsSection);
    }

    _queueSearch() {
        if (this._searchTimeoutId !== 0)
            GLib.source_remove(this._searchTimeoutId);
        this._searchTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, SEARCH_DEBOUNCE_MS, () => {
                this._searchTimeoutId = 0;
                this._runSearch();
                return GLib.SOURCE_REMOVE;
            });
    }

    _runSearch() {
        const query = this._searchEntry.get_text().trim();
        const serial = ++this._searchSerial;
        if (query.length < 2) {
            this._showPlaces([]);
            return;
        }
        this._showMessage(_('Searching…'));
        geocode(this._fetchJson, query, places => {
            // A later keystroke already superseded this reply.
            if (this._destroyed || serial !== this._searchSerial)
                return;
            if (places === null)
                this._showMessage(_('Could not reach the place lookup service'));
            else if (places.length === 0)
                this._showMessage(_('No matching places'));
            else
                this._showPlaces(places);
        });
    }

    _showMessage(text) {
        this._places = [];
        this._resultsSection.removeAll();
        const item = new PopupMenu.PopupMenuItem(text, {reactive: false, can_focus: false});
        item.label.opacity = 160;
        this._resultsSection.addMenuItem(item);
    }

    _showPlaces(places) {
        this._places = places;
        this._resultsSection.removeAll();
        for (const place of places) {
            this._resultsSection.addAction(
                describePlace(place).slice(0, MAX_DISPLAY_CITY_LENGTH),
                () => this._choosePlace(place));
        }
    }

    _choosePlace(place) {
        this._settings.set_double('weather-latitude', place.latitude);
        this._settings.set_double('weather-longitude', place.longitude);
        this._settings.set_string('weather-city', place.name);
        this._clearSearch();
        this.menu.close();
    }

    _clearSearch() {
        if (this._destroyed)
            return;
        if (this._searchTimeoutId !== 0) {
            GLib.source_remove(this._searchTimeoutId);
            this._searchTimeoutId = 0;
        }
        this._searchSerial++;
        this._searchEntry.set_text('');
        this._showPlaces([]);
    }

    _buildMenu() {
        this._forecastSection.removeAll();

        const data = this._forecast;
        if (!data) {
            this._forecastSection.addMenuItem(new PopupMenu.PopupMenuItem(
                _('Forecast is loading…'), {reactive: false}));
            return;
        }

        const unit = this._degreeSuffix();
        const current = Math.round(data.current.temperature_2m);
        const high = Math.round(data.daily.temperature_2m_max[0]);
        const low = Math.round(data.daily.temperature_2m_min[0]);

        const start = this._currentHourIndex(data);
        const nextEight = data.hourly.precipitation_probability.slice(start, start + 8);
        const rainChance = nextEight.length > 0 ? Math.max(...nextEight) : 0;

        // The dropdown always shows every reading; the panel switches in
        // preferences only choose what sits in the panel itself.
        const heading = new PopupMenu.PopupMenuItem(
            `${this._symbolNow()}  ${current}${unit}   ${_('Rain')} ${rainChance}%`,
            {reactive: false, can_focus: false});
        heading.label.style = 'font-weight: bold;';
        this._forecastSection.addMenuItem(heading);

        const range = new PopupMenu.PopupMenuItem(
            `${_('High')} ${high}${unit}   ${_('Low')} ${low}${unit}`,
            {reactive: false, can_focus: false});
        this._forecastSection.addMenuItem(range);

        const location = new PopupMenu.PopupMenuItem(
            (this._city || _('Unknown location')).slice(0, MAX_DISPLAY_CITY_LENGTH),
            {reactive: false, can_focus: false});
        location.label.add_style_class_name('lidgets-dim');
        location.label.opacity = 160;
        this._forecastSection.addMenuItem(location);

        this._forecastSection.addMenuItem(new PopupMenu.PopupSeparatorMenuItem(_('Next 24 hours')));

        const forecastBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        // Every third hour across the next day.
        const end = Math.min(start + 24, data.hourly.time.length);
        let previousDate = '';
        for (let i = start; i < end; i += 3) {
            const timestamp = data.hourly.time[i];
            const date = timestamp.slice(0, 10);
            if (date !== previousDate) {
                const dateLabel = new Date(`${date}T12:00:00`).toLocaleDateString(
                    undefined, {weekday: 'long', month: 'short', day: 'numeric'});
                forecastBox.add_child(new St.Label({
                    text: dateLabel,
                    style: 'font-weight: bold; padding: 8px 12px 3px 12px;',
                }));
                previousDate = date;
            }

            const hour = timestamp.slice(11, 16);
            const temperature = Math.round(data.hourly.temperature_2m[i]);
            const rain = data.hourly.precipitation_probability[i] ?? 0;
            forecastBox.add_child(new St.Label({
                text: `${hour}    ${symbolFor(data.hourly.weather_code[i], {
                    night: data.hourly.is_day?.[i] === 0,
                    latitude: this._lat ?? 0,
                    when: forecastTime(timestamp),
                })}  ` +
                      `${temperature}${unit}       Rain ${rain}%`,
                style: 'padding: 3px 12px;',
            }));
        }

        const scrollView = new St.ScrollView({
            style: 'min-width: 290px; max-height: 480px;',
            x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        scrollView.set_child(forecastBox);

        const section = new PopupMenu.PopupMenuSection();
        section.actor.add_child(scrollView);
        this._forecastSection.addMenuItem(section);
    }

    _onDestroy() {
        this._destroyed = true;
        this._requestGeneration++;
        for (const id of [this._weatherTimeoutId, this._reloadId, this._searchTimeoutId]) {
            if (id !== 0)
                GLib.source_remove(id);
        }
        this._weatherTimeoutId = 0;
        this._reloadId = 0;
        this._searchTimeoutId = 0;
        this._stopNetworkWatch?.();
        this._stopNetworkWatch = null;

        this._cancellable?.cancel();
        this._cancellable = null;
        this._session = null;
        this._fetchJson = null;

        for (const id of this._settingsIds ?? [])
            this._settings.disconnect(id);
        this._settingsIds = [];
        this._forecast = null;
    }
});
