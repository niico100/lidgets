const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

class Actor {
    constructor(props = {}) { Object.assign(this, {children: [], callbacks: {}}, props); }
    add_child(child) { this.children.push(child); }
    connect(signal, callback) { this.callbacks[signal] = callback; }
    click() { this.callbacks.clicked(); }
}
const file = {get_parent() { return this; }, get_child() { return this; }};
const context = vm.createContext({
    GObject: {registerClass: cls => cls}, PanelMenu: {Button: class {}},
    St: {BoxLayout: Actor, Button: Actor},
    Gio: {File: {new_for_uri: () => file}},
    GLib: {get_monotonic_time: () => 1e9, markup_escape_text: text => text},
    _: text => text,
});
vm.runInContext(fs.readFileSync('lidgets@neonshard.com/lib/quotes.js', 'utf8')
    .replace(/^export /gm, ''), context);
vm.runInContext(fs.readFileSync('lidgets@neonshard.com/lib/markets.js', 'utf8')
    .replace(/^import [\s\S]*?;\n/gm, '')
    .replaceAll('import.meta.url', "'file:///markets.js'")
    .replace('export const MarketsIndicator', 'globalThis.MarketsIndicator'), context);

// Independent fixtures keep the expected request mapping explicit.
const ranges = [
    ['1d', '1d', '5m'], ['1w', '5d', '30m'], ['1m', '1mo', '1h'],
    ['1y', '1y', '1d'], ['5y', '5y', '1wk'], ['max', 'max', '1mo'],
];
const symbols = ['AAPL', 'MSFT', 'BTC-USD'];
const reply = (price, currency = 'USD') => ({chart: {result: [{
    meta: {currency}, timestamp: [100, 200, 300],
    indicators: {quote: [{close: [price, null, price * 1.1]}]},
}]}});

for (const expanded of [false, true]) {
    const pending = [];
    const widget = Object.create(context.MarketsIndicator.prototype);
    Object.assign(widget, {
        _settings: {get_boolean: () => expanded}, menu: {isOpen: true},
        _range: '1d', _expanded: symbols[0], _rangeButtons: new Map(),
        _history: new Map(), _historyPending: new Set(), _graphs: new Map(),
        _rows: new Map(), _quotes: new Map(),
        _fetchJson: (url, callback) => pending.push({url, callback}),
    });
    const rows = Array.from({length: expanded ? 1 : symbols.length},
        () => widget._buildRangeRow());
    for (const symbol of symbols) {
        widget._graphs.set(symbol, {symbol, summary: expanded ? null : {
            clutter_text: {set_markup(markup) { this.markup = markup; }},
        }, area: {repaints: 0, queue_repaint() { this.repaints++; }}});
    }
    for (let index = 0; index < ranges.length; index++) {
        const [id, range, interval] = ranges[index];
        const visible = expanded ? symbols : [symbols[index % symbols.length]];
        widget._expanded = visible[0];
        const start = pending.length;
        rows[index % rows.length].children[index].click();
        for (const row of rows)
            assert.deepEqual(row.children.map(button => button.checked),
                ranges.map(([candidate]) => candidate === id));
        assert.equal(pending.length - start, visible.length);
        visible.forEach((symbol, offset) => assert.equal(pending[start + offset].url,
            `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=${range}&interval=${interval}`));
    }
    // Complete old ranges after MAX: they must not repaint the active graph.
    const maxStart = pending.length - (expanded ? symbols.length : 1);
    const repaints = () => [...widget._graphs.values()].reduce((sum, graph) => sum + graph.area.repaints, 0);
    const before = repaints();
    pending.slice(0, maxStart).forEach(({callback}, index) => callback(reply(100 + index)));
    assert.equal(repaints(), before);
    pending.slice(maxStart).forEach(({callback}, index) => callback(reply(200 + index)));
    assert.equal(repaints(), before + pending.length - maxStart);
    for (const [index, {url}] of pending.entries()) {
        const symbol = url.split('/').at(-1).split('?')[0];
        const id = ranges.find(([, range]) => new URL(url).searchParams.get('range') === range)[0];
        const data = widget._history.get(`${symbol}|${id}`).data;
        const price = index < maxStart ? 100 + index : 200 + index - maxStart;
        assert.equal(data.points.length, 2);
        assert.equal(data.points[0][1], price);
        assert.equal(data.points[1][1], price * 1.1);
    }
    // A cached range repaints immediately without issuing another request.
    const count = pending.length;
    rows[0].children[5].click();
    assert.equal(pending.length, count);
}
console.log('All six market ranges select consistently and isolate ticker data, caches and late replies.');
