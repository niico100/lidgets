/*
 * Pure helpers over Mutter's org.gnome.Mutter.DisplayConfig state: no GI
 * imports, so tests can load this file directly.
 *
 * GetCurrentState unpacks to [serial, monitors, logicalMonitors, properties].
 */

// Mutter's logical layout mode sizes logical monitors by mode / scale.
const LAYOUT_LOGICAL = 1;
const SCALE_EPSILON = 0.001;

const isVrr = mode => mode.props['refresh-rate-mode'] === 'variable';
const pixels = mode => mode.width * mode.height;

export function displayKey(spec) {
    return `${spec.vendor}|${spec.product}|${spec.serial}`;
}

export function formatHz(rate) {
    return Math.abs(rate - Math.round(rate)) < 0.05
        ? `${Math.round(rate)} Hz` : `${rate.toFixed(2)} Hz`;
}

export function formatRes(mode) {
    return mode ? `${mode.width}×${mode.height}` : '—';
}

export function parseState([serial, monitors, logicalMonitors, properties]) {
    const logical = logicalMonitors.map(([x, y, scale, transform, primary, specs]) => ({
        x, y, scale, transform, primary,
        connectors: specs.map(([connector]) => connector),
    }));
    const displays = monitors.map(([[connector, vendor, product, serial], modes, props]) => {
        const parsed = modes.map(([id, width, height, refresh, preferredScale, scales, modeProps]) => ({
            id, width, height, refresh, preferredScale, scales, props: modeProps,
        }));
        const spec = {connector, vendor, product, serial};
        return {
            spec,
            key: displayKey(spec),
            name: props['display-name'] ?? connector,
            builtin: Boolean(props['is-builtin']),
            props,
            modes: parsed,
            current: parsed.find(m => m.props['is-current']) ?? null,
            preferred: parsed.find(m => m.props['is-preferred']) ?? null,
            logical: logical.find(l => l.connectors.includes(connector)) ?? null,
        };
    });

    /*
     * GNOME Settings numbers the built-in panel first, then the rest in
     * Mutter's order, counting disabled displays too.
     */
    [...displays.filter(d => d.builtin), ...displays.filter(d => !d.builtin)]
        .forEach((d, i) => (d.number = i + 1));

    return {serial, displays, logical, layoutMode: properties['layout-mode'] ?? LAYOUT_LOGICAL};
}

/* The panel's own resolution: the largest mode, which EDID may not prefer. */
export function nativeMode(display) {
    let best = null;
    for (const mode of display.modes) {
        if (!best || pixels(mode) > pixels(best) ||
            (pixels(mode) === pixels(best) && mode.refresh > best.refresh))
            best = mode;
    }
    return best;
}

/* Highest refresh worth quoting: tiny legacy modes are ignored when possible. */
export function fastestMode(display) {
    const usable = display.modes.filter(m => m.width * m.height >= 1920 * 1080);
    return (usable.length ? usable : display.modes)
        .reduce((best, m) => !best || m.refresh > best.refresh ? m : best, null);
}

/*
 * Rates offered at a resolution, highest first, one per displayed value.
 * Variable-refresh twins are only used when the current mode is one.
 */
export function refreshOptions(display, size) {
    const vrr = display.current ? isVrr(display.current) : false;
    const seen = new Map();
    for (const mode of display.modes) {
        if (mode.width !== size.width || mode.height !== size.height)
            continue;
        const label = formatHz(mode.refresh);
        const existing = seen.get(label);
        if (!existing || (isVrr(existing) !== vrr && isVrr(mode) === vrr))
            seen.set(label, mode);
    }
    return [...seen.values()].sort((a, b) => b.refresh - a.refresh);
}

/*
 * Refresh choices: every rate at the current resolution, then faster rates
 * reachable at another usable resolution, skipping any beaten by a mode that
 * is both at least as fast and at least as large.
 */
export function refreshChoices(display) {
    const here = refreshOptions(display, display.current);
    const top = Math.round(here[0]?.refresh ?? 0);
    const faster = display.modes.filter(m =>
        Math.round(m.refresh) > top && pixels(m) >= 1920 * 1080);
    const hz = m => Math.round(m.refresh);
    const beaten = m => faster.some(o => hz(o) >= hz(m) && pixels(o) >= pixels(m) &&
        (hz(o) > hz(m) || pixels(o) > pixels(m)));
    // One entry per resolution: its fastest mode.
    const elsewhere = new Map(faster.filter(m => !beaten(m))
        .map(m => refreshOptions(display, m)[0]).map(m => [m.id, m]));
    return [
        ...here.map(mode => ({mode, label: formatHz(mode.refresh)})),
        ...[...elsewhere.values()].sort((a, b) => b.refresh - a.refresh)
            .map(mode => ({mode, label: `${formatHz(mode.refresh)} @ ${formatRes(mode)}`})),
    ];
}

/* The fastest native mode, matching the current variable-refresh choice. */
export function nativeTarget(display) {
    const native = nativeMode(display);
    return native ? refreshOptions(display, native)[0] ?? native : null;
}

export function orientation(display) {
    const mode = display.current ?? nativeMode(display);
    if (!mode)
        return '—';
    const transform = display.logical?.transform ?? 0;
    const rotated = transform % 2 === 1;
    const wide = rotated ? mode.height >= mode.width : mode.width >= mode.height;
    const degrees = [0, 90, 180, 270][transform % 4];
    const name = wide ? 'Landscape' : 'Portrait';
    const flipped = transform >= 4 ? ', flipped' : '';
    return degrees || flipped ? `${name} (${degrees}°${flipped})` : name;
}

function logicalSize(logical, mode, scale, layoutMode) {
    const divisor = layoutMode === LAYOUT_LOGICAL ? scale : 1;
    let width = Math.round(mode.width / divisor);
    let height = Math.round(mode.height / divisor);
    if (logical.transform % 2 === 1)
        [width, height] = [height, width];
    return {width, height};
}

// Per-monitor settings carried over so a mode change does not reset them.
const MONITOR_PROPS = [
    ['is-underscanning', 'enable_underscanning'],
    ['color-mode', 'color-mode'],
    ['rgb-range', 'rgb-range'],
];

/*
 * Logical monitors for ApplyMonitorsConfig with `connector` switched to
 * `modeId`. Returns null when the display is not active. Mutter rejects a
 * layout with gaps or overlaps, so neighbours follow a resize.
 */
export function buildConfig(state, connector, modeId) {
    const target = state.displays.find(d => d.spec.connector === connector);
    const newMode = target?.modes.find(m => m.id === modeId);
    const changed = target?.logical;
    if (!newMode || !changed)
        return null;

    const modeOf = c => c === connector ? newMode
        : state.displays.find(d => d.spec.connector === c)?.current;
    const scaleFits = (mode, scale) => mode.scales.some(s => Math.abs(s - scale) < SCALE_EPSILON);

    const layout = state.logical.map(l => {
        const mode = modeOf(l.connectors[0]);
        const scale = l === changed && !scaleFits(newMode, l.scale) ? newMode.preferredScale : l.scale;
        return {source: l, x: l.x, y: l.y, scale, size: logicalSize(l, mode, scale, state.layoutMode)};
    });

    const entry = layout.find(e => e.source === changed);
    const old = logicalSize(changed, target.current ?? newMode, changed.scale, state.layoutMode);
    const dw = entry.size.width - old.width;
    const dh = entry.size.height - old.height;
    for (const e of layout) {
        if (e === entry)
            continue;
        if (e.x >= changed.x + old.width)
            e.x += dw;
        if (e.y >= changed.y + old.height)
            e.y += dh;
        // Side-by-side neighbours must still share part of an edge.
        if (e.x + e.size.width === entry.x || e.x === entry.x + entry.size.width)
            e.y = Math.min(Math.max(e.y, entry.y - e.size.height + 1), entry.y + entry.size.height - 1);
    }
    const minX = Math.min(...layout.map(e => e.x));
    const minY = Math.min(...layout.map(e => e.y));

    return layout.map(e => [
        e.x - minX, e.y - minY, e.scale, e.source.transform, e.source.primary,
        e.source.connectors.map(c => {
            const display = state.displays.find(d => d.spec.connector === c);
            const props = {};
            for (const [from, to] of MONITOR_PROPS) {
                if (display.props[from] !== undefined)
                    props[to] = display.props[from];
            }
            return [c, modeOf(c).id, props];
        }),
    ]);
}
