// Profile Creation & Update Endpoint
// Creates new Organizer/Player profiles only with valid OTP-verified onboarding token
// Allows existing authenticated users to update profile details WITHOUT ever altering their role

import crypto from 'crypto';
import {
  SUPABASE_URL,
  getSupabaseServiceKey,
  getSigningSecret,
  applySecurityHeaders,
  applyCors,
  maskPhone,
  signToken,
  verifyToken,
  parseCookies,
  isHttpsRequest,
  buildCookie,
  appendCookie,
  getSessionUser,
  verifyCsrfOrigin,
  sanitizeText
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
    const cookies = parseCookies(req.headers?.cookie || '');
    const onboarding = cookies.vtx_onboarding ? verifyToken(cookies.vtx_onboarding) : null;
    const existingSession = getSessionUser(req);

    const displayName = sanitizeText(req.body?.display_name ?? req.body?.displayName ?? req.body?.name, 40);
    const gamerUid = sanitizeText(req.body?.gamer_uid ?? req.body?.gamerUid ?? '', 32);
    const preferredGame = sanitizeText(req.body?.preferred_game ?? req.body?.preferredGame ?? 'Free Fire MAX', 40) || 'Free Fire MAX';
    const requestedRole = String(req.body?.role || '').trim().toLowerCase();

    if (!displayName || displayName.length < 2) {
      return res.status(400).json({ error: 'Display name must be at least 2 characters.' });
    }

    const supabaseKey = getSupabaseServiceKey();
    const isSecure = isHttpsRequest(req);

    // Flow A: New user completing OTP onboarding
    if (onboarding && onboarding.purpose === 'onboarding' && onboarding.phone) {
      if (requestedRole !== 'organizer' && requestedRole !== 'player') {
        return res.status(400).json({ error: 'Please select a valid account role: Organizer or Player.' });
      }

      // Check if profile already exists (prevent duplicate creation / role overwrite via replay)
      const checkRes = await fetch(
        `${SUPABASE_URL}/rest/v1/user_profiles?phone=eq.${encodeURIComponent(onboarding.phone)}&select=*`,
        {
          headers: {
            apikey: supabaseKey,
            Authorization: `Bearer ${supabaseKey}`
          }
        }
      );

      if (!checkRes.ok) {
        return res.status(502).json({ error: 'Failed to verify existing profile state.' });
      }

      const existingRows = await checkRes.json();
      let profile = Array.isArray(existingRows) && existingRows.length > 0 ? existingRows[0] : null;

      if (!profile) {
        const newId = crypto.randomUUID();
        const insertPayload = {
          id: newId,
          phone: onboarding.phone,
          display_name: displayName,
          role: requestedRole,
          gamer_uid: gamerUid,
          preferred_game: preferredGame
        };

        const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/user_profiles`, {
          method: 'POST',
          headers: {
            apikey: supabaseKey,
            Authorization: `Bearer ${supabaseKey}`,
            'Content-Type': 'application/json',
            Prefer: 'return=representation'
          },
          body: JSON.stringify(insertPayload)
        });

        if (!insertRes.ok) {
          return res.status(502).json({ error: 'Failed to create user profile.' });
        }

        const inserted = await insertRes.json();
        profile = Array.isArray(inserted) && inserted.length > 0 ? inserted[0] : insertPayload;
      }

      const finalRole = profile.role === 'organizer' ? 'organizer' : 'player';
      const sessionToken = signToken(
        {
          purpose: 'session',
          id: profile.id,
          phone: profile.phone,
          display_name: profile.display_name,
          role: finalRole,
          gamer_uid: profile.gamer_uid || ''
        },
        60 * 60 * 24 * 7
      );

      appendCookie(res, buildCookie('vtx_session', sessionToken, 60 * 60 * 24 * 7, isSecure, '/'));
      appendCookie(res, buildCookie('vtx_onboarding', '', 0, isSecure, '/'));

      return res.status(200).json({
        success: true,
        authenticated: true,
        user: {
          id: profile.id,
          phone: profile.phone,
          maskedPhone: maskPhone(profile.phone),
          display_name: profile.display_name,
          role: finalRole,
          gamer_uid: profile.gamer_uid || '',
          preferred_game: profile.preferred_game || 'Free Fire MAX'
        }
      });
    }

    // Flow B: Authenticated user updating display_name / gamer_uid / preferred_game ONLY (Role is immutable)
    if (existingSession) {
      const patchRes = await fetch(
        `${SUPABASE_URL}/rest/v1/user_profiles?id=eq.${encodeURIComponent(existingSession.id)}`,
        {
          method: 'PATCH',
          headers: {
            apikey: supabaseKey,
            Authorization: `Bearer ${supabaseKey}`,
            'Content-Type': 'application/json',
            Prefer: 'return=representation'
          },
          body: JSON.stringify({
            display_name: displayName,
            gamer_uid: gamerUid,
            preferred_game: preferredGame,
            updated_at: new Date().toISOString()
          })
        }
      );

      if (!patchRes.ok) {
        return res.status(502).json({ error: 'Failed to update profile.' });
      }

      const rows = await patchRes.json().catch(() => []);
      const dbProfile = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
      const immutableRole = dbProfile
        ? dbProfile.role === 'organizer'
          ? 'organizer'
          : 'player'
        : existingSession.role;

      const updatedToken = signToken(
        {
          purpose: 'session',
          id: existingSession.id,
          phone: dbProfile?.phone || existingSession.phone,
          display_name: displayName,
          role: immutableRole,
          gamer_uid: gamerUid
        },
        60 * 60 * 24 * 7
      );

      appendCookie(res, buildCookie('vtx_session', updatedToken, 60 * 60 * 24 * 7, isSecure, '/'));

      return res.status(200).json({
        success: true,
        authenticated: true,
        user: {
          id: existingSession.id,
          phone: dbProfile?.phone || existingSession.phone,
          maskedPhone: maskPhone(dbProfile?.phone || existingSession.phone),
          display_name: displayName,
          role: immutableRole,
          gamer_uid: gamerUid,
          preferred_game: preferredGame
        }
      });
    }

    return res.status(401).json({ error: 'Mobile OTP verification required before creating a profile.' });
  } catch (error) {
    console.error('Complete profile error:', error);
    return res.status(500).json({ error: 'Profile setup failed: ' + error.message });
  }
}
