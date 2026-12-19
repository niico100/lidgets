/*
 * Where the sun is overhead, and which latitude the day/night line crosses
 * at each longitude. Pure maths, no imports, so tests can run it in node.
 *
 * Low-precision solar position from the Astronomical Almanac (good to about
 * 0.01 degrees from 1950 to 2050): plenty for a map 360 pixels wide.
 */

const RAD = Math.PI / 180;

/* {lat, lon} in degrees of the point where the sun is straight overhead. */
export function subsolarPoint(date) {
    const n = date.getTime() / 86400000 - 10957.5; // days since J2000.0
    const mean = 280.460 + 0.9856474 * n;
    const anomaly = (357.528 + 0.9856003 * n) * RAD;
    const ecliptic = (mean + 1.915 * Math.sin(anomaly) +
        0.020 * Math.sin(2 * anomaly)) * RAD;
    const obliquity = (23.439 - 0.0000004 * n) * RAD;

    const declination = Math.asin(Math.sin(obliquity) * Math.sin(ecliptic));
    const rightAscension = Math.atan2(
        Math.cos(obliquity) * Math.sin(ecliptic), Math.cos(ecliptic));
    const siderealDegrees = 280.46061837 + 360.98564736629 * n;

    let lon = rightAscension / RAD - siderealDegrees;
    lon = ((lon + 180) % 360 + 360) % 360 - 180;
    return {lat: declination / RAD, lon};
}

/*
 * Latitude of the terminator at longitude `lon`. Night lies south of it
 * while the sun is north of the equator (sun.lat > 0) and north otherwise.
 */
export function terminatorLatitude(sun, lon) {
    // At an equinox tan(0) would divide by zero; a hair off is invisible.
    const declination = (Math.abs(sun.lat) < 1e-4 ? 1e-4 : sun.lat) * RAD;
    const hourAngle = (lon - sun.lon) * RAD;
    return Math.atan(-Math.cos(hourAngle) / Math.tan(declination)) / RAD;
}

/* "+513030-0000731" -> {lat, lon} in degrees, from zone1970.tab. */
export function parseIsoCoordinates(text) {
    const match = /^([+-])(\d{2})(\d{2})(\d{2})?([+-])(\d{3})(\d{2})(\d{2})?$/.exec(text);
    if (!match)
        return null;
    const [, latSign, latD, latM, latS = '0', lonSign, lonD, lonM, lonS = '0'] = match;
    const lat = Number(latD) + Number(latM) / 60 + Number(latS) / 3600;
    const lon = Number(lonD) + Number(lonM) / 60 + Number(lonS) / 3600;
    return {
        lat: latSign === '-' ? -lat : lat,
        lon: lonSign === '-' ? -lon : lon,
    };
}

/* Coordinates for just the wanted zones out of zone1970.tab's text. */
export function zoneCoordinates(tabText, zones) {
    const wanted = new Set(zones);
    const found = new Map();
    for (const line of tabText.split('\n')) {
        if (line.startsWith('#'))
            continue;
        const [, coordinates, zone] = line.split('\t');
        if (wanted.has(zone)) {
            const point = parseIsoCoordinates(coordinates ?? '');
            if (point)
                found.set(zone, point);
        }
    }
    return found;
}
