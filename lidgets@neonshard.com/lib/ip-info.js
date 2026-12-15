/*
 * Pure helpers for the IP address widget: no GI imports, so tests can load
 * this file directly.
 */

// Link kinds, as `ip -details link` names them, that only a tunnel uses.
const VPN_KINDS = new Set([
    'tun', 'wireguard', 'ppp', 'xfrm', 'vti', 'vti6', 'ipip', 'gre', 'amneziawg',
]);

function parseFirst(text) {
    try {
        return JSON.parse(text)?.[0] ?? null;
    } catch {
        return null;
    }
}

/* `ip -json route get ADDRESS` -> the route in use, or null when there is none. */
export function parseRoute(text) {
    const route = parseFirst(text);
    if (!route?.dev)
        return null;
    return {dev: route.dev, id: [route.dev, route.gateway, route.prefsrc].join('|')};
}

/* `ip -json -details link show dev DEVICE` -> whether it is a VPN tunnel. */
export function isVpnLink(text) {
    return VPN_KINDS.has(parseFirst(text)?.linkinfo?.info_kind);
}

export function parseLookup(data) {
    if (data?.success !== true || typeof data.ip !== 'string' || !/^[0-9a-f.:]+$/i.test(data.ip))
        return null;
    const code = /^[A-Z]{2}$/.test(data.country_code) ? data.country_code : null;
    return {ip: data.ip, code, country: String(data.country ?? '')};
}

export function family(ip) {
    return ip.includes(':') ? 6 : 4;
}

/* Wait before the next lookup: five minutes, or sooner after failures. */
export function nextLookupSeconds(failures) {
    return failures === 0 ? 300 : Math.min(300, 15 * 2 ** (failures - 1));
}
