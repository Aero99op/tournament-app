// Server-Side Squad Registration & Roster Edit Endpoint
// Enforces deadlines, slot limits, duplicate UTR checks, and ownership/editToken authorization

import crypto from 'crypto';

const SUPABASE_URL = process.env.SUPABASE_URL || "https://vufeeywjdrxxxdkwwkzx.supabase.co";
const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ||
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InZ1ZmVleXdqZHJ4eHhka3d3a3p4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODY5NjI1ODQsImV4cCI6MjEwMjUzODU4NH0.kKTxCwYDaDuVEcanoEn33F_et3RCfHTyIlZyBqq_XNs";
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY;

async function getSupabaseAuthUser(authHeader) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  try {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        "apikey": SUPABASE_ANON_KEY,
        "Authorization": `Bearer ${token}`
      }
    });
    if (!res.ok) return null;
    const user = await res.json();
    return user && user.id ? user : null;
  } catch (e) {
    return null;
  }
}

function getTourneyMeta(t) {
  const pts = t.placement_points || {};
  return pts._meta || {};
}

function getVerifiedAlerts(t) {
  const meta = getTourneyMeta(t);
  const list = [];
  if (Array.isArray(meta.verifiedAlerts)) list.push(...meta.verifiedAlerts);
  if (Array.isArray(t.verifiedAlerts)) {
    for (const a of t.verifiedAlerts) {
      if (!list.some(x => x.utr === a.utr)) list.push(a);
    }
  }
  return list;
}

function sanitizeTeamForClient(team) {
  if (!team || typeof team !== 'object') return team;
  const copy = Object.assign({}, team);
  delete copy.editToken;
  return copy;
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
    const authUser = await getSupabaseAuthUser(req.headers.authorization || '');
    const body = req.body || {};
    const tourneyId = body.tourneyId !== undefined && body.tourneyId !== null ? String(body.tourneyId).trim() : '';
    const mode = body.mode === 'edit' ? 'edit' : 'register';

    if (!tourneyId || !/^[a-zA-Z0-9_-]{1,64}$/.test(tourneyId)) {
      return res.status(400).json({ error: 'Missing or invalid tourneyId' });
    }

    if (mode === 'register' && !authUser) {
      return res.status(401).json({ error: 'Authentication required to register a squad.' });
    }

    // Fetch all tournaments (needed for duplicate UTR check across tournaments)
    const getRes = await fetch(`${SUPABASE_URL}/rest/v1/tournaments?select=*`, {
      headers: {
        "apikey": SUPABASE_KEY,
        "Authorization": `Bearer ${SUPABASE_KEY}`
      }
    });

    if (!getRes.ok) {
      return res.status(502).json({ error: 'Failed to read tournaments from database' });
    }

    const allTournaments = await getRes.json();
    const tourney = Array.isArray(allTournaments)
      ? allTournaments.find(t => String(t.id) === String(tourneyId))
      : null;

    if (!tourney) {
      return res.status(404).json({ error: 'Tournament not found' });
    }

    const meta = getTourneyMeta(tourney);
    const deadlineStr = tourney.registration_deadline || meta.registrationDeadline || '';
    if (deadlineStr) {
      const dl = new Date(deadlineStr);
      if (!isNaN(dl.getTime()) && dl.getTime() < Date.now()) {
        return res.status(403).json({ error: 'Registration & roster edit window has closed for this tournament.' });
      }
    }

    const teams = Array.isArray(tourney.teams) ? tourney.teams : [];
    const maxSlots = Number(tourney.slots) || 12;
    const entryType = tourney.entry_type || meta.entryType || 'FREE';
    const entryFee = tourney.entry_fee !== undefined ? Number(tourney.entry_fee) : Number(meta.entryFee || 0);
    const isPaidTourney = entryType === 'PAID' && entryFee > 0;

    const squadName = String(body.squadName || '').trim().slice(0, 64);
    const squadTag = String(body.squadTag || squadName.slice(0, 4).toUpperCase()).trim().slice(0, 12);
    const leaderName = String(body.leaderName || '').trim().slice(0, 64);
    const leaderIGN = String(body.leaderIGN || '').trim().slice(0, 64);
    const leaderUID = String(body.leaderUID || '').trim().slice(0, 32);
    const whatsapp = String(body.whatsapp || '').trim().slice(0, 24);
    const email = String(body.email || '').trim().slice(0, 128);
    const p2IGN = String(body.p2IGN || '').trim().slice(0, 64);
    const p2UID = String(body.p2UID || '').trim().slice(0, 32);
    const p3IGN = String(body.p3IGN || '').trim().slice(0, 64);
    const p3UID = String(body.p3UID || '').trim().slice(0, 32);
    const p4IGN = String(body.p4IGN || '').trim().slice(0, 64);
    const p4UID = String(body.p4UID || '').trim().slice(0, 32);

    if (!squadName || !leaderName || !leaderIGN || !leaderUID || !whatsapp) {
      return res.status(400).json({ error: 'Missing required squad or captain details.' });
    }

    const isSolo = String(tourney.format || '').toUpperCase().includes('SOLO');
    if (!isSolo && (!p2IGN || !p2UID)) {
      return res.status(400).json({ error: 'Player 2 IGN and UID are required for non-Solo formats.' });
    }

    const playersList = [
      { name: leaderIGN, uid: leaderUID, role: "IGL (Captain)" }
    ];
    if (p2IGN) playersList.push({ name: p2IGN, uid: p2UID || "N/A", role: "Entry Fragger / Rusher" });
    if (p3IGN) playersList.push({ name: p3IGN, uid: p3UID || "N/A", role: "Support / Sniper" });
    if (p4IGN) playersList.push({ name: p4IGN, uid: p4UID || "N/A", role: "Support / Substitute" });

    if (mode === 'edit') {
      const editIdx = Number(body.teamIdx);
      if (isNaN(editIdx) || editIdx < 0 || !teams[editIdx]) {
        return res.status(404).json({ error: 'Target squad not found.' });
      }

      const targetSquad = teams[editIdx];
      const ownerId = tourney.user_id || meta.userId || null;
      const isOwner = Boolean(authUser && ownerId && String(authUser.id) === String(ownerId));
      const isCreatorUser = Boolean(authUser && targetSquad.registeredByUserId && String(authUser.id) === String(targetSquad.registeredByUserId));
      const hasValidEditToken = Boolean(body.editToken && targetSquad.editToken && String(body.editToken) === String(targetSquad.editToken));

      if (!isOwner && !isCreatorUser && !hasValidEditToken) {
        return res.status(403).json({ error: 'Permission denied: you can only edit your own registered squad.' });
      }

      targetSquad.name = squadName;
      targetSquad.tag = squadTag;
      targetSquad.captain = `${leaderName} (${leaderIGN} / ${leaderUID})`;
      targetSquad.whatsapp = whatsapp;
      targetSquad.email = email;
      targetSquad.players = playersList;

      const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/tournaments?id=eq.${encodeURIComponent(tourneyId)}`, {
        method: 'PATCH',
        headers: {
          "apikey": SUPABASE_KEY,
          "Authorization": `Bearer ${SUPABASE_KEY}`,
          "Content-Type": "application/json",
          "Prefer": "return=minimal"
        },
        body: JSON.stringify({ teams })
      });

      if (!patchRes.ok) {
        return res.status(502).json({ error: 'Failed to save roster changes to database.' });
      }

      return res.status(200).json({
        success: true,
        mode: 'edit',
        slot: targetSquad.slot,
        squad: sanitizeTeamForClient(targetSquad)
      });
    }

    // New registration
    if (!authUser) {
      return res.status(401).json({ error: 'Authentication required to register a squad.' });
    }

    if (teams.length >= maxSlots) {
      return res.status(409).json({ error: `Registration closed: all ${maxSlots} squad slots are filled.` });
    }

    let paymentUtr = '';
    let paymentStatus = isPaidTourney ? 'PENDING' : 'FREE';
    let autoVerified = false;
    let verifiedAt = null;
    let paymentProof = '';

    if (isPaidTourney) {
      paymentUtr = String(body.utr || '').trim();
      if (!/^[0-9]{12}$/.test(paymentUtr)) {
        return res.status(400).json({ error: 'Invalid UTR: must be a 12-digit numeric UPI reference number.' });
      }

      const duplicateUtr = allTournaments.some(
        t => Array.isArray(t.teams) && t.teams.some(tm => tm.utr && String(tm.utr).trim() === paymentUtr)
      );
      if (duplicateUtr) {
        return res.status(409).json({ error: 'Duplicate UTR: this Transaction ID has already been submitted.' });
      }

      const rawProof = typeof body.paymentProof === 'string' ? body.paymentProof : '';
      if (rawProof) {
        if (!rawProof.startsWith('data:image/') || rawProof.length > 350000) {
          return res.status(400).json({ error: 'Invalid or oversized payment proof image.' });
        }
        paymentProof = rawProof;
      }

      // Check if bank/Gmail alert already cached for this UTR
      const verifiedAlerts = getVerifiedAlerts(tourney);
      if (verifiedAlerts.some(a => a.utr === paymentUtr || (a.rawText && String(a.rawText).includes(paymentUtr)))) {
        paymentStatus = 'APPROVED';
        autoVerified = true;
        verifiedAt = new Date().toISOString();
      }
    }

    const assignedSlot = teams.length + 1;
    const editToken = crypto.randomBytes(16).toString('hex');
    const trCode = String(body.trCode || '').trim() || `VTX${Math.floor(100000 + Math.random() * 900000)}`;

    const newSquad = {
      slot: assignedSlot,
      name: squadName,
      tag: squadTag,
      captain: `${leaderName} (${leaderIGN} / ${leaderUID})`,
      whatsapp,
      email,
      players: playersList,
      paymentStatus,
      autoVerified,
      verifiedAt,
      paymentAmount: isPaidTourney ? entryFee : 0,
      utr: paymentUtr,
      paymentProof,
      registeredAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      trCode,
      registeredByUserId: authUser.id,
      editToken
    };

    teams.push(newSquad);

    const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/tournaments?id=eq.${encodeURIComponent(tourneyId)}`, {
      method: 'PATCH',
      headers: {
        "apikey": SUPABASE_KEY,
        "Authorization": `Bearer ${SUPABASE_KEY}`,
        "Content-Type": "application/json",
        "Prefer": "return=minimal"
      },
      body: JSON.stringify({ teams })
    });

    if (!patchRes.ok) {
      return res.status(502).json({ error: 'Failed to save squad registration to database.' });
    }

    return res.status(200).json({
      success: true,
      mode: 'register',
      slot: assignedSlot,
      editToken,
      squad: sanitizeTeamForClient(newSquad)
    });
  } catch (error) {
    console.error('Register squad error:', error);
    return res.status(500).json({ error: 'Registration failed: ' + error.message });
  }
}
