// Exercise the panel text for every choice of weather readings.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('lidgets@neonshard.com/lib/weather-panel.js', 'utf8')
    .replace(/^export /gm, '');
const context = vm.createContext({});
vm.runInContext(`${source}\nglobalThis.M = {WEATHER_PARTS, panelText};`, context);
const {WEATHER_PARTS, panelText} = context.M;
const now = {symbol: '☁️', temperature: 0, rain: 0, high: 8, low: -1};

assert.equal(panelText(WEATHER_PARTS, now), '☁️ 0°  0%🌧  H:8° L:-1°');
const alone = {symbol: '☁️', temperature: '0°', rain: '0%🌧', high: 'H:8°', low: 'L:-1°'};
for (const part of WEATHER_PARTS)
    assert.equal(panelText([part], now), alone[part]);
assert.equal(panelText(['low', 'symbol'], now), '☁️  L:-1°');
assert.equal(panelText([], now), '☁️');
console.log('weather panel ok');
