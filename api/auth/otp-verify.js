// Mobile OTP Verification Endpoint
// Enforces constant-time HMAC verification, single-use invalidation, brute-force lockout, and HttpOnly cookie issuance

import {
  SUPABASE_URL,
  getSupabaseServiceKey,
  getSigningSecret,
  applySecurityHeaders,
  applyCors,
  safeEqual,
  normalizePhone,
  maskPhone,
  hashOtp,
  signToken,
  isHttpsRequest,
  buildCookie,
  appendCookie,
  verifyCsrfOrigin
} from '../_lib/security.js';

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
    const otp = String(req.body?.otp || '').trim();

    if (!phone) {
      return res.status(400).json({ error: 'Invalid mobile number.' });
    }
    if (!/^[0-9]{6}$/.test(otp)) {
      return res.status(400).json({ error: 'Please enter the exact 6-digit numeric OTP code.' });
    }

    const supabaseKey = getSupabaseServiceKey();
    const challengeRes = await fetch(
      `${SUPABASE_URL}/rest/v1/otp_challenges?phone=eq.${encodeURIComponent(phone)}&select=*`,
      {
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`
        }
      }
    );

    if (!challengeRes.ok) {
      return res.status(502).json({ error: 'Authentication challenge lookup failed.' });
    }

    const rows = await challengeRes.json();
    const challenge = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    if (!challenge) {
      return res.status(400).json({ error: 'No active OTP challenge found. Please request a new code.' });
    }

    const now = Date.now();
    if (challenge.locked_until && new Date(challenge.locked_until).getTime() > now) {
      const minsLeft = Math.ceil((new Date(challenge.locked_until).getTime() - now) / 60000);
      return res.status(429).json({
        error: `Too many failed attempts. Locked for ${minsLeft} minute(s).`
      });
    }

    if (!challenge.expires_at || new Date(challenge.expires_at).getTime() < now) {
      await fetch(`${SUPABASE_URL}/rest/v1/otp_challenges?phone=eq.${encodeURIComponent(phone)}`, {
        method: 'DELETE',
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`
        }
      }).catch(() => {});
      return res.status(400).json({ error: 'OTP has expired. Please request a fresh code.' });
    }

    const expectedHash = hashOtp(phone, otp);
    if (!safeEqual(expectedHash, String(challenge.otp_hash || ''))) {
      const nextAttempts = (Number(challenge.attempts) || 0) + 1;
      const shouldLock = nextAttempts >= 5;
      const lockedUntil = shouldLock ? new Date(now + 15 * 60 * 1000).toISOString() : null;

      await fetch(`${SUPABASE_URL}/rest/v1/otp_challenges?phone=eq.${encodeURIComponent(phone)}`, {
        method: 'PATCH',
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`,
          'Content-Type': 'application/json',
          Prefer: 'return=minimal'
        },
        body: JSON.stringify({
          attempts: nextAttempts,
          locked_until: lockedUntil
        })
      }).catch(() => {});

      if (shouldLock) {
        return res.status(429).json({
          error: 'Maximum OTP attempts exceeded. Account locked for 15 minutes.'
        });
      }

      const remaining = Math.max(0, 5 - nextAttempts);
      return res.status(401).json({
        error: `Incorrect OTP code. ${remaining} attempt(s) remaining.`
      });
    }

    // Consume single-use OTP immediately
    await fetch(`${SUPABASE_URL}/rest/v1/otp_challenges?phone=eq.${encodeURIComponent(phone)}`, {
      method: 'DELETE',
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`
      }
    });

    // Check if user already has a verified profile
    const profileRes = await fetch(
      `${SUPABASE_URL}/rest/v1/user_profiles?phone=eq.${encodeURIComponent(phone)}&select=*`,
      {
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`
        }
      }
    );

    if (!profileRes.ok) {
      return res.status(502).json({ error: 'Failed to look up user profile.' });
    }

    const profiles = await profileRes.json();
    const profile = Array.isArray(profiles) && profiles.length > 0 ? profiles[0] : null;
    const isSecure = isHttpsRequest(req);

    if (profile) {
      const sessionToken = signToken(
        {
          purpose: 'session',
          id: profile.id,
          phone: profile.phone,
          display_name: profile.display_name,
          role: profile.role === 'organizer' ? 'organizer' : 'player',
          gamer_uid: profile.gamer_uid || ''
        },
        60 * 60 * 24 * 7
      );

      appendCookie(res, buildCookie('vtx_session', sessionToken, 60 * 60 * 24 * 7, isSecure, '/'));
      appendCookie(res, buildCookie('vtx_onboarding', '', 0, isSecure, '/'));

      return res.status(200).json({
        success: true,
        authenticated: true,
        needsProfile: false,
        user: {
          id: profile.id,
          phone: profile.phone,
          maskedPhone: maskPhone(profile.phone),
          display_name: profile.display_name,
          role: profile.role === 'organizer' ? 'organizer' : 'player',
          gamer_uid: profile.gamer_uid || '',
          preferred_game: profile.preferred_game || 'Free Fire MAX'
        }
      });
    }

    // New mobile number — require mandatory Organizer/Player profile creation
    const onboardingToken = signToken(
      {
        purpose: 'onboarding',
        phone
      },
      60 * 10
    );

    appendCookie(res, buildCookie('vtx_onboarding', onboardingToken, 60 * 10, isSecure, '/'));

    return res.status(200).json({
      success: true,
      authenticated: false,
      needsProfile: true,
      maskedPhone: maskPhone(phone)
    });
  } catch (error) {
    console.error('OTP verify error:', error);
    return res.status(500).json({ error: 'Failed to verify OTP: ' + error.message });
  }
}
