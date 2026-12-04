// 24/7 Multi-Organizer Cloud Payment Auto-Verification Worker
// Can be deployed on Render.com (Background Worker / Web Service)
// Zero External Dependencies (Uses native fetch and Node http)

import http from 'http';
import { fileURLToPath } from 'url';

const SUPABASE_URL = process.env.SUPABASE_URL || "https://vufeeywjdrxxxdkwwkzx.supabase.co";
function getSupabaseKey() {
  return process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || "";
}
const DEFAULT_GOOGLE_CLIENT_ID = "1030679144152-9o499o7dpfoo5u7o9eir9hn4hplq6k61.apps.googleusercontent.com";
const PORT = process.env.PORT || 3000;
const MAX_BODY_BYTES = 64 * 1024; // 64 KB cap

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
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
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

export async function processPaymentText(rawText, source = "Cloud_Worker") {
  const supabaseKey = getSupabaseKey();
  if (!rawText || typeof rawText !== 'string') {
    return { success: false, error: "Empty payment payload" };
  }
  if (!supabaseKey) {
    return { success: false, error: "SUPABASE_SERVICE_ROLE_KEY or SUPABASE_ANON_KEY is not configured" };
  }

  // 1. Extract 12-Digit UTR
  const utrRegex = /(?:UPI(?:\s*Ref(?:\s*No|\s*ID)?|\/)|UTR(?:\s*No|\s*ID)?|Ref(?:\s*No|\s*ID)?|Txn(?:\s*ID|\s*No)?|Reference(?:\s*No)?)[ :\/#-]*([0-9]{12})/i;
  const generic12Digits = /\b([0-9]{12})\b/;

  const utrMatch = rawText.match(utrRegex) || rawText.match(generic12Digits);
  const utr = utrMatch ? utrMatch[1] : null;

  // 2. Extract Unique NPCI Transaction Reference Code (e.g. VTX-TR-829104 or VTX829104)
  const trRegex = /(?:VTX-?TR-?|VTX-?)([0-9]{5,8})/i;
  const trMatch = rawText.match(trRegex);
  const trCode = trMatch ? ("VTX" + trMatch[1]) : null;

  // 3. Extract Amount
  const amtRegex = /(?:Rs\.?|INR|₹|credited\s*(?:by|with)?\s*(?:Rs\.?|INR|₹)?)\s*([0-9]+(?:\.[0-9]{1,2})?)/i;
  const amtMatch = rawText.match(amtRegex);
  const amount = amtMatch ? parseFloat(amtMatch[1]) : 0;

  if (!utr && !trCode && amount <= 0) {
    return { success: false, error: "No valid UTR, VTX code, or amount found" };
  }

  // 4. Search and Match Supabase Database
  let matchedSquad = null;
  let matchedTourney = null;
  let dbUpdated = false;

  try {
    const getRes = await fetch(`${SUPABASE_URL}/rest/v1/tournaments?select=*`, {
      headers: {
        "apikey": supabaseKey,
        "Authorization": `Bearer ${supabaseKey}`
      }
    });
    if (!getRes.ok) {
      return { success: false, error: `Supabase read failed (${getRes.status})` };
    }
    const tournaments = await getRes.json();

    if (Array.isArray(tournaments)) {
      for (const t of tournaments) {
        if (!Array.isArray(t.teams)) continue;
        let squadMatchedHere = false;
        const tourneyFee = getTourneyEntryFee(t);

        // Priority 1: Match by Unique NPCI trCode
        if (trCode) {
          const normTr = String(trCode).toLowerCase().replace(/[^a-z0-9]/g, '');
          for (const tm of t.teams) {
            if (tm.paymentStatus === "PENDING" && tm.trCode &&
                String(tm.trCode).toLowerCase().replace(/[^a-z0-9]/g, '') === normTr) {
              const expectedFee = Number(tm.paymentAmount || tourneyFee || 0);
              if (amount > 0 && expectedFee > 0 && amount < expectedFee) continue;
              tm.paymentStatus = "APPROVED";
              tm.autoVerified = true;
              tm.verifiedAt = new Date().toISOString();
              tm.verifiedAmount = amount || expectedFee;
              if (utr && !tm.utr) tm.utr = utr;
              matchedSquad = tm;
              matchedTourney = t;
              squadMatchedHere = true;
              break;
            }
          }
        }

        // Priority 2: Match by 12-Digit UTR
        if (!squadMatchedHere && utr) {
          for (const tm of t.teams) {
            if (tm.paymentStatus === "PENDING" && tm.utr && String(tm.utr).trim() === String(utr).trim()) {
              const expectedFee = Number(tm.paymentAmount || tourneyFee || 0);
              if (amount > 0 && expectedFee > 0 && amount < expectedFee) continue;
              tm.paymentStatus = "APPROVED";
              tm.autoVerified = true;
              tm.verifiedAt = new Date().toISOString();
              tm.verifiedAmount = amount || expectedFee;
              matchedSquad = tm;
              matchedTourney = t;
              squadMatchedHere = true;
              break;
            }
          }
        }

        // Priority 3: Fallback Match oldest pending squad ONLY if entry fee matches exactly and a UTR/trCode is present
        if (!squadMatchedHere && amount > 0 && (utr || trCode)) {
          const pendingSquad = t.teams.find(tm => {
            if (tm.paymentStatus !== "PENDING") return false;
            const expectedFee = Number(tm.paymentAmount || tourneyFee || 0);
            return expectedFee > 0 && expectedFee === amount;
          });
          if (pendingSquad) {
            pendingSquad.paymentStatus = "APPROVED";
            pendingSquad.autoVerified = true;
            pendingSquad.verifiedAt = new Date().toISOString();
            pendingSquad.verifiedAmount = amount;
            if (utr && !pendingSquad.utr) pendingSquad.utr = utr;
            matchedSquad = pendingSquad;
            matchedTourney = t;
            squadMatchedHere = true;
          }
        }

        const isPaid = (t.entry_type || t.placement_points?._meta?.entryType) === "PAID";
        const alerts = getVerifiedAlerts(t);
        let alertAdded = false;
        if (utr && (squadMatchedHere || isPaid) && !alerts.some(a => a.utr === utr)) {
          alerts.push({
            utr,
            amount,
            source,
            timestamp: new Date().toISOString()
          });
          alertAdded = true;
        }

        if (squadMatchedHere || alertAdded) {
          const updatedPts = attachVerifiedAlerts(t, alerts);
          const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/tournaments?id=eq.${encodeURIComponent(String(t.id))}`, {
            method: "PATCH",
            headers: {
              "apikey": supabaseKey,
              "Authorization": `Bearer ${supabaseKey}`,
              "Content-Type": "application/json",
              "Prefer": "return=minimal"
            },
            body: JSON.stringify({ teams: t.teams, placement_points: updatedPts })
          });
          if (!patchRes.ok) {
            console.error("Supabase PATCH failed:", patchRes.status, await patchRes.text());
          } else {
            dbUpdated = true;
            if (squadMatchedHere) {
              console.log(`✅ [AUTO-APPROVED] Squad: '${matchedSquad.name}' in Tourney: '${t.title}'!`);
            }
          }
          if (squadMatchedHere) break;
        }
      }
    }
  } catch (err) {
    console.error("Supabase Cloud Worker error:", err);
    return { success: false, error: err.message };
  }

  return {
    success: true,
    utr,
    trCode,
    amount,
    matched: Boolean(matchedSquad),
    dbUpdated,
    squadName: matchedSquad ? matchedSquad.name : null,
    tourneyTitle: matchedTourney ? matchedTourney.title : null
  };
}

export async function scanConnectedOrganizersGmail() {
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  const clientId = process.env.GOOGLE_CLIENT_ID || DEFAULT_GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET || "";

  if (!serviceKey || !clientSecret) {
    return { success: false, skipped: true, reason: "SUPABASE_SERVICE_ROLE_KEY or GOOGLE_CLIENT_SECRET not configured" };
  }

  const tokensRes = await fetch(`${SUPABASE_URL}/rest/v1/organizer_gmail_tokens?select=*`, {
    headers: {
      "apikey": serviceKey,
      "Authorization": `Bearer ${serviceKey}`
    }
  });
  if (!tokensRes.ok) {
    return { success: false, error: `Failed to read organizer_gmail_tokens (${tokensRes.status})` };
  }
  const tokenRows = await tokensRes.json();
  if (!Array.isArray(tokenRows) || tokenRows.length === 0) {
    return { success: true, organizersScanned: 0, approvedCount: 0 };
  }

  const tRes = await fetch(`${SUPABASE_URL}/rest/v1/tournaments?select=*`, {
    headers: {
      "apikey": serviceKey,
      "Authorization": `Bearer ${serviceKey}`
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
            tm.verifiedSource = 'Gmail_24x7_Worker_Verify';
            approvedCount++;
            modified = true;
          }
        }
      }

      const alerts = getVerifiedAlerts(t);
      for (const txt of scannedTexts) {
        for (const utr of (txt.match(/\b([0-9]{12})\b/g) || [])) {
          if (!alerts.some(a => a.utr === utr)) {
            alerts.push({ utr, source: 'Gmail_24x7_Worker', timestamp: new Date().toISOString() });
            modified = true;
          }
        }
      }

      if (modified) {
        const updatedPts = attachVerifiedAlerts(t, alerts);
        await fetch(`${SUPABASE_URL}/rest/v1/tournaments?id=eq.${encodeURIComponent(String(t.id))}`, {
          method: 'PATCH',
          headers: {
            "apikey": serviceKey,
            "Authorization": `Bearer ${serviceKey}`,
            "Content-Type": "application/json",
            "Prefer": "return=minimal"
          },
          body: JSON.stringify({ teams: t.teams, placement_points: updatedPts })
        });
      }
    }
  }

  return { success: true, organizersScanned: tokenRows.length, approvedCount };
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

export function createWorkerServer() {
  return http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Secret-Key');

    if (req.method === 'OPTIONS') {
      res.writeHead(200);
      res.end();
      return;
    }

    const pathname = (req.url || '/').split('?')[0];

    if (req.method === 'GET') {
      if (pathname === '/' || pathname === '/health') {
        return sendJson(res, 200, {
          status: 'online',
          service: 'Vortex Esports 24/7 Render Cloud Payment Worker',
          uptime: process.uptime()
        });
      }
      return sendJson(res, 404, { error: 'Not found' });
    }

    if (req.method === 'POST') {
      if (pathname !== '/' && pathname !== '/webhook/payment' && pathname !== '/scan-gmail') {
        return sendJson(res, 404, { error: 'Not found' });
      }

      const EXPECTED_SECRET = process.env.VTX_SMS_SECRET;
      if (!EXPECTED_SECRET) {
        return sendJson(res, 503, { error: 'VTX_SMS_SECRET is not configured on this worker' });
      }

      let bodyData = '';
      let byteCount = 0;
      let aborted = false;

      req.on('data', chunk => {
        byteCount += chunk.length;
        if (byteCount > MAX_BODY_BYTES) {
          aborted = true;
          sendJson(res, 413, { error: 'Payload too large' });
          req.destroy();
          return;
        }
        bodyData += chunk;
      });

      req.on('end', async () => {
        if (aborted) return;
        try {
          let parsed = {};
          if (bodyData) {
            try { parsed = JSON.parse(bodyData); } catch (e) { parsed = { text: bodyData }; }
          }

          const authHeader = req.headers.authorization || '';
          const bearerSecret = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
          const secretKey = String(parsed.secret || req.headers['x-secret-key'] || bearerSecret || '').trim();

          if (!secretKey || !safeEqual(secretKey, EXPECTED_SECRET)) {
            return sendJson(res, 401, { error: 'Unauthorized: missing or invalid webhook secret' });
          }

          if (pathname === '/scan-gmail') {
            const scanResult = await scanConnectedOrganizersGmail();
            return sendJson(res, scanResult.success ? 200 : 500, scanResult);
          }

          const rawText = String(
            parsed.sms || parsed.notification || parsed.message || parsed.text || parsed.emailBody || ''
          ).trim();
          const result = await processPaymentText(rawText, "Render_Inbound_Webhook");

          return sendJson(res, result.success ? 200 : 400, result);
        } catch (err) {
          return sendJson(res, 500, { error: err.message });
        }
      });
      return;
    }

    return sendJson(res, 405, { error: 'Method not allowed' });
  });
}

const isMainModule = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMainModule) {
  console.log("⚡ Vortex Esports Cloud Payment Worker starting on port " + PORT + "...");
  const server = createWorkerServer();
  server.listen(PORT, () => {
    console.log(`🚀 Vortex Cloud Worker running 24/7 on port ${PORT}!`);
  });

  if (process.env.SUPABASE_SERVICE_ROLE_KEY && process.env.GOOGLE_CLIENT_SECRET) {
    const intervalMs = Math.max(30000, Number(process.env.GMAIL_POLL_INTERVAL_MS) || 60000);
    setInterval(() => {
      scanConnectedOrganizersGmail().catch(err => console.warn("Background Gmail poll note:", err.message));
    }, intervalMs);
  }
}
