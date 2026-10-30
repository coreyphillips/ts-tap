/**
 * The parts of a URL that Go's url.ParseRequestURI accepts. Only what callers
 * need is kept: the lowercased scheme, the host with its port, and the port.
 */
export interface RequestUri {
	scheme: string;
	/** Unescaped host and optional port, as Go returns it. Empty for a path or opaque URI. */
	host: string;
	/** The port after the last colon of the host, or empty. */
	port: string;
}

const isAlpha = (c: string): boolean => /^[a-zA-Z]$/.test(c);
const isHex = (c: string | undefined): boolean =>
	c !== undefined && /^[0-9a-fA-F]$/.test(c);

const hasCtlByte = (s: string): boolean =>
	[...s].some((ch) => {
		const c = ch.charCodeAt(0);
		return c < 0x20 || c === 0x7f;
	});

// Go's getScheme. Returns undefined for "missing protocol scheme".
const splitScheme = (s: string): [string, string] | undefined => {
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (isAlpha(c)) continue;
		if (/[0-9+.-]/.test(c)) {
			if (i === 0) return ['', s];
			continue;
		}
		if (c === ':') {
			if (i === 0) return undefined;
			return [s.slice(0, i), s.slice(i + 1)];
		}
		return ['', s];
	}
	return ['', s];
};

const validOptionalPort = (port: string): boolean =>
	port === '' || /^:[0-9]*$/.test(port);

// Characters Go's shouldEscape lets through unescaped in a host name.
const HOST_OK = /^[a-zA-Z0-9\-_.~!$&'()*+,;=:[\]<>"]$/;

type EscapeMode = 'path' | 'host' | 'zone';

// Go's unescape: every '%' starts a two digit hex escape. Hosts also reject
// ASCII characters that would need escaping, and escapes below %80 other
// than %25. A zone may escape any byte it could write directly, and a
// space, but nothing else.
const validEscapes = (s: string, mode: EscapeMode): boolean => {
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (c === '%') {
			if (!isHex(s[i + 1]) || !isHex(s[i + 2])) return false;
			const esc = s.slice(i, i + 3);
			if (mode === 'host' && parseInt(s[i + 1], 16) < 8 && esc !== '%25') {
				return false;
			}
			if (mode === 'zone' && esc !== '%25') {
				const v = String.fromCharCode(parseInt(esc.slice(1), 16));
				if (v !== ' ' && !HOST_OK.test(v)) return false;
			}
			i += 2;
		} else if (mode !== 'path' && c.charCodeAt(0) < 0x80 && !HOST_OK.test(c)) {
			return false;
		}
	}
	return true;
};

const validUserinfo = (s: string): boolean =>
	/^[a-zA-Z0-9\-._:~!$&'()*+,;=%@]*$/.test(s) && validEscapes(s, 'path');

// netip.ParseAddr's IPv4 form: four decimal octets without leading zeros.
const validIPv4 = (s: string): boolean => {
	const octets = s.split('.');
	return (
		octets.length === 4 &&
		octets.every((o) => /^(0|[1-9][0-9]{0,2})$/.test(o) && Number(o) <= 255)
	);
};

// netip.ParseAddr's IPv6 form without a zone: eight groups of up to four hex
// digits, at most one '::' standing for one or more zero groups, and an
// optional IPv4 address as the last two groups.
const validIPv6 = (s: string): boolean => {
	const halves = s.split('::');
	if (halves.length > 2) return false;
	let groups = 0;
	for (let h = 0; h < halves.length; h++) {
		if (halves[h] === '') continue;
		const fields = halves[h].split(':');
		for (let f = 0; f < fields.length; f++) {
			const last = h === halves.length - 1 && f === fields.length - 1;
			if (last && fields[f].includes('.')) {
				if (!validIPv4(fields[f])) return false;
				groups += 2;
			} else if (/^[0-9a-fA-F]{1,4}$/.test(fields[f])) {
				groups += 1;
			} else {
				return false;
			}
		}
	}
	return halves.length === 2 ? groups < 8 : groups === 8;
};

// Go's parseHost for an IP literal: an IPv6 address, then optionally "%25"
// and a non-empty zone (RFC 6874). An IPv4 address is not an IP literal,
// though an IPv4-mapped IPv6 address is.
const validIpLiteral = (literal: string): boolean => {
	const zone = literal.indexOf('%25');
	const addr = zone < 0 ? literal : literal.slice(0, zone);
	if (!validIPv6(addr)) return false;
	if (zone < 0) return true;
	const z = literal.slice(zone);
	return z.length > 3 && validEscapes(z, 'zone');
};

const validHost = (scheme: string, host: string): boolean => {
	if (host.startsWith('[')) {
		const i = host.lastIndexOf(']');
		if (i < 0) return false;
		if (!validOptionalPort(host.slice(i + 1))) return false;
		return validIpLiteral(host.slice(1, i));
	}
	const i = host.lastIndexOf(':');
	if (i !== -1) {
		// Go 1.26 and later reject a second colon outside an IP literal, but
		// only for http and https.
		const strict = scheme === 'http' || scheme === 'https';
		if (strict && host.indexOf(':') !== i) return false;
		if (!validOptionalPort(host.slice(i))) return false;
	}
	return validEscapes(host, 'host');
};

const hostPort = (host: string): string => {
	const i = host.lastIndexOf(':');
	if (i !== -1 && validOptionalPort(host.slice(i))) return host.slice(i + 1);
	return '';
};

/**
 * Parses `s` as Go's url.ParseRequestURI does, which wants an absolute URI or
 * an absolute path, and returns undefined wherever Go returns an error. The
 * fragment is not split off, so a '#' in the host is an error, as in Go.
 */
export const parseRequestUri = (s: string): RequestUri | undefined => {
	if (s === '' || hasCtlByte(s)) return undefined;
	if (s === '*') return { scheme: '', host: '', port: '' };

	const split = splitScheme(s);
	if (!split) return undefined;
	const scheme = split[0].toLowerCase();
	let rest = split[1];

	if (rest.endsWith('?') && rest.split('?').length === 2) {
		rest = rest.slice(0, -1);
	} else {
		const q = rest.indexOf('?');
		if (q >= 0) rest = rest.slice(0, q);
	}

	if (!rest.startsWith('/')) {
		return scheme === '' ? undefined : { scheme, host: '', port: '' };
	}

	let host = '';
	if (scheme !== '' && rest.startsWith('//')) {
		let authority = rest.slice(2);
		const slash = authority.indexOf('/');
		if (slash >= 0) {
			rest = authority.slice(slash);
			authority = authority.slice(0, slash);
		} else {
			rest = '';
		}
		const at = authority.lastIndexOf('@');
		if (at >= 0 && !validUserinfo(authority.slice(0, at))) return undefined;
		host = at >= 0 ? authority.slice(at + 1) : authority;
		if (!validHost(scheme, host)) return undefined;
	}
	if (!validEscapes(rest, 'path')) return undefined;
	const hostBytes = Buffer.from(host, 'utf8');
	const decoded: number[] = [];
	for (let i = 0; i < hostBytes.length; i++) {
		if (hostBytes[i] === 0x25) {
			decoded.push(parseInt(hostBytes.subarray(i + 1, i + 3).toString(), 16));
			i += 2;
		} else decoded.push(hostBytes[i]);
	}
	host = Buffer.from(decoded).toString('utf8');
	return { scheme, host, port: hostPort(host) };
};
