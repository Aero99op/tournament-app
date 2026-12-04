// Mobile OTP Dispatch Endpoint — Supports Unlimited SMS Gateways & Strict Rate-Limiting
// Zero external dependencies; HMAC-hashed challenges stored in Supabase otp_challenges

import crypto from 'crypto';
import {
  SUPABASE_URL,
  getSupabaseServiceKey,
  getSigningSecret,
  applySecurityHeaders,
  applyCors,
  normalizePhone,
  maskPhone,
  hashIdentifier,
  hashOtp,
  verifyCsrfOrigin,
  getClientIp
} from '../_lib/security.js';

const ipWindowMap = new Map();

function checkIpRateLimit(ipHash) {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const maxPerWindow = 15;
  const rec = ipWindowMap.get(ipHash);
  if (!rec || now - rec.start > windowMs) {
    ipWindowMap.set(ipHash, { start: now, count: 1 });
    return true;
  }
  if (rec.count >= maxPerWindow) return false;
  rec.count += 1;
  return true;
}

async function deliverOtpViaGateway(phone, otp) {
  const message = `Your Vortex Esports verification code is ${otp}. Valid for 5 minutes. Do not share this OTP with anyone.`;

  // 1. Custom Unlimited SMS Webhook (e.g. Android MacroDroid / Automate SIM SMS Forwarder)
  if (process.env.OTP_WEBHOOK_URL) {
    const headers = { 'Content-Type': 'application/json' };
    if (process.env.OTP_WEBHOOK_SECRET) {
      headers['X-Secret-Key'] = process.env.OTP_WEBHOOK_SECRET;
    }
    const hookRes = await fetch(process.env.OTP_WEBHOOK_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({ phone, otp, message, app: 'Vortex Esports' })
    });
    if (!hookRes.ok) {
      const txt = await hookRes.text().catch(() => '');
      throw new Error(`SMS webhook delivery failed (${hookRes.status}): ${txt.slice(0, 120)}`);
    }
    return { delivered: true, mode: 'sms-webhook' };
  }

  // 2. Twilio Programmable SMS (Global Numbers)
  if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER) {
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const auth = Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
    const twRes = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({
        To: phone,
        From: process.env.TWILIO_FROM_NUMBER,
        Body: message
      })
    });
    if (!twRes.ok) {
      const errTxt = await twRes.text().catch(() => '');
      throw new Error(`Twilio SMS delivery failed (${twRes.status}): ${errTxt.slice(0, 120)}`);
    }
    return { delivered: true, mode: 'twilio' };
  }

  // 3. Fast2SMS (Indian +91 Numbers)
  if (process.env.FAST2SMS_API_KEY) {
    const localNum = phone.startsWith('+91') ? phone.slice(3) : phone.replace(/^\+/, '');
    const f2sRes = await fetch('https://www.fast2sms.com/dev/bulkV2', {
      method: 'POST',
      headers: {
        authorization: process.env.FAST2SMS_API_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        route: 'otp',
        variables_values: otp,
        numbers: localNum
      })
    });
    if (!f2sRes.ok) {
      const errTxt = await f2sRes.text().catch(() => '');
      throw new Error(`Fast2SMS delivery failed (${f2sRes.status}): ${errTxt.slice(0, 120)}`);
    }
    return { delivered: true, mode: 'fast2sms' };
  }

  // 4. MSG91 OTP API
  if (process.env.MSG91_AUTH_KEY && process.env.MSG91_TEMPLATE_ID) {
    const cleanNum = phone.replace(/^\+/, '');
    const msgRes = await fetch(
      `https://control.msg91.com/api/v5/otp?template_id=${encodeURIComponent(process.env.MSG91_TEMPLATE_ID)}&mobile=${encodeURIComponent(cleanNum)}&otp=${encodeURIComponent(otp)}`,
      {
        method: 'POST',
        headers: {
          authkey: process.env.MSG91_AUTH_KEY,
          'Content-Type': 'application/json'
        }
      }
    );
    if (!msgRes.ok) {
      const errTxt = await msgRes.text().catch(() => '');
      throw new Error(`MSG91 delivery failed (${msgRes.status}): ${errTxt.slice(0, 120)}`);
    }
    return { delivered: true, mode: 'msg91' };
  }

  // 5. Explicit Non-Production Staging / Test Echo
  if (process.env.OTP_DEV_ECHO === 'true') {
    return { delivered: true, mode: 'dev-echo', devOtp: otp };
  }

  return { delivered: false, mode: 'unconfigured' };
}

export default async function handler(req, res) {
  applySecurityHeaders(res);
  applyCors(req, res, 'POST,OPTIONS', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Use POST.' });
  }

  if (!verifyCsrfOrigin(req)) {
    return res.status(403).json({ error: 'Cross-site request blocked.' });
  }

  if (!getSigningSecret()) {
    return res.status(503).json({ error: 'Server cryptographic signing key is not configured.' });
  }

  try {
    const phone = normalizePhone(req.body?.phone);
    if (!phone) {
      return res.status(400).json({ error: 'Please enter a valid mobile number (e.g. 9876543210 or +14155550100).' });
    }

    const ipHash = hashIdentifier(getClientIp(req));
    if (!checkIpRateLimit(ipHash)) {
      return res.status(429).json({ error: 'Too many OTP requests from this network. Please wait 15 minutes.' });
    }

    const supabaseKey = getSupabaseServiceKey();
    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    // Check existing OTP challenge for cooldown, lockout & 15-min sliding send quota
    const existingRes = await fetch(
      `${SUPABASE_URL}/rest/v1/otp_challenges?phone=eq.${encodeURIComponent(phone)}&select=*`,
      {
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`
        }
      }
    );

    if (!existingRes.ok) {
      return res.status(502).json({ error: 'Authentication store unavailable. Ensure otp_challenges schema is applied.' });
    }

    const existingRows = await existingRes.json();
    const existing = Array.isArray(existingRows) && existingRows.length > 0 ? existingRows[0] : null;

    let sendCount = 1;
    let windowStart = nowIso;

    if (existing) {
      if (existing.locked_until && new Date(existing.locked_until).getTime() > now) {
        const minsLeft = Math.ceil((new Date(existing.locked_until).getTime() - now) / 60000);
        return res.status(429).json({
          error: `Account temporarily locked due to failed OTP attempts. Try again in ${minsLeft} minute(s).`
        });
      }

      if (existing.last_sent_at) {
        const elapsedMs = now - new Date(existing.last_sent_at).getTime();
        if (elapsedMs < 30 * 1000) {
          const waitSec = Math.ceil((30 * 1000 - elapsedMs) / 1000);
          return res.status(429).json({
            error: `Please wait ${waitSec}s before requesting a new OTP.`,
            retryAfterSeconds: waitSec
          });
        }
      }

      const winMs = existing.window_start ? now - new Date(existing.window_start).getTime() : Infinity;
      if (winMs < 15 * 60 * 1000) {
        sendCount = (Number(existing.send_count) || 1) + 1;
        windowStart = existing.window_start;
        if (sendCount > 5) {
          return res.status(429).json({
            error: 'OTP send limit reached (5 codes per 15 minutes). Please wait before retrying.'
          });
        }
      }
    }

    const otp = String(crypto.randomInt(100000, 1000000));
    const otpHash = hashOtp(phone, otp);
    const expiresAt = new Date(now + 5 * 60 * 1000).toISOString();

    const delivery = await deliverOtpViaGateway(phone, otp);
    if (!delivery.delivered) {
      return res.status(503).json({
        error:
          'No SMS OTP gateway is configured on the server. Configure OTP_WEBHOOK_URL (unlimited SIM SMS forwarder), TWILIO_*, FAST2SMS_API_KEY, or MSG91_AUTH_KEY.'
      });
    }

    const upsertRes = await fetch(`${SUPABASE_URL}/rest/v1/otp_challenges?on_conflict=phone`, {
      method: 'POST',
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify({
        phone,
        otp_hash: otpHash,
        expires_at: expiresAt,
        attempts: 0,
        send_count: sendCount,
        window_start: windowStart,
        last_sent_at: nowIso,
        locked_until: null,
        ip_hash: ipHash
      })
    });

    if (!upsertRes.ok) {
      return res.status(502).json({ error: 'Failed to store OTP challenge.' });
    }

    const responsePayload = {
      success: true,
      maskedPhone: maskPhone(phone),
      expiresInSeconds: 300,
      cooldownSeconds: 30,
      deliveryMode: delivery.mode
    };

    if (delivery.devOtp) {
      responsePayload.devOtp = delivery.devOtp;
    }

    return res.status(200).json(responsePayload);
  } catch (error) {
    console.error('OTP send error:', error);
    return res.status(500).json({ error: 'Failed to dispatch OTP: ' + error.message });
  }
}
