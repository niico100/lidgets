/*
 * Hardware sampling for the metrics widget.
 *
 * Everything here reads /proc and /sys, which are memory-backed: a read costs
 * a few microseconds and never touches the disk, so sampling synchronously on
 * the compositor thread is safe. The one exception is free space, which can
 * hit a real filesystem, so it is queried asynchronously and cached.
 *
 * This module imports only GLib/Gio -- no shell APIs -- so prefs.js can import
 * it too and offer exactly the metrics this machine can actually provide.
 */

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {GpuSensors} from './gpus.js';

export function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        if (!ok)
            return null;
        return new TextDecoder('utf-8').decode(bytes);
    } catch {
        return null;
    }
}

function readNumber(path) {
    const text = readText(path);
    if (text === null)
        return null;
    if (!text.trim())
        return null;
    const value = Number(text.trim());
    return Number.isFinite(value) ? value : null;
}

function listDir(path) {
    const names = [];
    try {
        const enumerator = Gio.File.new_for_path(path).enumerate_children(
            'standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        let info;
        while ((info = enumerator.next_file(null)) !== null)
            names.push(info.get_name());
        enumerator.close(null);
    } catch {
        // Missing or unreadable directory; callers treat this as "no sensor".
    }
    return names.sort();
}

export function formatBytes(bytes) {
    if (bytes === null || bytes === undefined)
        return '--';
    const units = ['B', 'K', 'M', 'G', 'T', 'P'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    const rounded = value >= 100 || unit === 0
        ? Math.round(value).toString()
        : value.toFixed(1);
    return `${rounded}${units[unit]}`;
}

function formatRate(bytesPerSecond) {
    return `${formatBytes(bytesPerSecond)}/s`;
}

/*
 * A no-op marker so xgettext collects these titles. They cannot be translated
 * here: this module is imported by the preferences process too, which has no
 * access to the shell's gettext. Callers wrap them with _() at display time.
 */
const N_ = text => text;

/*
 * Every metric the widget knows about. `id` is what lands in the
 * metrics-show setting, `name` and `icon` are the two available panel
 * identifiers, and `title` is the longer form used in the dropdown and prefs.
 */
export const METRIC_DEFS = [
    {id: 'cpu', name: 'CPU', icon: 'cpu-symbolic.svg', title: N_('CPU Load')},
    {id: 'cpu-temp', name: 'CPU', icon: 'temperature-symbolic.svg', title: N_('CPU Temp')},
    {id: 'ram', name: 'RAM', icon: 'memory-symbolic.svg', title: N_('RAM')},
    {id: 'swap', name: 'SWAP', icon: 'memory-symbolic.svg', title: N_('Swap')},
    {id: 'disk', name: 'DISK', icon: 'storage-symbolic.svg', title: N_('Disk Free')},
    {id: 'net', name: 'NET', icon: 'network-symbolic.svg', title: N_('Network')},
    {id: 'fan', name: 'FAN', icon: 'fan-symbolic.svg', title: N_('Fan')},
    {id: 'battery', name: 'BAT', icon: 'battery-symbolic.svg', title: N_('Battery')},
    {id: 'audio-out', name: 'OUT', icon: 'speaker-symbolic.svg', title: N_('Audio Output')},
    {id: 'audio-in', name: 'MIC', icon: 'microphone-symbolic.svg', title: N_('Audio Input')},
];

/*
 * Default sink and source volume, mute state and device name, one block per
 * device. Run through wpctl in a subprocess, so it is queried asynchronously.
 */
const AUDIO_SCRIPT = ['SINK', 'SOURCE'].map(kind =>
    `echo "@${kind}"; wpctl get-volume @DEFAULT_AUDIO_${kind}@; ` +
    `wpctl inspect @DEFAULT_AUDIO_${kind}@ | grep -m1 'node.description'`).join('; ');

export function parseAudio(text) {
    const out = {};
    // Split on marker lines only, so an '@' in a device name is harmless.
    const parts = text.split(/^@(SINK|SOURCE)$/m);
    for (let i = 1; i + 1 < parts.length; i += 2) {
        const [kind, lines] = [parts[i], [parts[i + 1]]];
        const id = {SINK: 'audio-out', SOURCE: 'audio-in'}[kind];
        const volume = lines.join('\n').match(/Volume:\s*([\d.]+)(\s*\[MUTED\])?/);
        if (!id || !volume)
            continue;
        const name = lines.join('\n').match(/node\.description\s*=\s*"(.*)"/)?.[1] ?? '';
        out[id] = {percent: Math.round(Number(volume[1]) * 100), muted: Boolean(volume[2]), name};
    }
    return out;
}

export class Sensors {
    constructor(settings = null) {
        this._hwmon = this._findHwmon();
        this._gpus = new GpuSensors(settings, {readText, readNumber, listDir, formatBytes});
        this._cpuTemp = this._findCpuTemp();
        this._fan = this._findFan();
        this._battery = this._findBattery();
        this._cancellable = new Gio.Cancellable();
        this._destroyed = false;

        this._prevCpu = null;
        this._prevNet = null;
        this._diskCache = null;
        this._diskPending = false;
        this._diskMount = '/';
        this._audio = GLib.find_program_in_path('wpctl') !== null;
        this._audioCache = {};
        this._audioPending = false;
    }

    /* ------------------------------------------------------------ discovery */

    _findHwmon() {
        const map = {};
        for (const entry of listDir('/sys/class/hwmon')) {
            const path = `/sys/class/hwmon/${entry}`;
            const name = readText(`${path}/name`);
            if (name) {
                // First device wins; duplicate names (multiple nvme, say) are
                // rare and the first is as good a choice as any.
                const key = name.trim();
                if (!(key in map))
                    map[key] = path;
            }
        }
        return map;
    }

    /*
     * On AMD, k10temp exposes Tctl (a control value that can read high) and
     * sometimes Tccd. Prefer a die sensor when labelled, otherwise temp1.
     * Intel's coretemp and the ACPI thermal zone are the fallbacks.
     */
    _findCpuTemp() {
        for (const name of ['k10temp', 'coretemp', 'zenpower',
            'cpu_thermal', 'nct6775', 'it87', 'acpitz']) {
            const path = this._hwmon[name];
            if (!path)
                continue;
            const preferred = this._findLabelledTemp(path, /Tccd|Package|Core 0/i);
            if (preferred)
                return preferred;
            const generic = this._findTempInput(path);
            if (generic)
                return generic;
        }
        return null;
    }

    _findLabelledTemp(hwmonPath, pattern) {
        if (!hwmonPath)
            return null;
        for (const entry of listDir(hwmonPath)) {
            const match = entry.match(/^(temp\d+)_label$/);
            if (!match)
                continue;
            const label = readText(`${hwmonPath}/${entry}`);
            if (label && pattern.test(label.trim())) {
                const input = `${hwmonPath}/${match[1]}_input`;
                if (GLib.file_test(input, GLib.FileTest.EXISTS))
                    return input;
            }
        }
        return null;
    }

    _findTempInput(hwmonPath) {
        if (!hwmonPath)
            return null;
        for (const entry of listDir(hwmonPath)) {
            if (/^temp\d+_input$/.test(entry))
                return `${hwmonPath}/${entry}`;
        }
        return null;
    }

    _findFan() {
        for (const name of ['gpdfan', 'amdgpu', 'thinkpad', 'dell_smm',
            'nct6775', 'it87', 'applesmc', 'acpi_fan']) {
            const path = this._hwmon[name];
            if (!path)
                continue;
            for (const entry of listDir(path)) {
                if (/^fan\d+_input$/.test(entry))
                    return `${path}/${entry}`;
            }
        }
        return null;
    }

    _findBattery() {
        for (const entry of listDir('/sys/class/power_supply')) {
            const path = `/sys/class/power_supply/${entry}`;
            const type = readText(`${path}/type`);
            if (type && type.trim() === 'Battery' &&
                GLib.file_test(`${path}/capacity`, GLib.FileTest.EXISTS))
                return path;
        }
        return null;
    }

    /*
     * Metric ids this machine can actually populate. Prefs uses this to hide
     * switches for sensors that would only ever read "--".
     */
    autoPrimaryGpu() {
        return this._gpus.autoPrimary();
    }

    available() {
        const ok = new Set(['cpu', 'ram', 'disk', 'net']);

        // A swapless machine should not get a row that permanently reads "off".
        const mem = this._sampleMem();
        if (mem && mem.swapTotal > 0)
            ok.add('swap');

        if (this._cpuTemp)
            ok.add('cpu-temp');
        if (this._fan)
            ok.add('fan');
        if (this._battery)
            ok.add('battery');
        if (this._audio) {
            ok.add('audio-out');
            ok.add('audio-in');
        }
        return [...METRIC_DEFS.filter(def => ok.has(def.id)), ...this._gpus.available()];
    }

    /* -------------------------------------------------------------- sampling */

    setDiskMount(mount) {
        if (mount !== this._diskMount) {
            this._diskMount = mount || '/';
            this._diskCache = null;
        }
    }

    _sampleCpu() {
        const text = readText('/proc/stat');
        if (!text)
            return null;
        const line = text.split('\n', 1)[0];
        const fields = line.trim().split(/\s+/).slice(1).map(Number);
        if (fields.length < 4)
            return null;

        // user nice system idle iowait irq softirq steal ...
        const idle = fields[3] + (fields[4] ?? 0);
        const total = fields.reduce((sum, value) => sum + value, 0);
        const prev = this._prevCpu;
        this._prevCpu = {idle, total};

        if (!prev)
            return null;
        const deltaTotal = total - prev.total;
        const deltaIdle = idle - prev.idle;
        if (deltaTotal <= 0)
            return null;
        return Math.max(0, Math.min(100,
            Math.round(100 * (deltaTotal - deltaIdle) / deltaTotal)));
    }

    _sampleMem() {
        const text = readText('/proc/meminfo');
        if (!text)
            return null;
        const values = {};
        for (const line of text.split('\n')) {
            const match = line.match(/^(\w+):\s+(\d+) kB$/);
            if (match)
                values[match[1]] = Number(match[2]) * 1024;
        }
        const memTotal = values.MemTotal ?? 0;
        // MemAvailable is the kernel's own estimate of what a new workload
        // could claim; it is a far better "used" baseline than MemFree.
        const memUsed = memTotal - (values.MemAvailable ?? values.MemFree ?? 0);
        const swapTotal = values.SwapTotal ?? 0;
        const swapUsed = swapTotal - (values.SwapFree ?? 0);
        return {memTotal, memUsed, swapTotal, swapUsed};
    }

    _sampleNet() {
        const text = readText('/proc/net/dev');
        if (!text)
            return null;
        let rx = 0;
        let tx = 0;
        for (const line of text.split('\n').slice(2)) {
            const match = line.match(/^\s*([\w.-]+):\s*(.*)$/);
            if (!match)
                continue;
            // Loopback and virtual bridges are local noise, not throughput.
            if (/^(lo|docker|veth|virbr|br-|podman)/.test(match[1]))
                continue;
            const fields = match[2].trim().split(/\s+/).map(Number);
            rx += fields[0] ?? 0;
            tx += fields[8] ?? 0;
        }

        const now = GLib.get_monotonic_time();
        const prev = this._prevNet;
        this._prevNet = {rx, tx, now};

        if (!prev)
            return null;
        const seconds = (now - prev.now) / 1e6;
        if (seconds <= 0)
            return null;
        return {
            rx: Math.max(0, (rx - prev.rx) / seconds),
            tx: Math.max(0, (tx - prev.tx) / seconds),
        };
    }

    /*
     * Free space can block on a real filesystem, so it is refreshed off the
     * main loop and the previous answer is reused until the new one lands.
     */
    _refreshDiskAsync() {
        if (this._diskPending)
            return;
        this._diskPending = true;
        const file = Gio.File.new_for_path(this._diskMount);
        file.query_filesystem_info_async(
            'filesystem::free,filesystem::size',
            GLib.PRIORITY_LOW, this._cancellable, (source, result) => {
                try {
                    const info = source.query_filesystem_info_finish(result);
                    if (this._destroyed)
                        return;
                    this._diskCache = {
                        free: info.get_attribute_uint64('filesystem::free'),
                        size: info.get_attribute_uint64('filesystem::size'),
                    };
                } catch {
                    if (!this._destroyed)
                        this._diskCache = null;
                } finally {
                    if (!this._destroyed)
                        this._diskPending = false;
                }
            });
    }

    _refreshAudioAsync() {
        if (this._audioPending)
            return;
        this._audioPending = true;
        try {
            const proc = Gio.Subprocess.new(['sh', '-c', AUDIO_SCRIPT],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            proc.communicate_utf8_async(null, this._cancellable, (source, result) => {
                try {
                    const [, stdout] = source.communicate_utf8_finish(result);
                    if (!this._destroyed)
                        this._audioCache = parseAudio(stdout ?? '');
                } catch {
                    if (!this._destroyed)
                        this._audioCache = {};
                } finally {
                    if (!this._destroyed)
                        this._audioPending = false;
                }
            });
        } catch {
            this._audioPending = false;
        }
    }

    /*
     * Returns {id: {short, detail}} for every available metric. `short` is the
     * compact panel form; `detail` is the fuller dropdown form.
     */
    sample() {
        const out = {};
        const put = (id, short, detail) => {
            out[id] = {short, detail: detail ?? short};
        };

        const cpu = this._sampleCpu();
        put('cpu', cpu === null ? '--' : `${cpu}%`);

        const mem = this._sampleMem();
        if (mem && mem.memTotal > 0) {
            const percent = Math.round(100 * mem.memUsed / mem.memTotal);
            put('ram', `${percent}%`,
                `${percent}%  (${formatBytes(mem.memUsed)} of ${formatBytes(mem.memTotal)})`);
            if (mem.swapTotal > 0) {
                const swapPercent = Math.round(100 * mem.swapUsed / mem.swapTotal);
                put('swap', `${swapPercent}%`,
                    `${swapPercent}%  (${formatBytes(mem.swapUsed)} of ${formatBytes(mem.swapTotal)})`);
            } else {
                put('swap', 'off');
            }
        } else {
            put('ram', '--');
            put('swap', '--');
        }

        this._refreshDiskAsync();
        if (this._diskCache) {
            const {free, size} = this._diskCache;
            const usedPercent = size > 0
                ? Math.round(100 * (size - free) / size) : 0;
            put('disk', formatBytes(free),
                `${formatBytes(free)} free of ${formatBytes(size)}  (${usedPercent}% used)  on ${this._diskMount}`);
        } else {
            put('disk', '--');
        }

        Object.assign(out, this._gpus.sample());
        if (this._cpuTemp) {
            const milli = readNumber(this._cpuTemp);
            put('cpu-temp', milli === null ? '--' : `${Math.round(milli / 1000)}°C`);
        }

        if (this._fan) {
            const rpm = readNumber(this._fan);
            put('fan', rpm === null ? '--' : `${Math.round(rpm)}rpm`);
        }

        const net = this._sampleNet();
        if (net) {
            put('net', `↓${formatBytes(net.rx)} ↑${formatBytes(net.tx)}`,
                `down ${formatRate(net.rx)}   up ${formatRate(net.tx)}`);
        } else {
            put('net', '↓-- ↑--');
        }

        if (this._battery) {
            const capacity = readNumber(`${this._battery}/capacity`);
            const status = (readText(`${this._battery}/status`) ?? '').trim();
            const charging = status === 'Charging' ? '⚡' : '';
            put('battery',
                capacity === null ? '--' : `${charging}${Math.round(capacity)}%`,
                capacity === null ? '--' : `${Math.round(capacity)}%  (${status || 'unknown'})`);
        }

        if (this._audio) {
            this._refreshAudioAsync();
            for (const id of ['audio-out', 'audio-in']) {
                const audio = this._audioCache[id];
                if (!audio) {
                    put(id, '--');
                    continue;
                }
                const level = audio.muted ? 'muted' : `${audio.percent}%`;
                put(id, level, audio.name ? `${level}  (${audio.name})` : level);
            }
        }

        return out;
    }

    destroy() {
        this._destroyed = true;
        this._cancellable.cancel();
        this._gpus.destroy();
    }
}

/*
 * Mount points worth offering in prefs: real, writable filesystems, skipping
 * the pseudo and container mounts that would only confuse the list.
 */
export function listMountPoints() {
    const text = readText('/proc/mounts');
    if (!text)
        return ['/'];

    const skipTypes = new Set([
        'proc', 'sysfs', 'devtmpfs', 'devpts', 'tmpfs', 'securityfs',
        'cgroup', 'cgroup2', 'pstore', 'efivarfs', 'bpf', 'autofs',
        'hugetlbfs', 'mqueue', 'debugfs', 'tracefs', 'fusectl',
        'configfs', 'ramfs', 'binfmt_misc', 'squashfs', 'nsfs', 'overlay',
        'rpc_pipefs', 'selinuxfs', 'fuse.gvfsd-fuse', 'fuse.portal',
    ]);

    const mounts = new Set(['/']);
    for (const line of text.split('\n')) {
        const [, target, type] = line.split(/\s+/);
        if (!target || !type || skipTypes.has(type))
            continue;
        if (target.startsWith('/proc') || target.startsWith('/sys') ||
            target.startsWith('/dev') || target.startsWith('/run'))
            continue;
        // /proc/mounts octal-escapes spaces and friends.
        mounts.add(target.replace(/\\040/g, ' '));
    }
    return [...mounts].sort();
}
