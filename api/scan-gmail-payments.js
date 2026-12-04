// Serverless API to Scan Gmail Payment Alerts & Auto-Approve Squads in Supabase
// Works on Vercel & Cloudflare Edge (Zero dependencies)

const SUPABASE_URL = process.env.SUPABASE_URL || "https://vufeeywjdrxxxdkwwkzx.supabase.co";
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InZ1ZmVleXdqZHJ4eHhka3d3a3p4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODY5NjI1ODQsImV4cCI6MjEwMjUzODU4NH0.kKTxCwYDaDuVEcanoEn33F_et3RCfHTyIlZyBqq_XNs";

const DEFAULT_GOOGLE_CLIENT_ID = "1030679144152-9o499o7dpfoo5u7o9eir9hn4hplq6k61.apps.googleusercontent.com";

const PAYMENT_SENDERS = [
  // FamApp & FamPay (Official & TrioTech Parent Domain)
  "no-reply@famapp.in", "alerts@famapp.in", "payments@famapp.in", "support@famapp.in", "support@triotech.co.in",
  "alerts@fampay.in", "payments@fampay.in", "no-reply@fampay.in",
  // PhonePe
  "noreply@phonepe.com", "alerts@phonepe.com", "support@phonepe.com", "transactions@phonepe.com",
  // Google Pay / Google Payments
  "payments-noreply@google.com", "googlepay-noreply@google.com",
  // Paytm
  "alerts@paytm.com", "no-reply@paytm.com", "care@paytm.com", "payment-alerts@paytm.com",
  // Major Indian Banks
  "alerts@sbi.co.in", "donotreply@sbi.co.in", "onlinesbi@sbi.co.in",
  "alerts@hdfcbank.net", "instamail@hdfcbank.net", "alerts@hdfcbank.com", "alerts@hdfcbank.bank.in",
  "alerts@icicibank.com", "transactionalerts@icicibank.com",
  "alerts@axisbank.com", "alerts@kotak.com", "alerts@pnb.co.in", "alerts@bankofbaroda.com",
  // Neo-Banks
  "alerts@cred.club", "alerts@jupiter.money", "alerts@fi.money"
];

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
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

async function refreshGoogleToken(refreshToken) {
  const clientId = process.env.GOOGLE_CLIENT_ID || DEFAULT_GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET || "";
  if (!refreshToken || !clientSecret) return "";
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'refresh_token'
    })
  });
  if (!res.ok) return "";
  const data = await res.json();
  return data.access_token || "";
}

function extractMessageText(msgData) {
  const parts = [];
  if (msgData.snippet) parts.push(msgData.snippet);
  function walk(payload) {
    if (!payload) return;
    if (payload.body && payload.body.data && (!payload.mimeType || payload.mimeType.startsWith('text/'))) {
      try {
        const b64 = payload.body.data.replace(/-/g, '+').replace(/_/g, '/');
        const decoded = Buffer.from(b64, 'base64').toString('utf8');
        parts.push(decoded);
      } catch (e) {}
    }
    if (Array.isArray(payload.parts)) {
      payload.parts.forEach(walk);
    }
  }
  walk(msgData.payload);
  return parts.join('\n');
}

function getTourneyEntryFee(t) {
  if (t.entry_fee !== undefined && t.entry_fee !== null) return Number(t.entry_fee) || 0;
  return Number(t.placement_points?._meta?.entryFee || 0);
}

function getVerifiedAlerts(t) {
  if (Array.isArray(t.placement_points?._meta?.verifiedAlerts)) {
    return t.placement_points._meta.verifiedAlerts;
  }
  if (Array.isArray(t.verifiedAlerts)) {
    return t.verifiedAlerts;
  }
  return [];
}

function attachVerifiedAlerts(t, alerts) {
  const pts = Object.assign({}, t.placement_points || {});
  pts._meta = Object.assign({}, pts._meta || {}, { verifiedAlerts: alerts.slice(-200) });
  return pts;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Use POST.' });
  }

  try {
    const cookies = parseCookies(req.headers.cookie || '');
    const authHeader = req.headers.authorization || '';
    let accessToken = (authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '') || cookies.vtx_gmail_token || '';
    const refreshToken = cookies.vtx_gmail_refresh || '';

    if (!accessToken && refreshToken) {
      accessToken = await refreshGoogleToken(refreshToken);
    }

    if (!accessToken) {
      return res.status(401).json({
        success: false,
        needsAuth: true,
        error: 'Gmail account not connected or session expired. Please click CONNECT GMAIL first.'
      });
    }

    const organizerId = req.body?.organizer_id ? String(req.body.organizer_id) : '';
    const scannedAlerts = [];

    const fromClause = `from:(${PAYMENT_SENDERS.join(" OR ")})`;
    const query = encodeURIComponent(
      `(${fromClause} OR (credited OR received OR payment OR "Money Received" OR FamApp OR FamPay OR PhonePe OR Paytm OR UPI))`
    );

    let listRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${query}&maxResults=15`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });

    // Retry once with refresh token if access token expired
    if (listRes.status === 401 && refreshToken) {
      const refreshed = await refreshGoogleToken(refreshToken);
      if (refreshed) {
        accessToken = refreshed;
        listRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${query}&maxResults=15`, {
          headers: { Authorization: `Bearer ${accessToken}` }
        });
      }
    }

    if (listRes.status === 401) {
      return res.status(401).json({
        success: false,
        needsAuth: true,
        error: 'Google session expired. Please reconnect Gmail.'
      });
    }

    if (!listRes.ok) {
      return res.status(502).json({
        success: false,
        error: `Gmail API request failed (${listRes.status})`
      });
    }

    const listData = await listRes.json();
    if (Array.isArray(listData.messages)) {
      for (const msgItem of listData.messages.slice(0, 10)) {
        const msgRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msgItem.id)}?format=full`, {
          headers: { Authorization: `Bearer ${accessToken}` }
        });
        if (!msgRes.ok) continue;
        const msgData = await msgRes.json();
        const fullText = extractMessageText(msgData);
        if (fullText) {
          scannedAlerts.push(fullText);
        }
      }
    }

    // Fetch tournaments from Supabase
    const getRes = await fetch(`${SUPABASE_URL}/rest/v1/tournaments?select=*`, {
      headers: {
        "apikey": SUPABASE_KEY,
        "Authorization": `Bearer ${SUPABASE_KEY}`
      }
    });

    if (!getRes.ok) {
      return res.status(502).json({ error: 'Failed to query Supabase tournaments' });
    }

    const tournaments = await getRes.json();
    const approvedSquads = [];

    if (Array.isArray(tournaments)) {
      for (const t of tournaments) {
        // Scope to organizer's tournaments when organizer_id is provided
        if (organizerId && t.user_id && String(t.user_id) !== organizerId) continue;
        if (!Array.isArray(t.teams)) continue;

        let modified = false;
        const tourneyFee = getTourneyEntryFee(t);

        for (const tm of t.teams) {
          if (tm.paymentStatus === "PENDING" && tm.utr) {
            const cleanUtr = String(tm.utr).trim();
            for (const alertText of scannedAlerts) {
              if (alertText.includes(cleanUtr)) {
                tm.paymentStatus = "APPROVED";
                tm.autoVerified = true;
                tm.verifiedAt = new Date().toISOString();
                tm.verifiedSource = "Gmail_Cloud_Auto_Verify";
                approvedSquads.push({
                  squadName: tm.name,
                  tourneyTitle: t.title,
                  utr: cleanUtr,
                  amount: tm.paymentAmount || tourneyFee
                });
                modified = true;
                break;
              }
            }
          }
        }

        const alerts = getVerifiedAlerts(t);
        const isPaid = (t.entry_type || t.placement_points?._meta?.entryType) === "PAID";
        if (isPaid || modified) {
          for (const alertText of scannedAlerts) {
            const utrMatches = alertText.match(/\b([0-9]{12})\b/g) || [];
            for (const utr of utrMatches) {
              if (!alerts.some(a => a.utr === utr)) {
                alerts.push({
                  utr,
                  source: "Gmail_Cloud_Scan",
                  timestamp: new Date().toISOString()
                });
                modified = true;
              }
            }
          }
        }

        if (modified) {
          const updatedPts = attachVerifiedAlerts(t, alerts);
          const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/tournaments?id=eq.${encodeURIComponent(String(t.id))}`, {
            method: "PATCH",
            headers: {
              "apikey": SUPABASE_KEY,
              "Authorization": `Bearer ${SUPABASE_KEY}`,
              "Content-Type": "application/json",
              "Prefer": "return=minimal"
            },
            body: JSON.stringify({ teams: t.teams, placement_points: updatedPts })
          });
          if (!patchRes.ok) {
            console.error("Supabase PATCH failed in scan-gmail-payments:", patchRes.status);
          }
        }
      }
    }

    return res.status(200).json({
      success: true,
      scannedAlertsCount: scannedAlerts.length,
      approvedSquadsCount: approvedSquads.length,
      approvedSquads,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error("Scan Gmail error:", error);
    return res.status(500).json({ error: "Failed to scan Gmail payments: " + error.message });
  }
}
