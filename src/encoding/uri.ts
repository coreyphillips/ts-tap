/**
 * The parts of a URL that Go's url.ParseRequestURI accepts. Only what callers
 * need is kept: the lowercased scheme, the host with its port, and the port.
 */
export interface RequestUri {
	scheme: string;
	/** Host and optional port, as written. Empty for a path or opaque URI. */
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

// Go's unescape: every '%' starts a two digit hex escape. Hosts also reject
// ASCII characters that would need escaping, and escapes below %80 other
// than %25.
const validEscapes = (s: string, host: boolean): boolean => {
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (c === '%') {
			if (!isHex(s[i + 1]) || !isHex(s[i + 2])) return false;
			if (host && parseInt(s[i + 1], 16) < 8 && s.slice(i, i + 3) !== '%25') {
				return false;
			}
			i += 2;
		} else if (host && c.charCodeAt(0) < 0x80 && !HOST_OK.test(c)) {
			return false;
		}
	}
	return true;
};

const validUserinfo = (s: string): boolean =>
	/^[a-zA-Z0-9\-._:~!$&'()*+,;=%@]*$/.test(s) && validEscapes(s, false);

const validHost = (host: string): boolean => {
	if (host.startsWith('[')) {
		const i = host.lastIndexOf(']');
		if (i < 0) return false;
		if (!validOptionalPort(host.slice(i + 1))) return false;
		// The zone of an IPv6 literal is escaped like a path.
		return validEscapes(host.slice(0, i + 1).replace(/%25.*$/, ''), true);
	}
	const i = host.lastIndexOf(':');
	if (i !== -1 && !validOptionalPort(host.slice(i))) return false;
	return validEscapes(host, true);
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
		if (!validHost(host)) return undefined;
	}
	if (!validEscapes(rest, false)) return undefined;
	return { scheme, host, port: hostPort(host) };
};
