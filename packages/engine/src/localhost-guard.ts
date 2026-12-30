const ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export class LocalhostGuardError extends Error {
  readonly blockedUrl: string;

  constructor(blockedUrl: string, reason: string) {
    super(`Localhost sandbox blocked request to "${blockedUrl}": ${reason}`);
    this.name = 'LocalhostGuardError';
    this.blockedUrl = blockedUrl;
  }
}

/**
 * Hard-locks all outbound HTTP requests to loopback addresses only.
 * Rejects non-HTTP(S) schemes, credentials, external domains, and alternate loopback representations.
 */
export function assertLocalhostUrl(rawUrl: string): URL {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new LocalhostGuardError(String(rawUrl), 'URL must be a non-empty string');
  }

  // Extract authority hostname before URL normalization so tricks like 0x7f000001 or 127.1 fail explicitly.
  const schemeMatch = rawUrl.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]+)/);
  if (!schemeMatch) {
    throw new LocalhostGuardError(rawUrl, 'URL must include http:// or https:// scheme and host');
  }
  const rawScheme = schemeMatch[1]!.toLowerCase();
  if (rawScheme !== 'http' && rawScheme !== 'https') {
    throw new LocalhostGuardError(rawUrl, `disallowed protocol "${rawScheme}:"`);
  }

  const rawAuthority = schemeMatch[2]!;
  if (rawAuthority.includes('@')) {
    throw new LocalhostGuardError(rawUrl, 'embedded userinfo credentials are not permitted');
  }

  const rawHost = rawAuthority.startsWith('[')
    ? rawAuthority.slice(0, rawAuthority.indexOf(']') + 1).toLowerCase()
    : rawAuthority.split(':')[0]!.toLowerCase();

  if (!ALLOWED_HOSTS.has(rawHost)) {
    throw new LocalhostGuardError(
      rawUrl,
      `host "${rawHost}" is not in loopback allowlist (localhost, 127.0.0.1, ::1)`,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new LocalhostGuardError(rawUrl, 'invalid URL syntax');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new LocalhostGuardError(rawUrl, `disallowed protocol "${parsed.protocol}"`);
  }

  const normalizedHost = parsed.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.has(normalizedHost)) {
    throw new LocalhostGuardError(
      rawUrl,
      `resolved hostname "${normalizedHost}" is not a loopback address`,
    );
  }

  return parsed;
}
