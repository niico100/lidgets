// Exercise display parsing, mode choice and relayout without touching Mutter.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('lidgets@neonshard.com/lib/display-config.js', 'utf8')
    .replace(/^export /gm, '');
const context = vm.createContext({});
vm.runInContext(`${source}\nglobalThis.M = {parseState, nativeMode, nativeTarget, refreshOptions, orientation, buildConfig, formatHz, fastestMode, refreshChoices};`, context);
const {M} = context;
// Values from the vm realm have foreign prototypes; compare them as JSON.
const plain = v => JSON.parse(JSON.stringify(v));
const scales = [1, 1.25, 1.5, 2];
const mode = (w, h, hz, props = {}, vrr = false) =>
    [`${w}x${h}@${hz}${vrr ? '+vrr' : ''}`, w, h, hz, 1, scales,
        vrr ? {...props, 'refresh-rate-mode': 'variable'} : props];
const state = M.parseState([7, [
    [['DP-1', 'GSM', 'LG', '1'], [mode(3840, 2160, 59.997, {'is-current': true, 'is-preferred': true}),
        mode(3840, 2160, 30), mode(1920, 1080, 60)], {'display-name': 'LG', 'color-mode': 0}],
    [['DP-2', 'SAM', 'G80', '2'], [mode(6144, 3456, 59.994, {'is-current': true}),
        mode(3840, 2160, 164.99, {'is-preferred': true}), mode(3840, 2160, 164.99, {}, true),
        mode(3840, 2160, 119.88)], {'display-name': 'Samsung'}],
    [['eDP-1', 'JDI', 'GPD', '3'], [mode(2560, 1600, 60, {'is-preferred': true})],
        {'display-name': 'Built-in', 'is-builtin': true}],
], [[0, 0, 1.5, 1, false, [['DP-1', 'GSM', 'LG', '1']], {}],
    [1440, 353, 2, 0, true, [['DP-2', 'SAM', 'G80', '2']], {}]], {'layout-mode': 1}]);
const [lg, sam, edp] = state.displays;
assert.deepEqual([edp.number, lg.number, sam.number], [1, 2, 3]);
assert.equal(M.nativeMode(sam).width, 6144);
assert.equal(M.orientation(lg), 'Portrait (90°)');
assert.equal(M.orientation(sam), 'Landscape');
assert.equal(M.formatHz(59.997), '60 Hz');
assert.equal(M.formatHz(59.94), '59.94 Hz');
assert.equal(M.fastestMode(sam).refresh, 164.99);
assert.deepEqual(plain(M.refreshOptions(lg, lg.current).map(m => m.id)), ['3840x2160@59.997', '3840x2160@30']);
// Fixed-rate current mode keeps fixed-rate twins.
assert.deepEqual(plain(M.refreshOptions(sam, {width: 3840, height: 2160}).map(m => m.id)),
    ['3840x2160@164.99', '3840x2160@119.88']);
assert.equal(M.buildConfig(state, 'eDP-1', '2560x1600@60'), null);
// Shrinking the portrait LG pulls the Samsung left so they still touch.
const config = M.buildConfig(state, 'DP-1', '1920x1080@60');
assert.deepEqual(plain(config), [
    [0, 0, 1.5, 1, false, [['DP-1', '1920x1080@60', {'color-mode': 0}]]],
    [720, 353, 2, 0, true, [['DP-2', '6144x3456@59.994', {}]]],
]);
console.log('displays ok');
// A display with one rate at its resolution is offered faster ones elsewhere.
assert.deepEqual(plain(M.refreshChoices(sam).map(c => c.label)),
    ['60 Hz', '165 Hz @ 3840×2160']);
console.log('refresh choices ok');
