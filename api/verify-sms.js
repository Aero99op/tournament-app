// Serverless Webhook Endpoint for Bank SMS & PhonePe App Notification Auto-Verification
// Works on Vercel Serverless & Cloudflare Pages Edge Runtime (Zero dependencies, pure Web Standards)

const SUPABASE_URL = process.env.SUPABASE_URL || "https://vufeeywjdrxxxdkwwkzx.supabase.co";
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InZ1ZmVleXdqZHJ4eHhka3d3a3p4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODY5NjI1ODQsImV4cCI6MjEwMjUzODU4NH0.kKTxCwYDaDuVEcanoEn33F_et3RCfHTyIlZyBqq_XNs";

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

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,POST');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-Requested-With, Accept, Content-Type, Authorization, X-Secret-Key'
  );

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method === 'GET') {
    return res.status(200).json({
      status: 'active',
      service: 'Vortex Esports PhonePe & Bank SMS Auto-Verification Webhook',
      timestamp: new Date().toISOString()
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Use POST.' });
  }

  try {
    const EXPECTED_SECRET = process.env.VTX_SMS_SECRET;
    if (!EXPECTED_SECRET) {
      return res.status(503).json({
        error: 'Webhook secret (VTX_SMS_SECRET) is not configured on the server.'
      });
    }

    const body = req.body || {};
    const authHeader = req.headers.authorization || '';
    const bearerSecret = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const secretKey = String(body.secret || req.headers['x-secret-key'] || bearerSecret || '').trim();

    if (!secretKey || !safeEqual(secretKey, EXPECTED_SECRET)) {
      return res.status(401).json({ error: 'Unauthorized: missing or invalid webhook secret key' });
    }

    const rawText = String(
      body.sms || body.notification || body.message || body.text || body.body || (typeof body === 'string' ? body : '')
    ).trim();

    if (!rawText) {
      return res.status(400).json({ error: 'Missing text in payload (e.g. { sms: "..." })' });
    }

    // 1. Intelligent 12-Digit UTR Extraction Regex
    const utrRegex = /(?:UPI(?:\s*Ref(?:\s*No|\s*ID)?|\/)|UTR(?:\s*No|\s*ID)?|Ref(?:\s*No|\s*ID)?|Txn(?:\s*ID|\s*No)?|Reference(?:\s*No)?)[ :\/#-]*([0-9]{12})/i;
    const generic12Digits = /\b([0-9]{12})\b/;

    const utrMatch = rawText.match(utrRegex) || rawText.match(generic12Digits);
    const utr = utrMatch ? utrMatch[1] : null;

    // 2. Extract Unique NPCI Transaction Reference Code (e.g. VTX-TR-829104 or VTX829104)
    const trRegex = /(?:VTX-?TR-?|VTX-?)([0-9]{5,8})/i;
    const trMatch = rawText.match(trRegex);
    const trCode = trMatch ? ("VTX" + trMatch[1]) : null;

    // 3. Amount Extraction Regex
    const amtRegex = /(?:Rs\.?|INR|₹|credited\s*(?:by|with)?\s*(?:Rs\.?|INR|₹)?)\s*([0-9]+(?:\.[0-9]{1,2})?)/i;
    const amtMatch = rawText.match(amtRegex);
    const amount = amtMatch ? parseFloat(amtMatch[1]) : 0;

    if (!utr && !trCode && amount <= 0) {
      return res.status(400).json({ error: 'No recognizable UTR, VTX reference code, or payment amount found in text.' });
    }

    // 4. Search and Auto-Update Supabase Database directly
    let matchedSquad = null;
    let matchedTourney = null;
    let dbUpdated = false;

    const getRes = await fetch(`${SUPABASE_URL}/rest/v1/tournaments?select=*`, {
      headers: {
        "apikey": SUPABASE_KEY,
        "Authorization": `Bearer ${SUPABASE_KEY}`
      }
    });

    if (!getRes.ok) {
      return res.status(502).json({ error: 'Failed to read tournaments from Supabase', status: getRes.status });
    }

    const tournaments = await getRes.json();

    if (Array.isArray(tournaments)) {
      for (const t of tournaments) {
        if (!Array.isArray(t.teams)) continue;

        let squadMatchedHere = false;
        const tourneyFee = getTourneyEntryFee(t);

        // Priority 1: Exact Unique NPCI trCode Match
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

        // Priority 2: Exact 12-digit UTR Match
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

        // Priority 3: Strict Amount Match for oldest pending squad ONLY when entry fee matches exactly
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

        // Persist verified alert inside placement_points._meta.verifiedAlerts when matched or UTR recorded on paid tourneys
        const isPaid = (t.entry_type || t.placement_points?._meta?.entryType) === "PAID";
        const alerts = getVerifiedAlerts(t);
        let alertAdded = false;
        if (utr && (squadMatchedHere || isPaid) && !alerts.some(a => a.utr === utr)) {
          alerts.push({
            utr,
            amount,
            source: "SMS_Webhook",
            timestamp: new Date().toISOString()
          });
          alertAdded = true;
        }

        if (squadMatchedHere || alertAdded) {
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
            console.error("Supabase PATCH failed in verify-sms:", patchRes.status, await patchRes.text());
          } else {
            dbUpdated = true;
          }
          if (squadMatchedHere) break;
        }
      }
    }

    return res.status(200).json({
      success: true,
      action: 'NOTIFICATION_VERIFIED',
      utr: utr || 'PHONEPE_INSTANT_ALERT',
      trCode: trCode,
      amount: amount,
      matched: Boolean(matchedSquad),
      dbUpdated,
      squadName: matchedSquad ? matchedSquad.name : null,
      tourneyTitle: matchedTourney ? matchedTourney.title : null,
      verifiedAt: new Date().toISOString()
    });
  } catch (error) {
    console.error('PhonePe Webhook error:', error);
    return res.status(500).json({ error: 'Internal server error processing notification' });
  }
}
