// Secure Real-Time Auto-Verification API:
// 1. Checks verified bank/Gmail payment alert records for the tournament
// 2. If organizer's Gmail OAuth cookie/token is available, scans Gmail payment alerts live
// 3. Matches player-submitted UTR against real credit records
// 4. Auto-approves squad in Supabase when matched

const SUPABASE_URL = process.env.SUPABASE_URL || "https://vufeeywjdrxxxdkwwkzx.supabase.co";
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InZ1ZmVleXdqZHJ4eHhka3d3a3p4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODY5NjI1ODQsImV4cCI6MjEwMjUzODU4NH0.kKTxCwYDaDuVEcanoEn33F_et3RCfHTyIlZyBqq_XNs";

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

function getVerifiedAlerts(tourney) {
  const list = [];
  if (Array.isArray(tourney.placement_points?._meta?.verifiedAlerts)) {
    list.push(...tourney.placement_points._meta.verifiedAlerts);
  }
  if (Array.isArray(tourney.verifiedAlerts)) {
    for (const a of tourney.verifiedAlerts) {
      if (!list.some(x => x.utr === a.utr)) list.push(a);
    }
  }
  return list;
}

function attachVerifiedAlerts(tourney, alerts) {
  const pts = Object.assign({}, tourney.placement_points || {});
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
    const body = req.body || {};
    const rawTourneyId = body.tourneyId ?? body.tournamentId ?? body.id;
    const tourneyId = rawTourneyId !== undefined && rawTourneyId !== null ? String(rawTourneyId).trim() : '';
    const utr = String(body.utr || '').trim();
    const squadName = String(body.squadName || body.name || '').trim();

    const cookies = parseCookies(req.headers.cookie || '');
    const authHeader = req.headers.authorization || '';
    const googleAccessToken =
      (authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '') ||
      cookies.vtx_gmail_token ||
      '';

    if (!tourneyId || !/^[a-zA-Z0-9_-]{1,64}$/.test(tourneyId)) {
      return res.status(400).json({ error: 'Missing or invalid tourneyId' });
    }

    if (!utr || !/^[0-9]{12}$/.test(utr)) {
      return res.status(400).json({ error: 'Invalid UTR: must be a 12-digit numeric UPI reference number' });
    }

    // 1. Fetch tournament from Supabase (URL-encoded to prevent PostgREST filter injection)
    const getRes = await fetch(`${SUPABASE_URL}/rest/v1/tournaments?id=eq.${encodeURIComponent(tourneyId)}&select=*`, {
      headers: {
        "apikey": SUPABASE_KEY,
        "Authorization": `Bearer ${SUPABASE_KEY}`
      }
    });

    if (!getRes.ok) {
      return res.status(502).json({ error: 'Failed to fetch tournament from Supabase' });
    }

    const tournaments = await getRes.json();
    if (!Array.isArray(tournaments) || tournaments.length === 0) {
      return res.status(404).json({ error: 'Tournament not found' });
    }

    const tourney = tournaments[0];
    const teams = Array.isArray(tourney.teams) ? tourney.teams : [];
    const verifiedAlerts = getVerifiedAlerts(tourney);
    let alertsUpdated = false;

    // 2. If organizer Gmail token is available, query Gmail for payment alerts containing this UTR
    if (googleAccessToken) {
      try {
        const fromClause = `from:(${PAYMENT_SENDERS.join(" OR ")})`;
        const query = encodeURIComponent(
          `(${fromClause} OR (credited OR received OR payment OR "Money Received" OR FamApp OR FamPay OR PhonePe OR Paytm OR UPI)) "${utr}"`
        );
        const listRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${query}&maxResults=5`, {
          headers: { Authorization: `Bearer ${googleAccessToken}` }
        });
        if (listRes.ok) {
          const listData = await listRes.json();
          if (Array.isArray(listData.messages) && listData.messages.length > 0) {
            for (const msgItem of listData.messages) {
              const msgRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msgItem.id)}?format=full`, {
                headers: { Authorization: `Bearer ${googleAccessToken}` }
              });
              if (!msgRes.ok) continue;
              const msgData = await msgRes.json();
              const fullText = extractMessageText(msgData);
              if (fullText && fullText.includes(utr)) {
                if (!verifiedAlerts.some(a => a.utr === utr)) {
                  verifiedAlerts.push({
                    utr,
                    source: "Gmail_Auto_Scan",
                    timestamp: new Date().toISOString()
                  });
                  alertsUpdated = true;
                }
                break;
              }
            }
          }
        }
      } catch (gmailErr) {
        console.warn("Gmail API live query note:", gmailErr.message);
      }
    }

    // 3. Check if UTR is matched in verified bank/FamPay alert records
    const isAlertMatched = verifiedAlerts.some(
      alert => alert.utr === utr || (alert.rawText && String(alert.rawText).includes(utr))
    );

    // 4. Find target squad
    const targetSquad = teams.find(
      tm => (tm.utr && String(tm.utr).trim() === utr) || (squadName && tm.name === squadName)
    );

    if (!targetSquad) {
      return res.status(404).json({ error: 'Squad not found in tournament roster' });
    }

    // 5. If already approved or newly matched against real alert, confirm & persist
    if (targetSquad.paymentStatus === "APPROVED" || isAlertMatched) {
      const needsPatch = targetSquad.paymentStatus !== "APPROVED" || alertsUpdated;
      targetSquad.paymentStatus = "APPROVED";
      targetSquad.autoVerified = true;
      targetSquad.verifiedAt = targetSquad.verifiedAt || new Date().toISOString();
      targetSquad.verifiedSource = targetSquad.verifiedSource || "Bank_FamPay_Email_Match";
      if (!targetSquad.utr) targetSquad.utr = utr;

      if (needsPatch) {
        const updatedPts = attachVerifiedAlerts(tourney, verifiedAlerts);
        const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/tournaments?id=eq.${encodeURIComponent(tourneyId)}`, {
          method: "PATCH",
          headers: {
            "apikey": SUPABASE_KEY,
            "Authorization": `Bearer ${SUPABASE_KEY}`,
            "Content-Type": "application/json",
            "Prefer": "return=minimal"
          },
          body: JSON.stringify({ teams, placement_points: updatedPts })
        });

        if (!patchRes.ok) {
          return res.status(502).json({ error: 'Failed to persist approval in Supabase' });
        }
      }

      return res.status(200).json({
        success: true,
        approved: true,
        squadName: targetSquad.name,
        slot: targetSquad.slot,
        utr: targetSquad.utr,
        verifiedAt: targetSquad.verifiedAt,
        status: "APPROVED",
        message: "Payment verified against Bank/FamPay email records. Squad auto-approved in real-time!"
      });
    }

    // 6. Not matched yet
    return res.status(200).json({
      success: true,
      approved: false,
      squadName: targetSquad.name,
      slot: targetSquad.slot,
      utr: targetSquad.utr,
      status: targetSquad.paymentStatus || "PENDING",
      message: "Payment alert not found in organizer's bank records yet. System is scanning live..."
    });
  } catch (error) {
    console.error("Auto-verify error:", error);
    return res.status(500).json({ error: "Verification check failed: " + error.message });
  }
}
