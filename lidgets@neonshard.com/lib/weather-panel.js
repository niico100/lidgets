/*
 * Which weather readings the panel shows. No GI imports: shared with prefs.js
 * and loaded directly by tests.
 */

// In panel order.
export const WEATHER_PARTS = ['symbol', 'temperature', 'rain', 'high', 'low'];

/* With nothing picked the symbol stays, so the dropdown can still be opened. */
export function panelText(shown, {symbol, temperature, rain, high, low}) {
    const has = part => shown.includes(part);
    const join = (gap, ...parts) => parts.filter(Boolean).join(gap);
    return join('  ',
        join(' ', has('symbol') && symbol, has('temperature') && `${temperature}°`),
        has('rain') && `${rain}%🌧`,
        join(' ', has('high') && `H:${high}°`, has('low') && `L:${low}°`)) || symbol;
}
