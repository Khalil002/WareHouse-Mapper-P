// HTTP hardening helpers: security headers, cookies, client IP, rate limiting, constant-time compare.
import crypto from 'node:crypto';

/** Strict Content-Security-Policy: no inline or third-party scripts, no framing. */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'", // style="" attributes set by the UI; no inline <style> or <script>
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export function securityHeaders(res, { https }) {
  res.setHeader('content-security-policy', CSP);
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  res.setHeader('cross-origin-opener-policy', 'same-origin');
  res.setHeader('cross-origin-resource-policy', 'same-origin');
  if (https) res.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains');
}

export function isHttps(req, cfg) {
  return Boolean(req.socket.encrypted) || (cfg.trustProxy && req.headers['x-forwarded-proto'] === 'https');
}

export function clientIp(req, cfg) {
  if (cfg.trustProxy) {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd;
  }
  return req.socket.remoteAddress || 'unknown';
}

export function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}

export function sessionCookie(name, value, { maxAgeSeconds, secure }) {
  return [
    `${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAgeSeconds}`, secure ? 'Secure' : '',
  ].filter(Boolean).join('; ');
}

export function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

/** Fixed-window counter: allow `limit` hits per `windowMs` for each key. */
export class RateLimiter {
  constructor(limit, windowMs) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.hits = new Map();
  }

  /** Records a hit; returns seconds to wait if over the limit, else 0. */
  hit(key) {
    const now = Date.now();
    let h = this.hits.get(key);
    if (!h || now - h.start >= this.windowMs) {
      h = { start: now, count: 0 };
      this.hits.set(key, h);
      if (this.hits.size > 10000) this.sweep(now);
    }
    h.count++;
    return h.count > this.limit ? Math.ceil((h.start + this.windowMs - now) / 1000) : 0;
  }

  blocked(key) {
    const h = this.hits.get(key);
    if (!h || Date.now() - h.start >= this.windowMs) return 0;
    return h.count >= this.limit ? Math.ceil((h.start + this.windowMs - Date.now()) / 1000) : 0;
  }

  reset(key) { this.hits.delete(key); }

  sweep(now) { for (const [k, h] of this.hits) if (now - h.start >= this.windowMs) this.hits.delete(k); }
}
