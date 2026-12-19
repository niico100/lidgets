# Lidgets

One configurable GNOME Shell extension for world clocks, weather, currency
conversion, live system metrics, optional Codex, Claude Code and Grok usage limits,
a remote-desktop warning, and a panel drawer. Lidgets currently
supports GNOME Shell 50.

## Installation

### GNOME Extensions

Once the first release is approved, install Lidgets through Extension Manager
or its page on [extensions.gnome.org](https://extensions.gnome.org/).

### GitHub release

Download `lidgets@neonshard.com.shell-extension.zip` from the latest GitHub
release, then run:

```sh
gnome-extensions disable panel-hub@neonshard.com 2>/dev/null || true
gnome-extensions install --force lidgets@neonshard.com.shell-extension.zip
gnome-extensions enable lidgets@neonshard.com
```

Log out and back in to load new extension code under Wayland. Open the
preferences from Extension Manager or with:

```sh
gnome-extensions prefs lidgets@neonshard.com
```

### Build from source

The build requires `gnome-extensions`, Python 3, Node.js, `xmllint`, and
`glib-compile-schemas`:

```sh
git clone https://github.com/niico100/lidgets.git
cd lidgets
make pack
gnome-extensions install --force dist/lidgets@neonshard.com.shell-extension.zip
```

## Privacy and external services

Lidgets contains no telemetry. When weather is enabled it sends the configured
coordinates to Open-Meteo for forecasts. Searching for a location in
preferences sends the entered place name to Open-Meteo's geocoding service.
When the IP address widget is enabled it asks ipify for this computer's public
IPv4 address and ipwho.is for its country, every five minutes and when the
network changes.

When the currency converter is enabled it sends the selected currency pair to
Frankfurter for a reference exchange rate; the amount stays on the device.
When the stocks and crypto widget is enabled it sends the chosen ticker
symbols, and any ticker search typed in preferences, to Yahoo Finance.
The optional Codex widget invokes the locally installed Codex CLI to request
account quota data from OpenAI using its existing login. The optional Claude
widget reads a local cache written by the Claude Code status-line connection.
The optional Grok widget reads only the active account identity and weekly
quota cache from the installed desktop app.
Only usage percentages, window lengths, and reset/update timestamps are cached;
Lidgets does not read or store API keys, authentication tokens, or conversations.
Other widgets use local system data. NVIDIA metrics optionally invoke the
locally installed `nvidia-smi` command.

### Currency converter

Enable **Currency converter** under **Preferences → General → Widgets**.
The panel shows just a dollar sign. Click it to open the converter card, where
you edit the amount, pick either currency, swap the pair, load a saved pair or
refresh the rate. The card stays on screen when you click elsewhere; close it
with its × button, Escape, or another click on the dollar sign. Rates come
from [Frankfurter](https://frankfurter.dev/), require no account or API key,
and refresh every six hours. An asterisk marks a retained rate when a refresh
fails.

### Stocks and crypto

Enable **Stocks and crypto** under **Preferences → General → Widgets**, then
search for stocks, ETFs, indices or crypto under **Preferences → Markets**.
Tick a ticker to show its price and 24-hour change in the panel, e.g.
`BTC $75,590 (−0.89%)`; unticked tickers appear only in the dropdown. The
dropdown lists every ticker with its 24-hour, 7-day, 1-month and 6-month
change. Prices come from Yahoo Finance's keyless chart API and refresh every
five minutes; an asterisk marks a retained price when a refresh fails.

### Codex, Claude Code and Grok limits

Enable each widget separately under **Preferences → General → Widgets**.
All three are off by default and participate in the existing panel drawer. Python 3
is required. Examples: `Codex (72/41)` and `Claude (72/41)` mean **allowance remaining**:
72% for the 5-hour window and 41% for the weekly window.
The dropdown shows reset times, the last update, and a Refresh action.
**Show limit reset times** adds them to the label as well, e.g.
`Claude (72/41 · 17:30/Mon 09:00)`: the 5-hour window resets at 17:30 and the
weekly window on Monday at 09:00.

- **Codex:** install Codex CLI and sign in with your subscription account.
  Lidgets finds `codex` on PATH or at `~/.local/bin/codex`, then reads its
  documented `account/rateLimits/read` interface every minute. Window labels
  follow the account's reported durations; missing windows are not invented.
- **Grok:** reads the active account's personal weekly allowance from the
  Grok desktop cache. Sign in and open **Settings > Usage & Billing** to
  populate it. The label shows the weekly allowance, for example `Grok (41)`;
  Grok's cache does not report a five-hour allowance. Team and trial quotas
  are not supported. This uses the internal schema-version-3 cache format of the
  installed desktop app, which may change. No credentials are read or sent.
  Updates depend on Grok refreshing its cache; old readings are marked stale.
- **Claude Code:** click **Connect Claude Code**, restart Claude Code, and send
  a prompt. This wraps the command in `~/.claude/settings.json` (or
  `$CLAUDE_CONFIG_DIR/settings.json`), preserving the existing status-line
  command and its output. The wrapper writes quota fields to
  `$XDG_CACHE_HOME/lidgets/claude-usage.json` (default `~/.cache/lidgets/`).
  Lidgets checks that file every minute; Refresh rereads the cache and does
  not contact Claude. A compatible Claude Code version and subscription that
  reports `rate_limits.five_hour` / `rate_limits.seven_day` are required.
  Project-specific status-line overrides take precedence over this connection.

An asterisk marks readings older than five minutes or a failed refresh. Once
a reported reset passes, that window shows `—` until new usage is received;
Lidgets never assumes it has reset to 100%. Claude status-line updates that
omit quota fields retain the last reported values with their original timestamp
and a stale marker; explicitly empty limits clear them. These cached values
may belong to a previously used account until fresh limits arrive.
API-key-only accounts may report
no subscription limits. Claude data does not refresh while Claude Code is idle.

To remove the Claude connection and restore the original status-line command:

```sh
python3 ~/.local/share/gnome-shell/extensions/lidgets@neonshard.com/lib/usage-helper.py remove-claude
```

Interfaces: [Codex App Server](https://learn.chatgpt.com/docs/app-server) and
[Claude Code status line](https://code.claude.com/docs/en/statusline).

## lidgets@neonshard.com

One extension replacing what used to be five separate ones, plus Vitals:

| Replaced | What it did |
|---|---|
| `world-panel-clock@local` | three hardcoded world clocks |
| `weather-panel@local` | weather, location fixed to IP lookup |
| `weather-panel-v2@local` | byte-identical duplicate of the above |
| `panel-extras@local` | drawer that collapsed the others on narrow screens |
| `panel-extras-toggle@local`, `panel-extras-auto@local` | dead prototypes |
| `Vitals@CoreCoding.com` | system metrics (third-party) |

Everything is now configurable from the preferences window instead of by
editing source: `gnome-extensions prefs lidgets@neonshard.com`.

After editing anything under `lidgets@neonshard.com/`, see
[RELOADING.md](RELOADING.md) — disabling and re-enabling the extension does not
pick up code changes on Wayland.

### Layout

```
lidgets@neonshard.com/
  extension.js     entry point; builds/tears down widgets from settings
  prefs.js         Adw preferences window (5 pages)
  stylesheet.css
  icons/           symbolic system-metric icons
  images/          day/night map land mask (from tools/make-world-map.py)
  CREDITS          attribution for derived icon assets
  LICENSE          GPL-2.0 license
  lib/
    sensors.js     /proc + /sys sampling; imported by prefs.js too
    timezones.js   flag/city label composition; imported by prefs.js too
    metrics.js     metrics panel indicator
    clocks.js      world clocks indicator with the day/night map
    daynight.js    sun position and terminator maths, covered by tests
    weather.js     Open-Meteo indicator
    weather-panel.js  Panel readings to show; imported by prefs.js too
    ip.js          Public IP address, country flag and VPN state
    ip-info.js     Pure parsing for ip.js, covered by tests
    currency.js    Frankfurter currency converter
    markets.js     stocks and crypto indicator
    quotes.js      Yahoo Finance search and quote parsing; imported by prefs.js too
    remote.js      "REMOTE DESKTOP ON" banner
    drawer.js      narrow-screen collapse
  schemas/         GSettings schema + compiled binary
```

`sensors.js` deliberately imports only GLib/Gio — no shell APIs — so the prefs
process can run the same hardware detection and offer exactly the metrics this
machine supports.

### Metrics

Read from `/proc` and `/sys`. `available()` advertises only what the machine
can answer. Each GPU has separate, named choices for its supported readings.
Selected removable GPUs hide from the panel when absent, including after a
login with the GPU unplugged. The dropdown still shows **Disconnected**.
Reconnecting restores the panel reading automatically; device discovery runs every five seconds. NVIDIA selections use
the GPU UUID, so changing ports or DRM card numbers keeps the same selection.
Other GPUs use their PCI identity and slot. Unsupported GPU readings show `--`.

GPU support is per vendor, because they expose entirely different things:

| Vendor | Load | VRAM | Temp | Clock |
|---|---|---|---|---|
| AMD (`gpu_busy_percent`) | yes | yes | hwmon | — |
| NVIDIA (`nvidia-smi`) | yes | yes | yes | — |
| Intel | no sysfs counter | integrated | hwmon | yes |

NVIDIA needs a subprocess, so it is sampled on its own 5-second clock with the
last answer reused in between, rather than at the panel's rate. Detection
uses the NVIDIA driver’s per-device information and matches query results by
UUID, rather than assuming the first NVIDIA card is the selected card.

Free space is queried asynchronously because it can touch a real filesystem;
everything else is memory-backed and sampled synchronously.

Inline metric readings can use compact symbolic icons or text labels (for
example, `CPU 12%`), selected in preferences. Their dropdown keeps the full
descriptive names. GPU readings include the GPU name in either prefix mode
(for example, `GPU: RTX 4070 64%`). Previously detected GPUs remain available
in preferences so disconnected selections can still be removed. The symbolic icon family is derived from the GPL-licensed
[Vitals](https://github.com/corecoding/Vitals) GNOME icon set.

### Folding

Default mode is `manual`: a `›` button right of the widgets folds them into the
drawer. It sits on the right so it stays reachable when the widgets overflow
the panel's left edge. Once folded, the panel shows `‹` to put them back inline and an arrow
toward the drawer to open it. No threshold, no measurement, no guessing —
portable by construction.

The fold state is remembered per monitor, keyed by `WIDTHxHEIGHT` of the screen
holding the panel, so docking and undocking restores the choice already made on
each screen instead of needing another click. Keying on size rather than
connector keeps it stable across cable and port changes.

The automatic modes remain available:

| Mode | Behaviour |
|---|---|
| `manual` (default) | button only, remembered per monitor |
| `auto` | folds when the widgets exceed `drawer-space-fraction` (35%) of the panel |
| `width` | folds when the monitor is narrower than `drawer-max-width` |
| `always` / `never` | forced |

`auto` measures the natural width of its own indicators, so it needs no
knowledge of the monitor, of Dash to Panel, or of other extensions. Two details
keep it stable, and both are load-bearing:

- `.lidgets-drawer-item` sets height only. If it changed width, the measured
  figure would depend on whether the widgets were already folded, and the
  decision would oscillate.
- Unfolding requires clearing the budget by `EXPAND_HYSTERESIS`, so a metric
  gaining a digit cannot make the panel flap.

Only `auto` runs the periodic re-measure; the other modes cannot change their
own mind, so they do no work on a timer.

### Dash to Panel

Not required. It is used where available for extra precision — which monitor
the panel is on, and which screen edge it occupies — and every reference is
optional-chained with a plain-GNOME fallback.

### Day/night map

Clicking the clocks opens a world map with night shaded, a yellow dot where the
sun is overhead and a dot for each clock's city (from tzdata's `zone1970.tab`).
The land is a 720×360 grey+alpha PNG drawn from Natural Earth's public-domain
1:110m land outline; regenerate it with
`python3 tools/make-world-map.py ne_110m_land.geojson lidgets@neonshard.com/images/world-land.png`.
The map is built when the dropdown opens and freed when it closes, and repaints
once a minute while open.

### Weather location

Always chosen by the user: type a place, pick it from the live-searched list,
either in preferences or in the box at the bottom of the weather dropdown
(Enter takes the top match).
Nothing looks up the IP address — that used to mean a plaintext `http://`
request to a third party that answered with the user's city, which is a poor
default to ship.

The compact panel reading omits the city to save space; clicking the weather
opens a forecast headed with the selected location.

### Night symbols

Open-Meteo reports `is_day` alongside each weather code, so after dark the
symbols that would otherwise draw a sun stop doing so. A clear sky becomes the
moon in its actual phase, computed from the elongation between the moon and the
sun -- counting mean synodic months from a known new moon is shorter, but drifts
up to a day, which is enough to draw the neighbouring phase one night in ten.
South of the equator the symbol is mirrored, because the lit limb is.

Everything else keeps its weather and merely loses the sun: partly cloudy
becomes overcast, drizzle and showers become rain. The switch happens on the
next forecast refresh after sunset rather than at sunset itself.

On first run the place is guessed from the machine's own IANA timezone, which
names a city: `Europe/London` → `London`, `America/Argentina/Buenos_Aires` →
`Buenos Aires`. That name is geocoded like any typed one. If it does not
resolve (`UTC`, say) the panel asks the user to pick one.

The clock list is seeded the same way, from the same timezone. A GSettings
default must be a fixed literal, so it cannot be "whatever this machine is set
to" — hence `clocks-seeded`, which distinguishes "never configured" from "the
user deleted every clock" so an empty list is not silently repopulated.

A clock is stored as intent rather than as the finished string: `clock-entries`
holds `(zone, show flag, show city, custom text)` and both the panel and the
preferences window compose the label from it through `lib/timezones.js`. Custom
text therefore survives switching the name off, which the 1.0.0 format — a
single label string in `clocks` — could not do. That key is read once by the
version 2 migration, which reads each old label back into intent, and is
ignored afterwards.

### Translations

`gettext-domain` is `lidgets`; `po/lidgets.pot` carries the translatable strings.
Regenerate it after changing user-visible text:

```
xgettext --files-from=po/POTFILES --output=po/lidgets.pot \
  --language=JavaScript --from-code=UTF-8 --keyword=_ --keyword=N_
```

`lib/sensors.js` is imported by the preferences process, which has no access to
the shell's gettext, so its metric titles are marked with a no-op `N_()` and
wrapped with `_()` at each display site instead. `lib/timezones.js` is shared
the same way and holds no translatable text: a flag and a city name come from
tzdata, not from us.

## Development

For a development checkout, symlink the extension into place:

```sh
ln -s "$PWD/lidgets@neonshard.com" \
  ~/.local/share/gnome-shell/extensions/lidgets@neonshard.com
```

After editing the schema, recompile it:

```sh
glib-compile-schemas lidgets@neonshard.com/schemas/
```

**Reloading is constrained on this machine.** New extension directories are
only scanned at shell startup, ES modules are cached per file URI, and an
extension that throws in `enable()` is locked out until restart. On Wayland
that means a full log out / log back in for *any* code change — there is no
`Alt+F2 r`. Audit statically before restarting; you get one attempt per login.

The shell's own source is readable for checking APIs:

```
gresource extract /usr/lib64/gnome-shell/libshell-18.so /org/gnome/shell/ui/panel.js
```

Run nested GNOME previews through `bash tools/run-isolated-session.sh COMMAND
[ARGUMENT...]`, with separate XDG config, data and cache directories. For example,
`bash tools/run-isolated-session.sh bash /tmp/lidgets-grok-preview.sh`.
The runner gives the preview its own runtime directory and D-Bus session while
preserving the parent Wayland connection. Plain `dbus-run-session` with the
desktop's runtime directory can let the preview's document portal unmount the
desktop portal and break Flatpak application startup.

Prefs can be tested without a restart by stubbing `ExtensionPreferences` and
running the file under plain `gjs -m` against a real `Adw.PreferencesWindow`.

## Packaging

Run `make pack`. The verified release archive is written to `dist/` and
contains the JavaScript modules, SVG assets, schema source, license, and asset
credits required by the extension.

## Reverting a development installation

`revert.sh` restores the extension set that was enabled before Lidgets
(recorded in `enabled-extensions.backup`), then log out and back in.
