// Shared Cybersecurity & Cryptographic Auth Utilities for Vortex Esports APIs
// Zero external dependencies — built on Node.js native `crypto`

import crypto from 'crypto';

export const SUPABASE_URL = process.env.SUPABASE_URL || "https://vufeeywjdrxxxdkwwkzx.supabase.co";
export const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ||
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InZ1ZmVleXdqZHJ4eHhka3d3a3p4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODY5NjI1ODQsImV4cCI6MjEwMjUzODU4NH0.kKTxCwYDaDuVEcanoEn33F_et3RCfHTyIlZyBqq_XNs";

export function getSupabaseServiceKey() {
  return process.env.SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY;
}

export function getSigningSecret() {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16) {
    return process.env.SESSION_SECRET;
  }
  const base = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VTX_SMS_SECRET || "";
  if (base) {
    return crypto.createHmac('sha256', base).update('vortex-esports-session-key-v2').digest('hex');
  }
  if (process.env.NODE_ENV === 'test' || process.env.VITEST || process.env.NODE_TEST_CONTEXT) {
    return 'vortex-test-only-ephemeral-signing-key-32bytes';
  }
  return '';
}

export function applySecurityHeaders(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
}

export function applyCors(req, res, methods = 'GET,POST,OPTIONS', allowHeaders = 'Content-Type,X-Squad-Tokens') {
  const origin = req.headers?.origin;
  const host = String(req.headers?.['x-forwarded-host'] || req.headers?.host || '').split(':')[0].toLowerCase();
  if (origin) {
    try {
      const originHost = new URL(origin).hostname.toLowerCase();
      if (!host || originHost === host) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Vary', 'Origin');
      }
    } catch (e) {}
  }
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', allowHeaders);
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function normalizePhone(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let cleaned = raw.replace(/[\s\-().]/g, '');
  if (/^[0-9]{10}$/.test(cleaned)) {
    cleaned = '+91' + cleaned;
  } else if (/^0[0-9]{10}$/.test(cleaned)) {
    cleaned = '+91' + cleaned.slice(1);
  } else if (!cleaned.startsWith('+') && /^[1-9][0-9]{7,14}$/.test(cleaned)) {
    cleaned = '+' + cleaned;
  }
  return /^\+[1-9][0-9]{6,14}$/.test(cleaned) ? cleaned : '';
}

export function maskPhone(phone) {
  if (!phone || phone.length < 6) return '••••';
  return phone.slice(0, 3) + ' ••••••' + phone.slice(-4);
}

export function hashIdentifier(value) {
  const secret = getSigningSecret() || 'vortex-anon-hash';
  return crypto.createHmac('sha256', secret).update(String(value || '')).digest('hex').slice(0, 32);
}

export function hashOtp(phone, otp) {
  const secret = getSigningSecret();
  if (!secret) throw new Error('SESSION_SECRET or server key is not configured');
  return crypto.createHmac('sha256', secret).update(`${phone}:${otp}`).digest('hex');
}

export function signToken(payload, ttlSeconds = 60 * 60 * 24 * 7) {
  const secret = getSigningSecret();
  if (!secret) throw new Error('SESSION_SECRET or server key is not configured');
  const now = Math.floor(Date.now() / 1000);
  const fullPayload = {
    ...payload,
    iat: now,
    exp: now + ttlSeconds
  };
  const data = Buffer.from(JSON.stringify(fullPayload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const secret = getSigningSecret();
  if (!secret) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  if (!safeEqual(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.exp && Math.floor(Date.now() / 1000) > parsed.exp) return null;
    return parsed;
  } catch (e) {
    return null;
  }
}

export function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      try { out[k] = decodeURIComponent(v); } catch (e) { out[k] = v; }
    }
  }
  return out;
}

export function isHttpsRequest(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '');
  if (host.includes('localhost') || host.includes('127.0.0.1')) return false;
  const proto = String(req.headers['x-forwarded-proto'] || '');
  return proto === 'https' || (!proto && Boolean(host) && !host.includes('localhost'));
}

export function buildCookie(name, value, maxAgeSeconds, isSecure, path = '/') {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${path}`,
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`
  ];
  if (isSecure) parts.push('Secure');
  return parts.join('; ');
}

export function appendCookie(res, cookieStr) {
  const existing = res.getHeader('Set-Cookie');
  if (!existing) {
    res.setHeader('Set-Cookie', [cookieStr]);
  } else if (Array.isArray(existing)) {
    res.setHeader('Set-Cookie', [...existing, cookieStr]);
  } else {
    res.setHeader('Set-Cookie', [String(existing), cookieStr]);
  }
}

export function getSessionUser(req) {
  const cookies = parseCookies(req.headers?.cookie || '');
  const token = cookies.vtx_session;
  if (!token) return null;
  const decoded = verifyToken(token);
  if (!decoded || decoded.purpose !== 'session' || !decoded.id) return null;
  return {
    id: String(decoded.id),
    phone: String(decoded.phone || ''),
    display_name: String(decoded.display_name || ''),
    role: decoded.role === 'organizer' ? 'organizer' : 'player',
    gamer_uid: String(decoded.gamer_uid || '')
  };
}

export function verifyCsrfOrigin(req) {
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(':')[0].toLowerCase();
  if (!host) return true; // Non-browser/unit-test request without Host header
  const origin = req.headers.origin;
  const referer = req.headers.referer;
  if (origin) {
    try {
      const originHost = new URL(origin).hostname.toLowerCase();
      return originHost === host;
    } catch (e) {
      return false;
    }
  }
  if (referer) {
    try {
      const refHost = new URL(referer).hostname.toLowerCase();
      return refHost === host;
    } catch (e) {
      return false;
    }
  }
  return true;
}

export function getClientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket?.remoteAddress || 'unknown';
}

export function sanitizeText(val, maxLen = 120) {
  return String(val ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}
