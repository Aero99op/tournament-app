// Google OAuth Callback Handler for Gmail Auto-Verification
// Exchanges authorization code for tokens, stores them in HttpOnly cookies (+ optional server token table), and redirects back to the app

const DEFAULT_GOOGLE_CLIENT_ID = "1030679144152-9o499o7dpfoo5u7o9eir9hn4hplq6k61.apps.googleusercontent.com";
const SUPABASE_URL = process.env.SUPABASE_URL || "https://vufeeywjdrxxxdkwwkzx.supabase.co";
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";

function buildCookie(name, value, maxAgeSeconds, isSecure) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/api',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`
  ];
  if (isSecure) parts.push('Secure');
  return parts.join('; ');
}

export default async function handler(req, res) {
  const code = req.query.code;
  const organizerId = String(req.query.state || 'vortex_org').slice(0, 128);
  const error = req.query.error;

  const host = req.headers['x-forwarded-host'] || req.headers.host || "tournament-app-bay-seven.vercel.app";
  const isLocal = host.includes('localhost') || host.includes('127.0.0.1');
  const proto = req.headers['x-forwarded-proto'] || (isLocal ? 'http' : 'https');
  const isSecure = proto === 'https';

  if (error) {
    return res.redirect(302, `${proto}://${host}/?action=gmail_error&error=${encodeURIComponent(String(error))}`);
  }

  if (!code) {
    return res.redirect(302, `${proto}://${host}/?action=gmail_error&error=missing_code`);
  }

  try {
    const CLIENT_ID = process.env.GOOGLE_CLIENT_ID || DEFAULT_GOOGLE_CLIENT_ID;
    const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
    const REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || `${proto}://${host}/api/auth/callback`;

    if (!CLIENT_SECRET) {
      return res.redirect(
        302,
        `${proto}://${host}/?action=gmail_error&error=${encodeURIComponent("GOOGLE_CLIENT_SECRET is not configured on the server")}`
      );
    }

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(code),
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uri: REDIRECT_URI,
        grant_type: 'authorization_code'
      })
    });
    const tokenData = await tokenRes.json();

    if (!tokenRes.ok || !tokenData.access_token) {
      const errMsg = tokenData.error_description || tokenData.error || "token_exchange_failed";
      return res.redirect(302, `${proto}://${host}/?action=gmail_error&error=${encodeURIComponent(errMsg)}`);
    }

    // Fetch authenticated user's email
    let userEmail = "";
    const userRes = await fetch('https://oauth2.googleapis.com/v2/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` }
    });
    if (userRes.ok) {
      const userData = await userRes.json();
      if (userData.email) userEmail = userData.email;
    }

    // Best-effort: persist refresh_token for 24/7 background cloud worker polling if service role key & table are configured
    if (SUPABASE_SERVICE_ROLE_KEY && tokenData.refresh_token) {
      try {
        await fetch(`${SUPABASE_URL}/rest/v1/organizer_gmail_tokens?on_conflict=organizer_id`, {
          method: 'POST',
          headers: {
            "apikey": SUPABASE_SERVICE_ROLE_KEY,
            "Authorization": `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
            "Content-Type": "application/json",
            "Prefer": "resolution=merge-duplicates,return=minimal"
          },
          body: JSON.stringify({
            organizer_id: organizerId,
            email: userEmail || "organizer@gmail.com",
            refresh_token: tokenData.refresh_token,
            updated_at: new Date().toISOString()
          })
        });
      } catch (persistErr) {
        console.warn("Optional organizer token persistence skipped:", persistErr.message);
      }
    }

    // Store OAuth tokens securely in HttpOnly cookies scoped to /api
    const cookies = [
      buildCookie('vtx_gmail_token', tokenData.access_token, Number(tokenData.expires_in) || 3500, isSecure)
    ];
    if (tokenData.refresh_token) {
      cookies.push(buildCookie('vtx_gmail_refresh', tokenData.refresh_token, 60 * 60 * 24 * 30, isSecure));
    }
    res.setHeader('Set-Cookie', cookies);

    return res.redirect(
      302,
      `${proto}://${host}/?action=gmail_connected&email=${encodeURIComponent(userEmail || "organizer@gmail.com")}&organizer=${encodeURIComponent(organizerId)}`
    );
  } catch (err) {
    console.error("OAuth callback error:", err);
    return res.redirect(
      302,
      `${proto}://${host}/?action=gmail_error&error=${encodeURIComponent(err.message || "oauth_callback_failed")}`
    );
  }
}
