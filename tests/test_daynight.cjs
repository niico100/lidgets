// Sun position, terminator and timezone coordinates for the day/night map.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('lidgets@neonshard.com/lib/daynight.js', 'utf8')
    .replace(/^export /gm, '');
const context = vm.createContext({});
vm.runInContext(`${source}\nglobalThis.M = {subsolarPoint, terminatorLatitude, parseIsoCoordinates, zoneCoordinates};`, context);
const {subsolarPoint, terminatorLatitude, parseIsoCoordinates, zoneCoordinates} = context.M;
const near = (a, b, within, what) => assert.ok(Math.abs(a - b) <= within, `${what}: ${a} vs ${b}`);

// June solstice 2025 (02:42 UTC): sun over the Tropic of Cancer.
near(subsolarPoint(new Date(Date.UTC(2025, 5, 21, 2, 42))).lat, 23.44, 0.05, 'solstice declination');
// December solstice 2025 (15:03 UTC).
near(subsolarPoint(new Date(Date.UTC(2025, 11, 21, 15, 3))).lat, -23.44, 0.05, 'winter declination');
// Around 12:00 UTC the sun is near Greenwich, within the equation of time.
near(subsolarPoint(new Date(Date.UTC(2025, 3, 15, 12, 0))).lon, 0, 4.5, 'noon longitude');
near(subsolarPoint(new Date(Date.UTC(2025, 3, 15, 0, 0))).lon, -180 + 0.1, 4.5, 'midnight longitude');

// Northern summer: the terminator dips to 90-23 at the antisolar meridian.
const sun = {lat: 23, lon: 0};
near(terminatorLatitude(sun, 180), 67, 1e-9, 'polar day edge');
near(terminatorLatitude(sun, 0), -67, 1e-9, 'polar night edge');
near(terminatorLatitude(sun, 90), 0, 1e-9, 'dusk on the equator');
assert.ok(Number.isFinite(terminatorLatitude({lat: 0, lon: 0}, 45)), 'equinox stays finite');

assert.deepEqual({...parseIsoCoordinates('+5130-00008')}, {lat: 51.5, lon: -8 / 60});
near(parseIsoCoordinates('-332052+1510000').lat, -33.3478, 1e-3, 'seconds');
assert.equal(parseIsoCoordinates('nonsense'), null);
const found = zoneCoordinates('# c\nGB\t+513030-0000731\tEurope/London\nJP\t+353916+1394441\tAsia/Tokyo\n',
    ['Asia/Tokyo', 'Nowhere/Else']);
assert.deepEqual([...found.keys()], ['Asia/Tokyo']);
console.log('day/night ok');
