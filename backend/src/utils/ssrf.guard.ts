import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import dns from 'node:dns';

/**
 * Validates URLs and safely performs HTTP/HTTPS fetches to prevent Server-Side Request Forgery (SSRF).
 * Blocks loopback, private IPv4/IPv6 networks, cloud metadata services, and non-HTTP protocols.
 * Hardened with real-time socket-level IP pinning to eliminate TOCTOU DNS rebinding attacks.
 */
export class SsrfGuard {
  // Cloud metadata and loopback IP ranges to block
  private static readonly BLOCKED_HOSTS = new Set([
    'localhost',
    '127.0.0.1',
    '::1',
    '169.254.169.254', // AWS/GCP/Azure link-local metadata
    'metadata.google.internal',
    'instance-data',
  ]);

  /**
   * Checks if an IP address falls within private, loopback, or link-local ranges
   */
  public static isPrivateIp(ip: string): boolean {
    const isV4 = net.isIPv4(ip);
    const isV6 = net.isIPv6(ip);

    if (!isV4 && !isV6) return false;

    if (isV4) {
      const parts = ip.split('.').map(Number);
      // 127.0.0.0/8 (Loopback)
      if (parts[0] === 127) return true;
      // 10.0.0.0/8 (Private)
      if (parts[0] === 10) return true;
      // 172.16.0.0/12 (Private)
      if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
      // 192.168.0.0/16 (Private)
      if (parts[0] === 192 && parts[1] === 168) return true;
      // 169.254.0.0/16 (Link-local / Cloud metadata)
      if (parts[0] === 169 && parts[1] === 254) return true;
      // 0.0.0.0/8
      if (parts[0] === 0) return true;
    }

    if (isV6) {
      const lower = ip.toLowerCase();
      // ::1 Loopback
      if (lower === '::1' || lower.endsWith(':1')) return true;
      // fc00::/7 (Unique local address)
      if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
      // fe80::/10 (Link-local)
      if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true;
    }

    return false;
  }

  /**
   * Validates a URL string before fetching.
   * Throws Error if URL is invalid, non-http(s), or resolves to restricted infrastructure.
   */
  public static async validateUrl(urlString: string): Promise<URL> {
    let parsed: URL;
    try {
      parsed = new URL(urlString);
    } catch {
      throw new Error('Invalid URL format.');
    }

    // Only allow HTTP and HTTPS protocols
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Forbidden protocol: "${parsed.protocol}". Only HTTP and HTTPS are permitted.`);
    }

    const hostname = parsed.hostname.toLowerCase();

    // Check blacklist
    if (this.BLOCKED_HOSTS.has(hostname)) {
      throw new Error(`Access to restricted internal host "${hostname}" is blocked.`);
    }

    // Check if hostname is direct IP and if it is private
    if (this.isPrivateIp(hostname)) {
      throw new Error(`Access to private/local network IP "${hostname}" is blocked.`);
    }

    // Resolve DNS and validate every resolved IP against private CIDRs (prevents DNS rebinding)
    try {
      const records = await dns.promises.lookup(hostname, { all: true });
      for (const record of records) {
        if (this.isPrivateIp(record.address)) {
          throw new Error(`DNS resolution for "${hostname}" resolved to restricted IP "${record.address}".`);
        }
      }
    } catch (dnsErr: any) {
      if (dnsErr.message.includes('restricted IP')) {
        throw dnsErr;
      }
      throw new Error(`Failed to resolve DNS for host "${hostname}": ${dnsErr.message}`);
    }

    return parsed;
  }

  /**
   * TOCTOU-Immune Fetch:
   * Resolves DNS, validates all destination IPs against private/metadata CIDRs,
   * and pins the socket directly to the validated IP using custom lookup.
   * Follows redirects with full re-validation on every hop.
   */
  public static async safeFetch(
    targetUrl: string,
    options: {
      headers?: Record<string, string>;
      maxRedirects?: number;
      timeoutMs?: number;
    } = {}
  ): Promise<{ status: number; headers: Map<string, string>; text: () => Promise<string>; ok: boolean; url: string }> {
    let currentUrl = targetUrl;
    let redirectsRemaining = options.maxRedirects !== undefined ? options.maxRedirects : 3;

    while (true) {
      let parsed: URL;
      try {
        parsed = new URL(currentUrl);
      } catch {
        throw new Error('Invalid URL format.');
      }

      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Forbidden protocol: "${parsed.protocol}". Only HTTP and HTTPS are permitted.`);
      }

      const hostname = parsed.hostname.toLowerCase();
      if (this.BLOCKED_HOSTS.has(hostname)) {
        throw new Error(`Access to restricted internal host "${hostname}" is blocked.`);
      }
      if (this.isPrivateIp(hostname)) {
        throw new Error(`Access to private/local network IP "${hostname}" is blocked.`);
      }

      // DNS lookup
      let records: dns.LookupAddress[];
      try {
        records = await dns.promises.lookup(hostname, { all: true });
      } catch (err: any) {
        throw new Error(`Failed to resolve DNS for host "${hostname}": ${err.message}`);
      }

      if (records.length === 0) {
        throw new Error(`No DNS records found for host "${hostname}".`);
      }

      for (const rec of records) {
        if (this.isPrivateIp(rec.address)) {
          throw new Error(`DNS resolution for "${hostname}" resolved to restricted IP "${rec.address}".`);
        }
      }

      const primaryRecord = records[0];
      const validatedIp = primaryRecord.address;
      const isIPv6 = primaryRecord.family === 6;
      const isHttps = parsed.protocol === 'https:';
      const port = parsed.port ? parseInt(parsed.port, 10) : (isHttps ? 443 : 80);

      // Execute request with pinned socket lookup (TOCTOU immune)
      const res = await new Promise<{
        status: number;
        headers: Map<string, string>;
        body: Buffer;
        url: string;
      }>((resolve, reject) => {
        const timeoutMs = options.timeoutMs || 8000;
        const reqModule = isHttps ? https : http;

        const req = reqModule.request({
          protocol: parsed.protocol,
          host: hostname,
          port,
          path: parsed.pathname + parsed.search,
          method: 'GET',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) DentalAssistant/1.0',
            Host: hostname,
            ...(options.headers || {}),
          },
          // Pinned socket lookup: guarantees network socket connects strictly to the validated IP
          lookup: (_hostname, _opts, callback) => {
            callback(null, validatedIp, isIPv6 ? 6 : 4);
          },
          // Pinned TLS SNI servername
          servername: hostname,
          timeout: timeoutMs,
        }, (httpRes) => {
          const chunks: Buffer[] = [];
          httpRes.on('data', (c) => chunks.push(c));
          httpRes.on('end', () => {
            const resHeaders = new Map<string, string>();
            for (const [k, v] of Object.entries(httpRes.headers)) {
              if (v !== undefined) {
                resHeaders.set(k.toLowerCase(), Array.isArray(v) ? v.join(', ') : v);
              }
            }
            resolve({
              status: httpRes.statusCode || 200,
              headers: resHeaders,
              body: Buffer.concat(chunks),
              url: currentUrl,
            });
          });
        });

        req.on('timeout', () => {
          req.destroy(new Error('Request timed out.'));
        });
        req.on('error', (err) => {
          reject(err);
        });
        req.end();
      });

      // Handle redirects with strict hop re-validation
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers.get('location');
        if (!location) {
          throw new Error(`Redirect HTTP ${res.status} missing Location header.`);
        }
        if (redirectsRemaining <= 0) {
          throw new Error('Too many redirects encountered while fetching URL.');
        }
        redirectsRemaining--;
        currentUrl = new URL(location, currentUrl).href;
        continue;
      }

      return {
        status: res.status,
        headers: res.headers,
        ok: res.status >= 200 && res.status < 300,
        url: res.url,
        text: async () => res.body.toString('utf8'),
      };
    }
  }
}
