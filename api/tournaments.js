// Privacy-Preserving Public Tournaments Read Endpoint
// Redacts room passwords, payment proofs, private contact details, and edit tokens for non-owners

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

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Squad-Tokens');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed. Use GET.' });
  }

  try {
    const authUser = await getSupabaseAuthUser(req.headers.authorization || '');
    const authUserId = authUser ? authUser.id : null;
    const squadTokens = parseSquadTokensHeader(req.headers['x-squad-tokens']);

    const tourneyId = req.query.id ? String(req.query.id).trim() : '';
    const url = tourneyId
      ? `${SUPABASE_URL}/rest/v1/tournaments?id=eq.${encodeURIComponent(tourneyId)}&select=*`
      : `${SUPABASE_URL}/rest/v1/tournaments?select=*&order=id.desc`;

    const dbRes = await fetch(url, {
      headers: {
        "apikey": SUPABASE_KEY,
        "Authorization": `Bearer ${SUPABASE_KEY}`
      }
    });

    if (!dbRes.ok) {
      return res.status(502).json({ error: 'Failed to load tournaments from database' });
    }

    const rows = await dbRes.json();
    const redacted = Array.isArray(rows)
      ? rows.map(r => redactTournamentForViewer(r, authUserId, squadTokens))
      : [];

    return res.status(200).json({
      success: true,
      tournaments: redacted
    });
  } catch (error) {
    console.error('Tournaments read error:', error);
    return res.status(500).json({ error: 'Failed to load tournaments: ' + error.message });
  }
}
