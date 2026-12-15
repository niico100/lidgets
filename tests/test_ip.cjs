// Exercise route, link and lookup parsing without a network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('lidgets@neonshard.com/lib/ip-info.js', 'utf8')
    .replace(/^export /gm, '');
const context = vm.createContext({});
vm.runInContext(`${source}\nglobalThis.M = {parseRoute, isVpnLink, parseLookup, family, nextLookupSeconds};`, context);
const {M} = context;

const route = M.parseRoute('[{"dst":"1.1.1.1","gateway":"192.168.8.1","dev":"eth0","prefsrc":"192.168.8.216"}]');
assert.equal(route.dev, 'eth0');
assert.equal(route.id, 'eth0|192.168.8.1|192.168.8.216');
for (const bad of [null, '', '[]', '[{}]', 'RTNETLINK'])
    assert.equal(M.parseRoute(bad), null);

const link = kind => JSON.stringify([{ifname: 'x', linkinfo: {info_kind: kind}}]);
assert.equal(M.isVpnLink(link('wireguard')), true);
assert.equal(M.isVpnLink(link('tun')), true);
assert.equal(M.isVpnLink(link('bridge')), false);
assert.equal(M.isVpnLink('[{"ifname":"eth0"}]'), false);
assert.equal(M.isVpnLink(null), false);

const ok = M.parseLookup({success: true, ip: '192.0.2.1', country: 'Czechia', country_code: 'CZ'});
assert.deepEqual({...ok}, {ip: '192.0.2.1', code: 'CZ', country: 'Czechia'});
assert.equal(M.parseLookup({success: true, ip: '2001:db8::1'}).code, null);
assert.equal(M.parseLookup({success: false, message: 'Rate limit exceeded'}), null);
assert.equal(M.parseLookup({success: true, ip: '<b>'}), null);
assert.equal(M.parseLookup(null), null);

assert.equal(M.family('192.0.2.1'), 4);
assert.equal(M.family('2001:db8::1'), 6);
assert.deepEqual([0, 1, 2, 5, 9].map(M.nextLookupSeconds), [300, 15, 30, 240, 300]);
console.log('IP address tests passed');
