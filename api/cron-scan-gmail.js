// Protected Cron Endpoint for Background Multi-Organizer Gmail Payment Scanning
// Uses stored refresh tokens from private organizer_gmail_tokens table

const SUPABASE_URL = process.env.SUPABASE_URL || "https://vufeeywjdrxxxdkwwkzx.supabase.co";
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const DEFAULT_GOOGLE_CLIENT_ID = "1030679144152-9o499o7dpfoo5u7o9eir9hn4hplq6k61.apps.googleusercontent.com";

const PAYMENT_SENDERS = [
  "no-reply@famapp.in", "alerts@famapp.in", "payments@famapp.in", "support@famapp.in", "support@triotech.co.in",
  "alerts@fampay.in", "payments@fampay.in", "no-reply@fampay.in",
  "noreply@phonepe.com", "alerts@phonepe.com", "support@phonepe.com", "transactions@phonepe.com",
  "payments-noreply@google.com", "googlepay-noreply@google.com",
  "alerts@paytm.com", "no-reply@paytm.com", "care@paytm.com", "payment-alerts@paytm.com",
  "alerts@sbi.co.in", "donotreply@sbi.co.in", "onlinesbi@sbi.co.in",
  "alerts@hdfcbank.net", "instamail@hdfcbank.net", "alerts@hdfcbank.com", "alerts@hdfcbank.bank.in",
  "alerts@icicibank.com", "transactionalerts@icicibank.com",
  "alerts@axisbank.com", "alerts@kotak.com", "alerts@pnb.co.in", "alerts@bankofbaroda.com",
  "alerts@cred.club", "alerts@jupiter.money", "alerts@fi.money"
];

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function extractMessageText(msgData) {
  const parts = [];
  if (msgData.snippet) parts.push(msgData.snippet);
  function walk(payload) {
    if (!payload) return;
    if (payload.body && payload.body.data && (!payload.mimeType || payload.mimeType.startsWith('text/'))) {
      try {
        const b64 = payload.body.data.replace(/-/g, '+').replace(/_/g, '/');
        parts.push(Buffer.from(b64, 'base64').toString('utf8'));
      } catch (e) {}
    }
    if (Array.isArray(payload.parts)) payload.parts.forEach(walk);
  }
  walk(msgData.payload);
  return parts.join('\n');
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const expectedSecret = process.env.CRON_SECRET || process.env.VTX_SMS_SECRET;
  if (!expectedSecret) {
    return res.status(503).json({ error: 'CRON_SECRET or VTX_SMS_SECRET is not configured' });
  }

  const authHeader = req.headers.authorization || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const provided = String(req.headers['x-secret-key'] || bearer || '').trim();
  if (!provided || !safeEqual(provided, expectedSecret)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const clientId = process.env.GOOGLE_CLIENT_ID || DEFAULT_GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET || "";
  if (!SUPABASE_SERVICE_ROLE_KEY || !clientSecret) {
    return res.status(503).json({ error: 'SUPABASE_SERVICE_ROLE_KEY and GOOGLE_CLIENT_SECRET are required for cron scanning' });
  }

  try {
    const tokensRes = await fetch(`${SUPABASE_URL}/rest/v1/organizer_gmail_tokens?select=*`, {
      headers: {
        "apikey": SUPABASE_SERVICE_ROLE_KEY,
        "Authorization": `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
      }
    });
    if (!tokensRes.ok) {
      return res.status(502).json({ error: 'Failed to read organizer_gmail_tokens' });
    }
    const tokenRows = await tokensRes.json();
    if (!Array.isArray(tokenRows) || tokenRows.length === 0) {
      return res.status(200).json({ success: true, organizersScanned: 0, approvedCount: 0 });
    }

    const tRes = await fetch(`${SUPABASE_URL}/rest/v1/tournaments?select=*`, {
      headers: {
        "apikey": SUPABASE_SERVICE_ROLE_KEY,
        "Authorization": `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
      }
    });
    const tournaments = tRes.ok ? await tRes.json() : [];

    let approvedCount = 0;
    const fromClause = `from:(${PAYMENT_SENDERS.join(" OR ")})`;
    const query = encodeURIComponent(
      `(${fromClause} OR (credited OR received OR payment OR "Money Received" OR FamApp OR FamPay OR PhonePe OR Paytm OR UPI))`
    );

    for (const row of tokenRows) {
      if (!row.refresh_token) continue;
      const oauthRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          refresh_token: row.refresh_token,
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: 'refresh_token'
        })
      });
      if (!oauthRes.ok) continue;
      const oauthData = await oauthRes.json();
      const accessToken = oauthData.access_token;
      if (!accessToken) continue;

      const listRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${query}&maxResults=15`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      if (!listRes.ok) continue;
      const listData = await listRes.json();
      const scannedTexts = [];
      for (const item of (listData.messages || []).slice(0, 10)) {
        const msgRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(item.id)}?format=full`, {
          headers: { Authorization: `Bearer ${accessToken}` }
        });
        if (!msgRes.ok) continue;
        const msgData = await msgRes.json();
        const txt = extractMessageText(msgData);
        if (txt) scannedTexts.push(txt);
      }

      if (scannedTexts.length === 0) continue;

      for (const t of (Array.isArray(tournaments) ? tournaments : [])) {
        if (row.organizer_id && row.organizer_id !== 'vortex_org' && t.user_id && String(t.user_id) !== String(row.organizer_id)) {
          continue;
        }
        if (!Array.isArray(t.teams)) continue;
        let modified = false;

        for (const tm of t.teams) {
          if (tm.paymentStatus === 'PENDING' && tm.utr) {
            const cleanUtr = String(tm.utr).trim();
            if (scannedTexts.some(txt => txt.includes(cleanUtr))) {
              tm.paymentStatus = 'APPROVED';
              tm.autoVerified = true;
              tm.verifiedAt = new Date().toISOString();
              tm.verifiedSource = 'Gmail_24x7_Cron_Verify';
              approvedCount++;
              modified = true;
            }
          }
        }

        const pts = Object.assign({}, t.placement_points || {});
        const meta = Object.assign({}, pts._meta || {});
        const alerts = Array.isArray(meta.verifiedAlerts) ? [...meta.verifiedAlerts] : [];
        for (const txt of scannedTexts) {
          for (const utr of (txt.match(/\b([0-9]{12})\b/g) || [])) {
            if (!alerts.some(a => a.utr === utr)) {
              alerts.push({ utr, source: 'Gmail_24x7_Cron', timestamp: new Date().toISOString() });
              modified = true;
            }
          }
        }

        if (modified) {
          meta.verifiedAlerts = alerts.slice(-200);
          pts._meta = meta;
          await fetch(`${SUPABASE_URL}/rest/v1/tournaments?id=eq.${encodeURIComponent(String(t.id))}`, {
            method: 'PATCH',
            headers: {
              "apikey": SUPABASE_SERVICE_ROLE_KEY,
              "Authorization": `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
              "Content-Type": "application/json",
              "Prefer": "return=minimal"
            },
            body: JSON.stringify({ teams: t.teams, placement_points: pts })
          });
        }
      }
    }

    return res.status(200).json({
      success: true,
      organizersScanned: tokenRows.length,
      approvedCount,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Cron Gmail scan error:', error);
    return res.status(500).json({ error: error.message });
  }
}
