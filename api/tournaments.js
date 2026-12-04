// Server-Side Role-Enforced Tournaments API (GET redacted public read + Organizer-Only POST/PATCH/DELETE)
// Strict RBAC: Players cannot create/modify/delete tournaments; Organizers can only mutate their own tournaments

import {
  SUPABASE_URL,
  getSupabaseServiceKey,
  applySecurityHeaders,
  applyCors,
  getSessionUser,
  verifyCsrfOrigin,
  sanitizeText
} from './_lib/security.js';

function parseSquadTokensHeader(headerVal) {
  if (!headerVal) return {};
  try {
    const parsed = JSON.parse(String(headerVal));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    return {};
  }
}

export function redactTournamentForViewer(row, authUserId, squadTokens = {}) {
  const pts = Object.assign({}, row.placement_points || {});
  const meta = Object.assign({}, pts._meta || {});
  const ownerId = row.user_id || meta.userId || null;
  const isOwner = Boolean(authUserId && ownerId && String(authUserId) === String(ownerId));

  const teams = Array.isArray(row.teams) ? row.teams : [];
  const tokenForTourney = squadTokens[String(row.id)] || null;
  const isPaid = (row.entry_type || meta.entryType) === 'PAID' && Number(row.entry_fee ?? meta.entryFee ?? 0) > 0;

  let viewerHasRoomAccess = isOwner;

  const redactedTeams = teams.map(tm => {
    const copy = Object.assign({}, tm);
    const isMySquad = Boolean(
      (authUserId && copy.registeredByUserId && String(copy.registeredByUserId) === String(authUserId)) ||
      (tokenForTourney && copy.editToken && String(copy.editToken) === String(tokenForTourney))
    );

    if (isMySquad && (!isPaid || copy.paymentStatus === 'APPROVED')) {
      viewerHasRoomAccess = true;
    }

    // Never leak editToken in list responses
    delete copy.editToken;

    if (!isOwner && !isMySquad) {
      delete copy.paymentProof;
      delete copy.whatsapp;
      delete copy.email;
      delete copy.utr;
      delete copy.trCode;
    }
    return copy;
  });

  const matches = Array.isArray(row.matches) ? row.matches : [];
  const redactedMatches = matches.map(m => {
    const copy = Object.assign({}, m);
    if (!viewerHasRoomAccess) {
      copy.roomId = '';
      copy.roomPass = '';
    }
    return copy;
  });

  if (!isOwner) {
    delete meta.verifiedAlerts;
  }
  pts._meta = meta;

  const out = Object.assign({}, row, {
    placement_points: pts,
    teams: redactedTeams,
    matches: redactedMatches
  });
  if (!isOwner) {
    delete out.verifiedAlerts;
  }
  return out;
}

function sanitizePlacementPoints(rawPts, existingMeta = {}, forcedOwnerId = null, forcedCreatorName = '') {
  const pts = {};
  if (rawPts && typeof rawPts === 'object') {
    for (const [k, v] of Object.entries(rawPts)) {
      if (k === '_meta') continue;
      if (/^[0-9]{1,2}$/.test(k)) {
        const num = Number(v);
        if (Number.isFinite(num) && num >= 0 && num <= 500) {
          pts[k] = num;
        }
      }
    }
  }
  const incomingMeta = rawPts && typeof rawPts._meta === 'object' ? rawPts._meta : {};
  const mergedMeta = Object.assign({}, existingMeta, incomingMeta);
  if (forcedOwnerId) mergedMeta.userId = forcedOwnerId;
  if (forcedCreatorName) mergedMeta.creatorName = sanitizeText(forcedCreatorName, 60);
  if (mergedMeta.entryType !== undefined) {
    mergedMeta.entryType = String(mergedMeta.entryType).toUpperCase() === 'PAID' ? 'PAID' : 'FREE';
  }
  if (mergedMeta.entryFee !== undefined) {
    const fee = Number(mergedMeta.entryFee);
    mergedMeta.entryFee = Number.isFinite(fee) && fee >= 0 ? Math.min(fee, 100000) : 0;
  }
  if (mergedMeta.upiId !== undefined) {
    mergedMeta.upiId = sanitizeText(mergedMeta.upiId, 80);
  }
  if (mergedMeta.upiName !== undefined) {
    mergedMeta.upiName = sanitizeText(mergedMeta.upiName, 60);
  }
  if (mergedMeta.registrationDeadline !== undefined) {
    mergedMeta.registrationDeadline = sanitizeText(mergedMeta.registrationDeadline, 64);
  }
  if (mergedMeta.rules !== undefined) {
    mergedMeta.rules = sanitizeText(mergedMeta.rules, 4000);
  }
  pts._meta = mergedMeta;
  return pts;
}

function isValidUpiId(upi) {
  return typeof upi === 'string' && /^[a-zA-Z0-9.\-_]{2,64}@[a-zA-Z0-9]{2,32}$/.test(upi.trim());
}

export default async function handler(req, res) {
  applySecurityHeaders(res);
  applyCors(req, res, 'GET,POST,PATCH,DELETE,OPTIONS', 'Content-Type,X-Squad-Tokens');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const supabaseKey = getSupabaseServiceKey();

  try {
    // ------------------------------------------------------------------
    // GET: Privacy-preserving tournament read
    // ------------------------------------------------------------------
    if (req.method === 'GET') {
      const sessionUser = getSessionUser(req);
      const authUserId = sessionUser ? sessionUser.id : null;
      const squadTokens = parseSquadTokensHeader(req.headers?.['x-squad-tokens']);

      const tourneyId = req.query?.id ? String(req.query.id).trim() : '';
      if (tourneyId && !/^[a-zA-Z0-9_-]{1,64}$/.test(tourneyId)) {
        return res.status(400).json({ error: 'Invalid tournament ID format.' });
      }

      const url = tourneyId
        ? `${SUPABASE_URL}/rest/v1/tournaments?id=eq.${encodeURIComponent(tourneyId)}&select=*`
        : `${SUPABASE_URL}/rest/v1/tournaments?select=*&order=id.desc`;

      const dbRes = await fetch(url, {
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`
        }
      });

      if (!dbRes.ok) {
        return res.status(502).json({ error: 'Failed to load tournaments from database.' });
      }

      const rows = await dbRes.json();
      const redacted = Array.isArray(rows)
        ? rows.map(r => redactTournamentForViewer(r, authUserId, squadTokens))
        : [];

      return res.status(200).json({
        success: true,
        tournaments: redacted
      });
    }

    // All write methods require CSRF origin check, valid session, and Organizer role
    if (!verifyCsrfOrigin(req)) {
      return res.status(403).json({ error: 'Cross-site request blocked.' });
    }

    const sessionUser = getSessionUser(req);
    if (!sessionUser) {
      return res.status(401).json({ error: 'Authentication required. Please sign in with Mobile OTP.' });
    }

    if (sessionUser.role !== 'organizer') {
      return res.status(403).json({
        error: 'Access denied: Player accounts cannot create, modify, or manage tournaments. Organizer role is required.'
      });
    }

    const body = req.body || {};

    // ------------------------------------------------------------------
    // POST: Create a new tournament (Organizer-only)
    // ------------------------------------------------------------------
    if (req.method === 'POST') {
      const title = sanitizeText(body.title, 80);
      if (!title || title.length < 2) {
        return res.status(400).json({ error: 'Tournament title must be at least 2 characters.' });
      }

      const slots = Number(body.slots ?? 12);
      if (!Number.isInteger(slots) || slots < 2 || slots > 64) {
        return res.status(400).json({ error: 'Max slots must be an integer between 2 and 64.' });
      }

      const killMult = Number(body.kill_multiplier ?? body.killMultiplier ?? 1);
      if (!Number.isFinite(killMult) || killMult < 0 || killMult > 100) {
        return res.status(400).json({ error: 'Kill multiplier must be between 0 and 100.' });
      }

      const pts = sanitizePlacementPoints(
        body.placement_points || { '1': 12, '2': 9, '3': 8, '4': 7, '5': 6, '6': 5, '7': 4, '8': 3, '9': 2, '10': 1 },
        {},
        sessionUser.id,
        sessionUser.display_name
      );

      if (pts._meta.entryType === 'PAID') {
        if (!pts._meta.entryFee || pts._meta.entryFee <= 0) {
          return res.status(400).json({ error: 'Paid tournaments require a positive entry fee.' });
        }
        if (!isValidUpiId(pts._meta.upiId || '')) {
          return res.status(400).json({ error: 'Paid tournaments require a valid Organizer UPI ID (e.g. name@okaxis).' });
        }
      }

      const allowedStatuses = new Set(['LIVE', 'REGISTRATION', 'UPCOMING', 'COMPLETED']);
      const rawStatus = sanitizeText(body.status || 'LIVE', 24).toUpperCase();
      const status = allowedStatuses.has(rawStatus) ? rawStatus : 'LIVE';
      const statusClassMap = { LIVE: 'live', REGISTRATION: 'reg', UPCOMING: 'upcoming', COMPLETED: 'completed' };

      const payload = {
        title,
        game: sanitizeText(body.game || 'Free Fire MAX', 40) || 'Free Fire MAX',
        format: sanitizeText(body.format || 'SQUAD (BR)', 40) || 'SQUAD (BR)',
        maps: sanitizeText(body.maps || 'Bermuda', 80) || 'Bermuda',
        slots,
        prize: sanitizeText(body.prize || '₹10,000', 40) || '₹10,000',
        status,
        status_class: statusClassMap[status] || 'live',
        kill_multiplier: killMult,
        placement_points: pts,
        teams: Array.isArray(body.teams) ? body.teams : [],
        matches: Array.isArray(body.matches) ? body.matches : [],
        checkpoints: Array.isArray(body.checkpoints) ? body.checkpoints : [],
        user_id: sessionUser.id
      };

      const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/tournaments`, {
        method: 'POST',
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`,
          'Content-Type': 'application/json',
          Prefer: 'return=representation'
        },
        body: JSON.stringify(payload)
      });

      if (!insertRes.ok) {
        const errTxt = await insertRes.text().catch(() => '');
        return res.status(502).json({ error: 'Failed to create tournament in database: ' + errTxt.slice(0, 120) });
      }

      const rows = await insertRes.json();
      const created = Array.isArray(rows) && rows.length > 0 ? rows[0] : payload;

      return res.status(201).json({
        success: true,
        tournament: redactTournamentForViewer(created, sessionUser.id, {})
      });
    }

    // ------------------------------------------------------------------
    // PATCH & DELETE require valid tourneyId and Organizer ownership check
    // ------------------------------------------------------------------
    if (req.method !== 'PATCH' && req.method !== 'DELETE') {
      return res.status(405).json({ error: 'Method not allowed.' });
    }

    const rawId = req.query?.id ?? body.id;
    const tourneyId = rawId !== undefined && rawId !== null ? String(rawId).trim() : '';
    if (!tourneyId || !/^[a-zA-Z0-9_-]{1,64}$/.test(tourneyId)) {
      return res.status(400).json({ error: 'Missing or invalid tournament id.' });
    }

    const existingRes = await fetch(
      `${SUPABASE_URL}/rest/v1/tournaments?id=eq.${encodeURIComponent(tourneyId)}&select=*`,
      {
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`
        }
      }
    );

    if (!existingRes.ok) {
      return res.status(502).json({ error: 'Failed to load target tournament.' });
    }

    const existingRows = await existingRes.json();
    const existing = Array.isArray(existingRows) && existingRows.length > 0 ? existingRows[0] : null;
    if (!existing) {
      return res.status(404).json({ error: 'Tournament not found.' });
    }

    const ownerId = existing.user_id || existing.placement_points?._meta?.userId || null;
    if (!ownerId || String(ownerId) !== String(sessionUser.id)) {
      return res.status(403).json({
        error: 'Permission denied: only the organizer who created this tournament can modify or delete it.'
      });
    }

    if (req.method === 'DELETE') {
      const delRes = await fetch(
        `${SUPABASE_URL}/rest/v1/tournaments?id=eq.${encodeURIComponent(tourneyId)}`,
        {
          method: 'DELETE',
          headers: {
            apikey: supabaseKey,
            Authorization: `Bearer ${supabaseKey}`,
            Prefer: 'return=minimal'
          }
        }
      );

      if (!delRes.ok) {
        return res.status(502).json({ error: 'Failed to delete tournament from database.' });
      }

      return res.status(200).json({ success: true, deletedId: tourneyId });
    }

    // PATCH: Whitelist safe mutable columns
    const updates = {};
    if (body.title !== undefined) {
      const t = sanitizeText(body.title, 80);
      if (t.length < 2) return res.status(400).json({ error: 'Title must be at least 2 characters.' });
      updates.title = t;
    }
    if (body.game !== undefined) updates.game = sanitizeText(body.game, 40) || existing.game;
    if (body.format !== undefined) updates.format = sanitizeText(body.format, 40) || existing.format;
    if (body.maps !== undefined) updates.maps = sanitizeText(body.maps, 80) || existing.maps;
    if (body.prize !== undefined) updates.prize = sanitizeText(body.prize, 40) || existing.prize;

    if (body.slots !== undefined) {
      const slots = Number(body.slots);
      if (!Number.isInteger(slots) || slots < 2 || slots > 64) {
        return res.status(400).json({ error: 'Slots must be between 2 and 64.' });
      }
      updates.slots = slots;
    }

    if (body.status !== undefined) {
      const allowedStatuses = new Set(['LIVE', 'REGISTRATION', 'UPCOMING', 'COMPLETED']);
      const st = sanitizeText(body.status, 24).toUpperCase();
      if (allowedStatuses.has(st)) {
        updates.status = st;
        updates.status_class = { LIVE: 'live', REGISTRATION: 'reg', UPCOMING: 'upcoming', COMPLETED: 'completed' }[st];
      }
    }

    if (body.kill_multiplier !== undefined || body.killMultiplier !== undefined) {
      const km = Number(body.kill_multiplier ?? body.killMultiplier);
      if (!Number.isFinite(km) || km < 0 || km > 100) {
        return res.status(400).json({ error: 'Kill multiplier must be between 0 and 100.' });
      }
      updates.kill_multiplier = km;
    }

    if (body.placement_points !== undefined) {
      const existingMeta = existing.placement_points?._meta || {};
      const pts = sanitizePlacementPoints(
        body.placement_points,
        existingMeta,
        String(ownerId),
        existingMeta.creatorName || sessionUser.display_name
      );
      if (pts._meta.entryType === 'PAID') {
        if (!pts._meta.entryFee || pts._meta.entryFee <= 0) {
          return res.status(400).json({ error: 'Paid tournaments require a positive entry fee.' });
        }
        if (!isValidUpiId(pts._meta.upiId || '')) {
          return res.status(400).json({ error: 'Paid tournaments require a valid Organizer UPI ID.' });
        }
      }
      updates.placement_points = pts;
    }

    if (body.teams !== undefined) {
      if (!Array.isArray(body.teams)) return res.status(400).json({ error: 'Invalid teams payload.' });
      updates.teams = body.teams;
    }
    if (body.matches !== undefined) {
      if (!Array.isArray(body.matches)) return res.status(400).json({ error: 'Invalid matches payload.' });
      updates.matches = body.matches;
    }
    if (body.checkpoints !== undefined) {
      if (!Array.isArray(body.checkpoints)) return res.status(400).json({ error: 'Invalid checkpoints payload.' });
      updates.checkpoints = body.checkpoints.slice(-25);
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'No valid update fields supplied.' });
    }

    const patchRes = await fetch(
      `${SUPABASE_URL}/rest/v1/tournaments?id=eq.${encodeURIComponent(tourneyId)}`,
      {
        method: 'PATCH',
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`,
          'Content-Type': 'application/json',
          Prefer: 'return=representation'
        },
        body: JSON.stringify(updates)
      }
    );

    if (!patchRes.ok) {
      const errTxt = await patchRes.text().catch(() => '');
      return res.status(502).json({ error: 'Failed to update tournament: ' + errTxt.slice(0, 120) });
    }

    const updatedRows = await patchRes.json().catch(() => []);
    const updated = Array.isArray(updatedRows) && updatedRows.length > 0
      ? updatedRows[0]
      : Object.assign({}, existing, updates);

    return res.status(200).json({
      success: true,
      tournament: redactTournamentForViewer(updated, sessionUser.id, {})
    });
  } catch (error) {
    console.error('Tournaments API error:', error);
    return res.status(500).json({ error: 'Tournament request failed: ' + error.message });
  }
}
