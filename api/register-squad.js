// Server-Side Squad Registration & Roster Edit Endpoint
// Enforces Mobile OTP session auth, deadlines, slot limits, duplicate UTR checks, and ownership/editToken authorization

import crypto from 'crypto';
import {
  SUPABASE_URL,
  getSupabaseServiceKey,
  applySecurityHeaders,
  applyCors,
  getSessionUser,
  verifyCsrfOrigin,
  sanitizeText
} from './_lib/security.js';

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

  try {
    const sessionUser = getSessionUser(req);
    const body = req.body || {};
    const tourneyId = body.tourneyId !== undefined && body.tourneyId !== null ? String(body.tourneyId).trim() : '';
    const mode = body.mode === 'edit' ? 'edit' : 'register';

    if (!tourneyId || !/^[a-zA-Z0-9_-]{1,64}$/.test(tourneyId)) {
      return res.status(400).json({ error: 'Missing or invalid tourneyId' });
    }

    if (mode === 'register' && !sessionUser) {
      return res.status(401).json({ error: 'Mobile OTP sign-in required to register a squad.' });
    }

    const supabaseKey = getSupabaseServiceKey();

    // Fetch all tournaments (needed for duplicate UTR check across tournaments)
    const getRes = await fetch(`${SUPABASE_URL}/rest/v1/tournaments?select=*`, {
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`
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

    const squadName = sanitizeText(body.squadName, 64);
    const squadTag = sanitizeText(body.squadTag || squadName.slice(0, 4).toUpperCase(), 12).toUpperCase();
    const leaderName = sanitizeText(body.leaderName, 64);
    const leaderIGN = sanitizeText(body.leaderIGN, 64);
    const leaderUID = sanitizeText(body.leaderUID, 32);
    const whatsapp = sanitizeText(body.whatsapp || sessionUser?.phone || '', 24);
    const email = sanitizeText(body.email, 128);
    const p2IGN = sanitizeText(body.p2IGN, 64);
    const p2UID = sanitizeText(body.p2UID, 32);
    const p3IGN = sanitizeText(body.p3IGN, 64);
    const p3UID = sanitizeText(body.p3UID, 32);
    const p4IGN = sanitizeText(body.p4IGN, 64);
    const p4UID = sanitizeText(body.p4UID, 32);

    if (!squadName || !leaderName || !leaderIGN || !leaderUID || !whatsapp) {
      return res.status(400).json({ error: 'Missing required squad or captain details.' });
    }

    const isSolo = String(tourney.format || '').toUpperCase().includes('SOLO');
    if (!isSolo && (!p2IGN || !p2UID)) {
      return res.status(400).json({ error: 'Player 2 IGN and UID are required for non-Solo formats.' });
    }

    const playersList = [
      { name: leaderIGN, uid: leaderUID, role: 'IGL (Captain)' }
    ];
    if (p2IGN) playersList.push({ name: p2IGN, uid: p2UID || 'N/A', role: 'Entry Fragger / Rusher' });
    if (p3IGN) playersList.push({ name: p3IGN, uid: p3UID || 'N/A', role: 'Support / Sniper' });
    if (p4IGN) playersList.push({ name: p4IGN, uid: p4UID || 'N/A', role: 'Support / Substitute' });

    if (mode === 'edit') {
      const editIdx = Number(body.teamIdx);
      if (isNaN(editIdx) || editIdx < 0 || !teams[editIdx]) {
        return res.status(404).json({ error: 'Target squad not found.' });
      }

      const targetSquad = teams[editIdx];
      const ownerId = tourney.user_id || meta.userId || null;
      const isOwner = Boolean(
        sessionUser &&
        sessionUser.role === 'organizer' &&
        ownerId &&
        String(sessionUser.id) === String(ownerId)
      );
      const isCreatorUser = Boolean(
        sessionUser &&
        targetSquad.registeredByUserId &&
        String(sessionUser.id) === String(targetSquad.registeredByUserId)
      );
      const hasValidEditToken = Boolean(
        body.editToken &&
        targetSquad.editToken &&
        String(body.editToken) === String(targetSquad.editToken)
      );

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
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`,
          'Content-Type': 'application/json',
          Prefer: 'return=minimal'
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
        if (!/^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/.test(rawProof) || rawProof.length > 350000) {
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
    const trCode = sanitizeText(body.trCode || '', 24) || `VTX${Math.floor(100000 + Math.random() * 900000)}`;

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
      registeredByUserId: sessionUser.id,
      editToken
    };

    teams.push(newSquad);

    const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/tournaments?id=eq.${encodeURIComponent(tourneyId)}`, {
      method: 'PATCH',
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`,
        'Content-Type': 'application/json',
        Prefer: 'return=minimal'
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
