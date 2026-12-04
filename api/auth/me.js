// Authenticated User Session Inspection Endpoint
// Returns verified user profile & role strictly from signed HttpOnly vtx_session cookie + DB lookup

import {
  SUPABASE_URL,
  getSupabaseServiceKey,
  applySecurityHeaders,
  applyCors,
  maskPhone,
  parseCookies,
  verifyToken,
  getSessionUser
} from '../_lib/security.js';

export default async function handler(req, res) {
  applySecurityHeaders(res);
  applyCors(req, res, 'GET,OPTIONS', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed. Use GET.' });
  }

  try {
    const sessionUser = getSessionUser(req);
    if (!sessionUser) {
      const cookies = parseCookies(req.headers?.cookie || '');
      const onboarding = cookies.vtx_onboarding ? verifyToken(cookies.vtx_onboarding) : null;
      if (onboarding && onboarding.purpose === 'onboarding' && onboarding.phone) {
        return res.status(200).json({
          authenticated: false,
          needsProfile: true,
          maskedPhone: maskPhone(onboarding.phone),
          user: null
        });
      }
      return res.status(200).json({ authenticated: false, needsProfile: false, user: null });
    }

    const supabaseKey = getSupabaseServiceKey();
    const dbRes = await fetch(
      `${SUPABASE_URL}/rest/v1/user_profiles?id=eq.${encodeURIComponent(sessionUser.id)}&select=*`,
      {
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`
        }
      }
    );

    if (dbRes.ok) {
      const rows = await dbRes.json();
      if (Array.isArray(rows) && rows.length > 0) {
        const p = rows[0];
        return res.status(200).json({
          authenticated: true,
          user: {
            id: p.id,
            phone: p.phone,
            maskedPhone: maskPhone(p.phone),
            display_name: p.display_name,
            role: p.role === 'organizer' ? 'organizer' : 'player',
            gamer_uid: p.gamer_uid || '',
            preferred_game: p.preferred_game || 'Free Fire MAX'
          }
        });
      }
    }

    // Fallback to verified cookie claims if DB temporarily unreachable
    return res.status(200).json({
      authenticated: true,
      user: {
        id: sessionUser.id,
        phone: sessionUser.phone,
        maskedPhone: maskPhone(sessionUser.phone),
        display_name: sessionUser.display_name,
        role: sessionUser.role,
        gamer_uid: sessionUser.gamer_uid || '',
        preferred_game: 'Free Fire MAX'
      }
    });
  } catch (error) {
    console.error('Auth me error:', error);
    return res.status(500).json({ error: 'Failed to read session: ' + error.message });
  }
}
