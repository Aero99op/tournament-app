// Consolidated Hidden Mega Auction API Endpoint
// Handles Management auth (page/auction password), Team Owner password claiming,
// public Audience read feed, live bidding with reserve cap & tiered slabs, Unsold Pool re-entry, and IPL RTM.

import crypto from 'crypto';
import {
  SUPABASE_URL,
  SUPABASE_ANON_KEY,
  getSupabaseServiceKey,
  getSigningSecret,
  applySecurityHeaders,
  applyCors,
  safeEqual,
  signToken,
  verifyToken,
  parseCookies,
  isHttpsRequest,
  buildCookie,
  appendCookie,
  verifyCsrfOrigin,
  getClientIp,
  hashIdentifier,
  sanitizeText
} from './_lib/security.js';
import {
  CPL_PRESET_CONFIG,
  hashAuctionSecret,
  verifyAuctionSecret,
  normalizeConfig,
  createDefaultLiveState,
  computeTeamMetrics,
  presentNextPlayer,
  finalizePlayerSale,
  markCurrentPlayerUnsold,
  settleCurrentLot,
  resolveTimerIfElapsed,
  placeTeamBid,
  getEffectivePlayerBasePrice,
  sanitizeAuctionForClient,
  sanitizePlayerPhoto,
  sanitizeLogoImage,
  normalizeBranding,
  fastMediaHash,
  buildRealtimeBroadcastPayload
} from './_lib/auction-engine.js';

const PEER_ID_RE = /^vp_[a-f0-9]{10,24}$/;
const VOICE_PEER_TTL_MS = 25000;
const VOICE_MAX_PEERS = 12;

function resolveParticipantIdentity(ctx, auction, requestedName) {
  const role = ctx.role === 'management' ? 'management' : ctx.role === 'owner' ? 'owner' : 'audience';
  const team =
    role === 'owner' && ctx.claimedTeamId
      ? (auction.teams || []).find((t) => t.id === ctx.claimedTeamId) || null
      : null;
  const teamName = role === 'management' ? 'Management' : team ? team.name : '';
  const teamTag = role === 'management' ? 'MGMT' : team ? (team.tag || team.name.slice(0, 4).toUpperCase()) : '';
  const teamColor = role === 'management' ? '#f59e0b' : team ? (team.color || '#22d3ee') : '#22d3ee';
  const cleaned = sanitizeText(requestedName, 28);
  const displayName =
    cleaned ||
    (role === 'management' ? 'Management' : team ? `${team.name} Owner` : 'Visitor');
  return { role, teamName, teamTag, teamColor, displayName };
}

function resolveVoiceIdentity(ctx, auction, requestedName) {
  const id = resolveParticipantIdentity(ctx, auction, requestedName);
  return { role: id.role, teamName: id.teamName, displayName: id.displayName };
}

const chatRateMap = new Map();

function checkChatRateLimit(ipHash) {
  const now = Date.now();
  const windowMs = 30 * 1000;
  const maxMsgs = 12;
  let rec = chatRateMap.get(ipHash);
  if (!rec || now - rec.start > windowMs) {
    rec = { start: now, count: 0 };
    chatRateMap.set(ipHash, rec);
  }
  if (rec.count >= maxMsgs) return false;
  rec.count += 1;
  return true;
}

async function checkVoiceTableError(resObj, res) {
  if (resObj.ok) return false;
  const errTxt = await resObj.text().catch(() => '');
  if (resObj.status === 404 || /auction_voice_|PGRST205|does not exist/i.test(errTxt)) {
    res.status(503).json({
      error: 'Live Voice tables are not set up yet. Run the updated supabase/schema.sql in Supabase SQL Editor.'
    });
    return true;
  }
  res.status(502).json({ error: `Voice service error: ${errTxt.slice(0, 140)}` });
  return true;
}

const authAttemptMap = new Map();

function checkPasswordRateLimit(ipHash, failed = false) {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const maxFailures = 15;
  let rec = authAttemptMap.get(ipHash);
  if (!rec || now - rec.start > windowMs) {
    rec = { start: now, fails: 0 };
    authAttemptMap.set(ipHash, rec);
  }
  if (rec.fails >= maxFailures) return false;
  if (failed) rec.fails += 1;
  return true;
}

function getAuctionAuthContext(req, auctionId = '', preferredPortal = '') {
  const cookies = parseCookies(req.headers?.cookie || '');
  const mgmtRaw = cookies.vtx_auc_mgmt;
  const ownerRaw = cookies.vtx_auc_owner;
  const portal = String(preferredPortal || '').trim().toLowerCase();

  if (portal === 'audience') {
    return { role: 'audience', claimedTeamId: null, mgmtScope: null };
  }

  if (portal === 'owner') {
    if (ownerRaw && auctionId) {
      const owner = verifyToken(ownerRaw);
      if (owner && owner.purpose === 'auction_owner' && owner.auctionId === auctionId && owner.teamId) {
        return { role: 'owner', claimedTeamId: String(owner.teamId), mgmtScope: null };
      }
    }
    return { role: 'audience', claimedTeamId: null, mgmtScope: null };
  }

  if (mgmtRaw) {
    const mgmt = verifyToken(mgmtRaw);
    if (mgmt && mgmt.purpose === 'auction_mgmt') {
      if (!auctionId || mgmt.auctionId === '*' || mgmt.auctionId === auctionId) {
        return { role: 'management', claimedTeamId: null, mgmtScope: mgmt.auctionId };
      }
    }
  }

  if (portal === 'management') {
    return { role: 'audience', claimedTeamId: null, mgmtScope: null };
  }

  if (ownerRaw && auctionId) {
    const owner = verifyToken(ownerRaw);
    if (owner && owner.purpose === 'auction_owner' && owner.auctionId === auctionId && owner.teamId) {
      return { role: 'owner', claimedTeamId: String(owner.teamId), mgmtScope: null };
    }
  }

  return { role: 'audience', claimedTeamId: null, mgmtScope: null };
}

async function fetchAuctionById(auctionId, supabaseKey) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/auctions?id=eq.${encodeURIComponent(auctionId)}&select=*`,
    {
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`
      }
    }
  );
  if (!res.ok) throw new Error(`Failed to fetch auction (${res.status})`);
  const rows = await res.json();
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

async function fetchAuctionMeta(auctionId, supabaseKey) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/auctions?id=eq.${encodeURIComponent(auctionId)}&select=id,status,updated_at,live_state`,
    {
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`
      }
    }
  );
  if (!res.ok) throw new Error(`Failed to check auction (${res.status})`);
  const rows = await res.json();
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

async function fetchAuctionPlayersForPhoto(auctionId, supabaseKey) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/auctions?id=eq.${encodeURIComponent(auctionId)}&select=id,players,live_state`,
    {
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`
      }
    }
  );
  if (!res.ok) throw new Error(`Failed to fetch photo (${res.status})`);
  const rows = await res.json();
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

const AUCTION_STATUS_PRIORITY = {
  LIVE: 0,
  UNSOLD_ROUND: 0,
  PAUSED: 1,
  SETUP: 2,
  COMPLETED: 3
};

async function listAuctionsSummary(supabaseKey) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/auctions?select=id,title,status,created_at,updated_at&order=created_at.desc`,
    {
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`
      }
    }
  );
  if (!res.ok) throw new Error(`Failed to list auctions (${res.status})`);
  const rows = await res.json();
  return (Array.isArray(rows) ? rows : [])
    .map((row) => ({
      id: row.id,
      title: row.title,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }))
    .sort((a, b) => {
      const pa = AUCTION_STATUS_PRIORITY[String(a.status || 'SETUP').toUpperCase()] ?? 4;
      const pb = AUCTION_STATUS_PRIORITY[String(b.status || 'SETUP').toUpperCase()] ?? 4;
      if (pa !== pb) return pa - pb;
      const ta = new Date(a.updatedAt || a.createdAt || 0).getTime() || 0;
      const tb = new Date(b.updatedAt || b.createdAt || 0).getTime() || 0;
      return tb - ta;
    });
}

async function persistAuction(auction, supabaseKey, columns = null) {
  const updatedAt = new Date().toISOString();
  auction.updated_at = updatedAt;

  const fullPatch = {
    title: auction.title,
    status: auction.status,
    management_pass_hash: auction.management_pass_hash,
    config: auction.config,
    teams: auction.teams,
    players: auction.players,
    live_state: auction.live_state,
    updated_at: updatedAt
  };
  let patchBody = fullPatch;
  if (Array.isArray(columns) && columns.length > 0) {
    patchBody = { updated_at: updatedAt };
    for (const col of columns) {
      if (Object.prototype.hasOwnProperty.call(fullPatch, col)) {
        patchBody[col] = fullPatch[col];
      }
    }
  }

  const res = await fetch(`${SUPABASE_URL}/rest/v1/auctions?id=eq.${encodeURIComponent(auction.id)}`, {
    method: 'PATCH',
    headers: {
      apikey: supabaseKey,
      Authorization: `Bearer ${supabaseKey}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal'
    },
    body: JSON.stringify(patchBody)
  });
  if (!res.ok) {
    const errTxt = await res.text().catch(() => '');
    throw new Error(`Database update failed (${res.status}): ${errTxt.slice(0, 120)}`);
  }
  return auction;
}

async function broadcastAuctionEvent(auction, eventType, supabaseKey) {
  if (!auction || !auction.id || !supabaseKey) return;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 800) : null;
  try {
    const payload = buildRealtimeBroadcastPayload(auction, eventType);
    await fetch(`${SUPABASE_URL}/realtime/v1/api/broadcast`, {
      method: 'POST',
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        messages: [
          {
            topic: `auction:${auction.id}`,
            event: 'auction_sync',
            payload
          }
        ]
      }),
      ...(controller ? { signal: controller.signal } : {})
    });
  } catch (e) {
    // Non-blocking best-effort broadcast; client fallback polling catches up cleanly
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function parseFlexibleNonNegInt(raw, allowNull = false) {
  if (raw === null || raw === undefined) return allowNull ? null : 0;
  const cleaned = String(raw).replace(/[,\s]/g, '');
  if (!cleaned) return allowNull ? null : 0;
  const num = Math.floor(Number(cleaned));
  if (Number.isFinite(num) && num >= 0) return num;
  return allowNull ? null : 0;
}

function parseCsvRows(rawText) {
  const input = String(rawText || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      if (!cell.trim()) {
        cell = '';
        inQuotes = true;
      } else {
        cell += ch;
      }
    } else if (ch === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') i++;
      row.push(cell.trim());
      if (row.some(Boolean)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  row.push(cell.trim());
  if (row.some(Boolean)) rows.push(row);
  return rows;
}

const CSV_HEADER_ALIASES = {
  name: 'name',
  player: 'name',
  playername: 'name',
  ign: 'name',
  uid: 'uid',
  ingameuid: 'uid',
  playerid: 'uid',
  id: 'uid',
  gameid: 'uid',
  role: 'role',
  playerrole: 'role',
  position: 'role',
  activeskill: 'activeSkill',
  skill: 'activeSkill',
  character: 'activeSkill',
  characterskill: 'activeSkill',
  loadout: 'loadout',
  loadoutitem: 'loadout',
  item: 'loadout',
  custombaseprice: 'customBasePrice',
  baseprice: 'customBasePrice',
  custombase: 'customBasePrice',
  base: 'customBasePrice',
  prevteam: 'previousTeamRef',
  previousteam: 'previousTeamRef',
  previousteamname: 'previousTeamRef',
  prevfranchise: 'previousTeamRef',
  previousfranchise: 'previousTeamRef',
  rtmteam: 'previousTeamRef',
  team: 'previousTeamRef',
  prevteamtag: 'previousTeamTag',
  previousteamtag: 'previousTeamTag',
  prevprice: 'previousPrice',
  previousprice: 'previousPrice',
  prevseasonprice: 'previousPrice',
  previousseasonprice: 'previousPrice',
  finalprice: 'previousPrice',
  photourl: 'photoUrl',
  photo: 'photoUrl',
  avatar: 'photoUrl'
};

function normalizeCsvHeaderKey(cell) {
  const k = String(cell || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return CSV_HEADER_ALIASES[k] || null;
}

function parseBulkPlayersText(rawText) {
  const trimmed = String(rawText || '').replace(/^\uFEFF/, '').trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const data = JSON.parse(trimmed);
      const arr = Array.isArray(data) ? data : Array.isArray(data?.players) ? data.players : [];
      return arr
        .filter((item) => item && typeof item === 'object')
        .map((item) => ({
          name: sanitizeText(item.name || item.playerName || '', 50),
          uid: sanitizeText(item.uid || item.id || '', 32),
          role: sanitizeText(item.role || 'Flex', 32) || 'Flex',
          activeSkill: sanitizeText(item.activeSkill || item.skill || '', 40),
          loadout: sanitizeText(item.loadout || '', 40),
          customBasePrice: parseFlexibleNonNegInt(item.customBasePrice ?? item.basePrice, true),
          previousTeamId: sanitizeText(item.previousTeamId || '', 64),
          previousTeamRef: sanitizeText(item.previousTeamRef || item.previousTeamName || item.prevTeam || '', 50),
          previousTeamName: sanitizeText(item.previousTeamName || item.prevTeam || '', 50),
          previousTeamTag: sanitizeText(item.previousTeamTag || item.prevTeamTag || '', 16),
          previousPrice: parseFlexibleNonNegInt(item.previousPrice ?? item.prevPrice, false),
          photoUrl: typeof item.photoUrl === 'string' ? item.photoUrl : ''
        }))
        .filter((item) => Boolean(item.name));
    } catch (e) {
      return [];
    }
  }

  const rows = parseCsvRows(trimmed);
  if (rows.length === 0) return [];

  const firstMapped = rows[0].map(normalizeCsvHeaderKey);
  const hasNameCol = firstMapped.includes('name');
  const recognizedCount = firstMapped.filter(Boolean).length;
  const isHeaderRow = hasNameCol && (recognizedCount >= 2 || rows[0].length === 1);
  const dataRows = isHeaderRow ? rows.slice(1) : rows;
  const posKeys = ['name', 'uid', 'role', 'activeSkill', 'loadout', 'customBasePrice', 'previousTeamRef', 'previousPrice', 'photoUrl'];

  const parsed = [];
  for (const cols of dataRows) {
    const raw = {};
    if (isHeaderRow) {
      firstMapped.forEach((key, idx) => {
        if (!key) return;
        if (raw[key] === undefined || raw[key] === '') {
          raw[key] = cols[idx] ?? '';
        }
      });
    } else {
      posKeys.forEach((key, idx) => {
        if (cols[idx] !== undefined) raw[key] = cols[idx];
      });
    }

    const name = sanitizeText(raw.name, 50);
    if (!name || name.toLowerCase() === 'name') continue;

    parsed.push({
      name,
      uid: sanitizeText(raw.uid || '', 32),
      role: sanitizeText(raw.role || 'Flex', 32) || 'Flex',
      activeSkill: sanitizeText(raw.activeSkill || '', 40),
      loadout: sanitizeText(raw.loadout || '', 40),
      customBasePrice: parseFlexibleNonNegInt(raw.customBasePrice, true),
      previousTeamRef: sanitizeText(raw.previousTeamRef || '', 50),
      previousTeamTag: sanitizeText(raw.previousTeamTag || '', 16),
      previousPrice: parseFlexibleNonNegInt(raw.previousPrice, false),
      photoUrl: typeof raw.photoUrl === 'string' ? raw.photoUrl : ''
    });
  }
  return parsed;
}

function buildClientSerializeOpts(req, body) {
  if (req.method === 'GET') {
    return {
      includeMedia: req.query?.media !== '0',
      curPhotoHash: sanitizeText(req.query?.curPhotoHash || '', 32)
    };
  }
  const lite = body?.liteResponse === true || body?.liteResponse === '1';
  return {
    includeMedia: !lite,
    curPhotoHash: sanitizeText(body?.curPhotoHash || '', 32)
  };
}

export default async function handler(req, res) {
  applySecurityHeaders(res);
  applyCors(req, res, 'GET,POST,OPTIONS', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (!verifyCsrfOrigin(req)) {
    return res.status(403).json({ error: 'Cross-site request blocked.' });
  }

  const supabaseKey = getSupabaseServiceKey();
  const realtimeCfg = { url: SUPABASE_URL, apikey: SUPABASE_ANON_KEY };

  try {
    if (req.method === 'GET') {
      const requestedId = sanitizeText(req.query?.id || '', 64);
      const preferredPortal = sanitizeText(req.query?.portal || '', 16).toLowerCase();
      const listMode = req.query?.list === '1';
      const serializeOpts = buildClientSerializeOpts(req, null);

      if (requestedId && req.query?.photoFor) {
        const pid = sanitizeText(req.query.photoFor, 64);
        const row = await fetchAuctionPlayersForPhoto(requestedId, supabaseKey);
        if (!row) {
          return res.status(404).json({ error: 'Auction not found.' });
        }
        const ctx = getAuctionAuthContext(req, row.id, preferredPortal);
        const target = (Array.isArray(row.players) ? row.players : []).find((p) => p.id === pid);
        if (!target) {
          return res.status(404).json({ error: 'Player not found.' });
        }
        if (ctx.role === 'audience' && target.status === 'POOL') {
          return res.status(403).json({ error: 'Player photo hidden until presented to bidding table.' });
        }
        const photoUrl = typeof target.photoUrl === 'string' ? target.photoUrl : '';
        return res.status(200).json({
          playerId: target.id,
          photoUrl,
          photoHash: fastMediaHash(photoUrl)
        });
      }

      if (requestedId && req.query?.since && req.query?.lite === '1') {
        const since = sanitizeText(req.query.since, 64);
        const meta = await fetchAuctionMeta(requestedId, supabaseKey);
        if (!meta) {
          return res.status(404).json({ error: 'Auction not found.' });
        }
        const mLive = meta.live_state || {};
        const timerExpired =
          mLive.phase === 'BIDDING' &&
          mLive.roundEndsAt &&
          Date.now() >= new Date(mLive.roundEndsAt).getTime();
        if (meta.updated_at && meta.updated_at === since && !timerExpired) {
          return res.status(200).json({
            unchanged: true,
            updatedAt: meta.updated_at,
            serverNow: Date.now()
          });
        }
      }

      if (listMode || !requestedId) {
        const summaries = await listAuctionsSummary(supabaseKey);
        const authCheck = getAuctionAuthContext(req, requestedId, preferredPortal);

        if (listMode && !requestedId) {
          return res.status(200).json({
            auctions: summaries,
            realtime: realtimeCfg,
            viewerRole: authCheck.role,
            hasMasterEnvPassword: Boolean(process.env.AUCTION_ADMIN_PASSWORD)
          });
        }

        const targetId = requestedId || summaries[0]?.id;
        if (!targetId) {
          return res.status(200).json({
            auction: null,
            auctions: [],
            realtime: realtimeCfg,
            viewerRole: authCheck.role,
            hasMasterEnvPassword: Boolean(process.env.AUCTION_ADMIN_PASSWORD)
          });
        }

        let auction = await fetchAuctionById(targetId, supabaseKey);
        if (!auction) {
          return res.status(404).json({ error: 'Auction not found.' });
        }
        const resolved = resolveTimerIfElapsed(auction, Date.now());
        if (resolved.changed) {
          auction = await persistAuction(resolved.auction, supabaseKey, ['status', 'teams', 'players', 'live_state']);
          await broadcastAuctionEvent(auction, 'lot', supabaseKey);
        }
        const ctx = getAuctionAuthContext(req, auction.id, preferredPortal);
        return res.status(200).json({
          auction: sanitizeAuctionForClient(auction, ctx, serializeOpts),
          auctions: summaries,
          realtime: realtimeCfg,
          hasMasterEnvPassword: Boolean(process.env.AUCTION_ADMIN_PASSWORD)
        });
      }

      let auction = await fetchAuctionById(requestedId, supabaseKey);
      if (!auction) {
        return res.status(404).json({ error: 'Auction not found.' });
      }
      const resolved = resolveTimerIfElapsed(auction, Date.now());
      if (resolved.changed) {
        auction = await persistAuction(resolved.auction, supabaseKey, ['status', 'teams', 'players', 'live_state']);
        await broadcastAuctionEvent(auction, 'lot', supabaseKey);
      }
      const ctx = getAuctionAuthContext(req, auction.id, preferredPortal);
      const isMgmtViewer = preferredPortal === 'management' || ctx.role === 'management';
      const includeList = req.query?.includeList === '1' || req.query?.lite !== '1';
      const summaries = isMgmtViewer && includeList
        ? await listAuctionsSummary(supabaseKey)
        : [{ id: auction.id, title: auction.title, status: auction.status, updatedAt: auction.updated_at }];
      return res.status(200).json({
        auction: sanitizeAuctionForClient(auction, ctx, serializeOpts),
        ...(includeList || !isMgmtViewer ? { auctions: summaries } : {}),
        realtime: realtimeCfg,
        hasMasterEnvPassword: Boolean(process.env.AUCTION_ADMIN_PASSWORD)
      });
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed.' });
    }

    if (!getSigningSecret()) {
      return res.status(503).json({ error: 'Server cryptographic signing key is not configured.' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const action = sanitizeText(body.action || req.query?.action || '', 40);
    const preferredPortal = sanitizeText(body.portal || req.query?.portal || '', 16).toLowerCase();
    const isSecure = isHttpsRequest(req);
    const ipHash = hashIdentifier(getClientIp(req));

    // 1. Logout Auction Role (scoped per portal when scope is provided)
    if (action === 'logout-role') {
      const scope = sanitizeText(body.scope || preferredPortal || '', 16).toLowerCase();
      if (scope === 'owner') {
        appendCookie(res, buildCookie('vtx_auc_owner', '', 0, isSecure, '/'));
      } else if (scope === 'management') {
        appendCookie(res, buildCookie('vtx_auc_mgmt', '', 0, isSecure, '/'));
      } else {
        appendCookie(res, buildCookie('vtx_auc_mgmt', '', 0, isSecure, '/'));
        appendCookie(res, buildCookie('vtx_auc_owner', '', 0, isSecure, '/'));
      }
      return res.status(200).json({ success: true, viewerRole: 'audience', claimedTeamId: null });
    }

    // 2. Unlock Management Role (Master env password or Auction-specific Management password)
    if (action === 'unlock-management') {
      if (!checkPasswordRateLimit(ipHash, false)) {
        return res.status(429).json({ error: 'Too many failed password attempts. Please wait 15 minutes.' });
      }

      const password = String(body.password || '');
      const auctionId = sanitizeText(body.auctionId || '', 64);
      if (!password) {
        return res.status(400).json({ error: 'Management password is required.' });
      }

      const masterPass = String(process.env.AUCTION_ADMIN_PASSWORD || '').trim();
      if (masterPass && (safeEqual(password, masterPass) || safeEqual(password.trim(), masterPass))) {
        const token = signToken({ purpose: 'auction_mgmt', auctionId: '*' }, 60 * 60 * 12);
        appendCookie(res, buildCookie('vtx_auc_mgmt', token, 60 * 60 * 12, isSecure, '/'));
        return res.status(200).json({ success: true, viewerRole: 'management', scope: '*' });
      }

      if (auctionId) {
        const auction = await fetchAuctionById(auctionId, supabaseKey);
        if (auction && verifyAuctionSecret(password, auction.management_pass_hash)) {
          const token = signToken({ purpose: 'auction_mgmt', auctionId: auction.id }, 60 * 60 * 12);
          appendCookie(res, buildCookie('vtx_auc_mgmt', token, 60 * 60 * 12, isSecure, '/'));
          return res.status(200).json({
            success: true,
            viewerRole: 'management',
            scope: auction.id,
            auction: sanitizeAuctionForClient(auction, { role: 'management', claimedTeamId: null })
          });
        }
      }

      checkPasswordRateLimit(ipHash, true);
      return res.status(401).json({ error: 'Invalid Management password.' });
    }

    // 3. Create New Auction (Management-protected)
    if (action === 'create-auction') {
      const ctx = getAuctionAuthContext(req, '*', preferredPortal);
      const masterPass = String(process.env.AUCTION_ADMIN_PASSWORD || '').trim();
      const suppliedMgmtPass = String(body.managementPassword || body.adminPassword || '');

      let isAuthorizedMgmt = ctx.role === 'management';
      if (!isAuthorizedMgmt && masterPass) {
        if (suppliedMgmtPass && (safeEqual(suppliedMgmtPass, masterPass) || safeEqual(suppliedMgmtPass.trim(), masterPass))) {
          isAuthorizedMgmt = true;
        } else {
          checkPasswordRateLimit(ipHash, true);
          return res.status(403).json({
            error: 'Enter the exact AUCTION_ADMIN_PASSWORD configured in Vercel (or unlock Management first) to create an auction.'
          });
        }
      }

      if (!suppliedMgmtPass && !isAuthorizedMgmt) {
        return res.status(400).json({ error: 'Please set a Management Password (min 6 characters) to protect this auction.' });
      }
      if (!masterPass && suppliedMgmtPass.length < 6) {
        return res.status(400).json({ error: 'Management Password must be at least 6 characters.' });
      }

      const title = sanitizeText(body.title, 80);
      if (!title || title.length < 3) {
        return res.status(400).json({ error: 'Auction title must be at least 3 characters.' });
      }

      const useCplPreset = Boolean(body.useCplPreset);
      const baseConfig = useCplPreset ? CPL_PRESET_CONFIG : body.config || {};
      const config = normalizeConfig(baseConfig);
      const rawId = 'auc_' + crypto.randomBytes(5).toString('hex');
      const passToHash = suppliedMgmtPass || masterPass || crypto.randomBytes(16).toString('hex');

      const record = {
        id: rawId,
        title,
        status: 'SETUP',
        management_pass_hash: hashAuctionSecret(passToHash),
        config,
        teams: [],
        players: [],
        live_state: createDefaultLiveState()
      };

      const insRes = await fetch(`${SUPABASE_URL}/rest/v1/auctions`, {
        method: 'POST',
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`,
          'Content-Type': 'application/json',
          Prefer: 'return=representation'
        },
        body: JSON.stringify(record)
      });

      if (!insRes.ok) {
        const errTxt = await insRes.text().catch(() => '');
        return res.status(502).json({ error: `Failed to create auction: ${errTxt.slice(0, 140)}` });
      }

      const inserted = await insRes.json();
      const created = Array.isArray(inserted) && inserted.length > 0 ? inserted[0] : record;

      const mgmtScope = masterPass && isAuthorizedMgmt ? '*' : created.id;
      const mgmtToken = signToken({ purpose: 'auction_mgmt', auctionId: mgmtScope }, 60 * 60 * 12);
      appendCookie(res, buildCookie('vtx_auc_mgmt', mgmtToken, 60 * 60 * 12, isSecure, '/'));

      return res.status(201).json({
        success: true,
        auction: sanitizeAuctionForClient(created, { role: 'management', claimedTeamId: null })
      });
    }

    // All remaining actions operate on a specific auctionId
    const auctionId = sanitizeText(body.auctionId || req.query?.id || '', 64);
    if (!auctionId) {
      return res.status(400).json({ error: 'Missing auctionId.' });
    }

    let auction = await fetchAuctionById(auctionId, supabaseKey);
    if (!auction) {
      return res.status(404).json({ error: 'Auction not found.' });
    }

    // Auto-settle timer before validating subsequent live actions
    const timerCheck = resolveTimerIfElapsed(auction, Date.now());
    if (timerCheck.changed) {
      auction = timerCheck.auction;
    }

    // 4. Owner Claim Team via Team Password (e.g. Team Dhurandhar)
    if (action === 'unlock-owner') {
      if (!checkPasswordRateLimit(ipHash, false)) {
        return res.status(429).json({ error: 'Too many failed password attempts. Please wait 15 minutes.' });
      }

      const teamId = sanitizeText(body.teamId || '', 64);
      const teamName = sanitizeText(body.teamName || '', 64).toLowerCase();
      const password = String(body.password || '');

      const teams = Array.isArray(auction.teams) ? auction.teams : [];
      const team = teams.find(
        (t) => (teamId && t.id === teamId) || (teamName && String(t.name || '').toLowerCase() === teamName)
      );

      if (!team) {
        return res.status(404).json({ error: 'Franchise not found in this auction.' });
      }
      if (!team.ownerPassHash) {
        return res.status(400).json({ error: `Management has not assigned an Owner Password for ${team.name} yet.` });
      }
      if (!verifyAuctionSecret(password, team.ownerPassHash)) {
        checkPasswordRateLimit(ipHash, true);
        return res.status(401).json({ error: `Incorrect owner password for ${team.name}.` });
      }

      // Clear any active mgmt cookie ONLY if caller explicitly asks to clear management session
      if (body.clearMgmt === true) {
        appendCookie(res, buildCookie('vtx_auc_mgmt', '', 0, isSecure, '/'));
      }
      const ownerToken = signToken({ purpose: 'auction_owner', auctionId: auction.id, teamId: team.id }, 60 * 60 * 12);
      appendCookie(res, buildCookie('vtx_auc_owner', ownerToken, 60 * 60 * 12, isSecure, '/'));

      if (timerCheck.changed) {
        auction = await persistAuction(auction, supabaseKey, ['live_state', 'players', 'teams', 'status']);
        await broadcastAuctionEvent(auction, 'lot', supabaseKey);
      }

      return res.status(200).json({
        success: true,
        viewerRole: 'owner',
        claimedTeamId: team.id,
        claimedTeamName: team.name,
        auction: sanitizeAuctionForClient(
          auction,
          { role: 'owner', claimedTeamId: team.id },
          buildClientSerializeOpts(req, body)
        )
      });
    }

    const ctx = getAuctionAuthContext(req, auction.id, preferredPortal);
    const postSerializeOpts = buildClientSerializeOpts(req, body);

    // 5. Place Live Bid (Claimed Owner OR Management override)
    if (action === 'place-bid') {
      let actingTeamId = null;
      if (ctx.role === 'owner') {
        actingTeamId = ctx.claimedTeamId;
      } else if (ctx.role === 'management') {
        actingTeamId = sanitizeText(body.teamId || '', 64);
      } else {
        return res.status(403).json({ error: 'Audience visitors cannot bid. Unlock a Team with its Owner Password first.' });
      }

      if (!actingTeamId) {
        return res.status(400).json({ error: 'Select a franchise to place a bid.' });
      }

      const rawCustomAmount = body.customAmount !== undefined ? body.customAmount : body.amount;
      const bidResult = placeTeamBid(auction, actingTeamId, Date.now(), rawCustomAmount);
      if (!bidResult.ok) {
        if (bidResult.settled || timerCheck.changed) {
          auction = await persistAuction(auction, supabaseKey, ['status', 'teams', 'players', 'live_state']);
          await broadcastAuctionEvent(auction, 'lot', supabaseKey);
        }
        return res.status(bidResult.status || 400).json({
          error: bidResult.error,
          auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts)
        });
      }

      const cols = timerCheck.changed ? ['status', 'teams', 'players', 'live_state'] : ['live_state', 'status'];
      auction = await persistAuction(auction, supabaseKey, cols);
      await broadcastAuctionEvent(auction, 'bid', supabaseKey);
      return res.status(200).json({
        success: true,
        amount: bidResult.amount,
        auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts)
      });
    }

    // 6. 2-Step RTM Decision:
    //    Step 1 (RTM_PENDING): ONLY RTM Franchise (or Management) uses RTM card with custom amount >= currentBid OR Declines
    //    Step 2 (RTM_FINAL): ONLY Winning Buyer (or Management) chooses YES (keep player at custom amount) or NO (RTM franchise wins player)
    if (action === 'rtm-decision') {
      const live = auction.live_state || createDefaultLiveState();
      if (live.phase !== 'RTM_PENDING' && live.phase !== 'RTM_FINAL' && live.phase !== 'RTM_COUNTER') {
        return res.status(400).json({ error: 'No active RTM prompt right now.' });
      }

      const config = normalizeConfig(auction.config);
      const teams = auction.teams || [];
      const players = auction.players || [];
      const rtmTeam = teams.find((t) => t.id === live.rtmTeamId);
      const rtmMetrics = rtmTeam ? computeTeamMetrics(rtmTeam, players, config, live.roundType) : null;
      const bidderTeam = teams.find((t) => t.id === live.highestTeamId);
      const bidderMetrics = bidderTeam ? computeTeamMetrics(bidderTeam, players, config, live.roundType) : null;
      const decision = String(body.decision || '').toUpperCase();

      if (live.phase === 'RTM_PENDING') {
        const isAllowed = ctx.role === 'management' || (ctx.role === 'owner' && ctx.claimedTeamId === live.rtmTeamId);
        if (!isAllowed) {
          return res.status(403).json({
            error: `Only ${live.rtmTeamName || 'the RTM franchise'} owner or Management can use or decline RTM.`
          });
        }

        if (decision === 'DECLINE') {
          finalizePlayerSale(auction, live.highestTeamId, live.currentBid, false, Date.now());
          auction = await persistAuction(auction, supabaseKey, ['status', 'teams', 'players', 'live_state']);
          await broadcastAuctionEvent(auction, 'rtm', supabaseKey);
          return res.status(200).json({ success: true, auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts) });
        }

        if (decision === 'EXERCISE' || decision === 'MATCH' || decision === 'OFFER') {
          if (!rtmTeam || !rtmMetrics || rtmMetrics.rtmCardsRemaining <= 0 || rtmMetrics.openSlots <= 0 || rtmMetrics.purseRemaining <= 0) {
            return res.status(400).json({ error: 'RTM team no longer has an eligible RTM Card, open slot, or purse to exercise RTM.' });
          }

          const prevBid = Number(live.currentBid);
          const hasCustom =
            body.customAmount !== undefined || body.counterAmount !== undefined || body.amount !== undefined;
          let offerAmount = prevBid;
          if (hasCustom) {
            const rawVal =
              body.customAmount !== undefined
                ? body.customAmount
                : body.counterAmount !== undefined
                  ? body.counterAmount
                  : body.amount;
            if (rawVal === '' || rawVal === null) {
              return res.status(400).json({ error: 'Enter a valid RTM custom amount.' });
            }
            offerAmount = Math.floor(Number(rawVal));
            if (!Number.isFinite(offerAmount)) {
              return res.status(400).json({ error: 'Enter a valid RTM custom amount.' });
            }
          }

          if (offerAmount < prevBid) {
            return res.status(400).json({
              error: `RTM custom amount must be at least ${prevBid.toLocaleString()} PTS.`
            });
          }
          if (offerAmount > rtmMetrics.maxPermittedBid) {
            return res.status(400).json({
              error: `RTM custom amount exceeds ${live.rtmTeamName}'s max permitted bid (${rtmMetrics.maxPermittedBid.toLocaleString()} PTS).`
            });
          }

          live.currentBid = offerAmount;
          live.bidHistory = [
            {
              teamId: rtmTeam.id,
              teamName: rtmTeam.name,
              teamTag: rtmTeam.tag || rtmTeam.name.slice(0, 4).toUpperCase(),
              teamColor: rtmTeam.color || '#f59e0b',
              amount: offerAmount,
              note: 'RTM OFFER',
              at: new Date().toISOString()
            },
            ...(Array.isArray(live.bidHistory) ? live.bidHistory.slice(0, 29) : [])
          ];

          if (!bidderMetrics || bidderMetrics.openSlots <= 0 || bidderMetrics.maxPermittedBid < offerAmount) {
            finalizePlayerSale(auction, live.rtmTeamId, offerAmount, true, Date.now());
            auction = await persistAuction(auction, supabaseKey, ['status', 'teams', 'players', 'live_state']);
            await broadcastAuctionEvent(auction, 'rtm', supabaseKey);
            return res.status(200).json({ success: true, auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts) });
          }

          const currentPlayer = players.find((p) => p.id === live.currentPlayerId);
          live.phase = 'RTM_FINAL';
          live.lastEventMsg = `${live.rtmTeamName} used RTM with ${offerAmount.toLocaleString()} PTS on ${currentPlayer?.name || 'player'}! Waiting for ${live.highestTeamName} to choose YES (keep at ${offerAmount.toLocaleString()} PTS) or NO (${live.rtmTeamName} gets player via RTM).`;
          auction.live_state = live;
          auction = await persistAuction(auction, supabaseKey, ['live_state']);
          await broadcastAuctionEvent(auction, 'rtm', supabaseKey);
          return res.status(200).json({ success: true, auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts) });
        }

        return res.status(400).json({ error: 'Invalid RTM decision.' });
      }

      // Step 2: RTM_FINAL (or legacy RTM_COUNTER) -> ONLY Winning Buyer (live.highestTeamId) OR Management answers YES / NO
      const isAllowedBuyer =
        ctx.role === 'management' || (ctx.role === 'owner' && ctx.claimedTeamId === live.highestTeamId);
      if (!isAllowedBuyer) {
        return res.status(403).json({
          error: `Only ${live.highestTeamName || 'the winning bidder'} owner or Management can respond YES or NO to this RTM offer.`
        });
      }

      if (decision === 'YES' || decision === 'KEEP' || decision === 'ACCEPT') {
        if (!bidderMetrics || bidderMetrics.openSlots <= 0 || bidderMetrics.maxPermittedBid < Number(live.currentBid)) {
          return res.status(400).json({
            error: `${live.highestTeamName || 'Winning bidder'} lacks sufficient max permitted bid or open slot to keep this player at ${Number(live.currentBid).toLocaleString()} PTS.`
          });
        }
        finalizePlayerSale(auction, live.highestTeamId, live.currentBid, false, Date.now());
        auction = await persistAuction(auction, supabaseKey, ['status', 'teams', 'players', 'live_state']);
        await broadcastAuctionEvent(auction, 'rtm', supabaseKey);
        return res.status(200).json({ success: true, auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts) });
      }

      if (decision === 'NO' || decision === 'DECLINE' || decision === 'PASS') {
        if (!rtmMetrics || rtmMetrics.rtmCardsRemaining <= 0 || rtmMetrics.openSlots <= 0 || rtmMetrics.maxPermittedBid < Number(live.currentBid)) {
          return res.status(400).json({ error: 'RTM team lacks sufficient max permitted bid, slot, or RTM Card.' });
        }
        finalizePlayerSale(auction, live.rtmTeamId, live.currentBid, true, Date.now());
        auction = await persistAuction(auction, supabaseKey, ['status', 'teams', 'players', 'live_state']);
        await broadcastAuctionEvent(auction, 'rtm', supabaseKey);
        return res.status(200).json({ success: true, auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts) });
      }

      return res.status(400).json({ error: 'Invalid RTM buyer decision. Use YES or NO.' });
    }

    // 7. Deprecated legacy RTM counter-bid endpoint
    if (action === 'rtm-counter-bid') {
      return res.status(400).json({
        error: 'RTM counter-bid is deprecated — RTM team enters the custom amount in RTM_PENDING and the winning bidder responds YES/NO in RTM_FINAL.'
      });
    }

    // 7b. Live Broadcast Emoji Reactions (Allowed for Audience, Owners & Management)
    if (action === 'send-reaction') {
      const ALLOWED_REACTIONS = ['🔥', '🔨', '💎', '👏', '⚡', '😱'];
      const emoji = String(body.emoji || '').trim();
      if (!ALLOWED_REACTIONS.includes(emoji)) {
        return res.status(400).json({ error: 'Unsupported reaction emoji.' });
      }
      const live = auction.live_state || createDefaultLiveState();
      const nowMs = Date.now();
      const recent = (Array.isArray(live.reactions) ? live.reactions : []).filter(
        (r) => r && nowMs - Number(r.ts || 0) < 15000
      );
      recent.push({
        id: 'rx_' + crypto.randomBytes(4).toString('hex'),
        emoji,
        role: ctx.role || 'audience',
        ts: nowMs
      });
      live.reactions = recent.slice(-16);
      auction.live_state = live;
      auction = await persistAuction(auction, supabaseKey, ['live_state']);
      await broadcastAuctionEvent(auction, 'reaction', supabaseKey);
      return res.status(200).json({ success: true, auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts) });
    }

    // 7b2. Live Broadcast Text Chat (Visitors, Owners & Management — stored in live_state JSONB)
    if (action === 'send-chat') {
      const ipHash = hashIdentifier(getClientIp(req));
      if (!checkChatRateLimit(ipHash)) {
        return res.status(429).json({ error: 'You are sending messages too fast. Please wait a few seconds.' });
      }
      const text = sanitizeText(body.message ?? body.text ?? '', 220);
      if (!text) {
        return res.status(400).json({ error: 'Message cannot be empty.' });
      }
      const identity = resolveParticipantIdentity(ctx, auction, body.displayName);
      const live = auction.live_state || createDefaultLiveState();
      const prevMsgs = Array.isArray(live.chatMessages) ? live.chatMessages : [];
      const msg = {
        id: 'msg_' + crypto.randomBytes(5).toString('hex'),
        displayName: identity.displayName,
        role: identity.role,
        teamName: identity.teamName,
        teamTag: identity.teamTag,
        teamColor: identity.teamColor,
        text,
        at: new Date().toISOString()
      };
      live.chatMessages = [...prevMsgs, msg].slice(-80);
      auction.live_state = live;
      auction = await persistAuction(auction, supabaseKey, ['live_state']);
      await broadcastAuctionEvent(auction, 'chat', supabaseKey);
      return res.status(200).json({ success: true, message: msg, auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts) });
    }

    // 7c. Join Live Voice Chat Room (Visitors, Owners & Management)
    if (action === 'voice-join') {
      const peerId = String(body.peerId || '').trim();
      if (!PEER_ID_RE.test(peerId)) {
        return res.status(400).json({ error: 'Invalid voice peer ID.' });
      }
      const identity = resolveVoiceIdentity(ctx, auction, body.displayName);
      const muted = Boolean(body.muted);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      const peersRes = await fetch(
        `${SUPABASE_URL}/rest/v1/auction_voice_peers?auction_id=eq.${encodeURIComponent(auction.id)}&select=*`,
        {
          headers: {
            apikey: supabaseKey,
            Authorization: `Bearer ${supabaseKey}`
          }
        }
      );
      if (await checkVoiceTableError(peersRes, res)) return;
      const existingPeers = await peersRes.json().catch(() => []);
      const activePeers = (Array.isArray(existingPeers) ? existingPeers : []).filter(
        (p) => p && nowMs - new Date(p.last_seen).getTime() < VOICE_PEER_TTL_MS
      );

      if (activePeers.length >= VOICE_MAX_PEERS && !activePeers.some((p) => p.peer_id === peerId)) {
        return res.status(429).json({ error: `Voice room is full (max ${VOICE_MAX_PEERS} active participants).` });
      }

      const row = {
        peer_id: peerId,
        auction_id: auction.id,
        display_name: identity.displayName,
        role: identity.role,
        team_name: identity.teamName,
        muted,
        last_seen: nowIso
      };

      const upsertRes = await fetch(
        `${SUPABASE_URL}/rest/v1/auction_voice_peers?on_conflict=peer_id`,
        {
          method: 'POST',
          headers: {
            apikey: supabaseKey,
            Authorization: `Bearer ${supabaseKey}`,
            'Content-Type': 'application/json',
            Prefer: 'resolution=merge-duplicates,return=representation'
          },
          body: JSON.stringify(row)
        }
      );
      if (await checkVoiceTableError(upsertRes, res)) return;

      const updatedPeers = [...activePeers.filter((p) => p.peer_id !== peerId), row];
      return res.status(200).json({ success: true, self: row, peers: updatedPeers });
    }

    // 7d. Sync Voice Room Peers & Pending WebRTC Signals (Offer/Answer)
    if (action === 'voice-sync') {
      const peerId = String(body.peerId || '').trim();
      const hasPeer = Boolean(peerId && PEER_ID_RE.test(peerId));
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      let kicked = false;

      if (hasPeer) {
        const patchBody = { last_seen: nowIso };
        if (body.muted !== undefined) patchBody.muted = Boolean(body.muted);
        const hbRes = await fetch(
          `${SUPABASE_URL}/rest/v1/auction_voice_peers?peer_id=eq.${encodeURIComponent(peerId)}&auction_id=eq.${encodeURIComponent(auction.id)}`,
          {
            method: 'PATCH',
            headers: {
              apikey: supabaseKey,
              Authorization: `Bearer ${supabaseKey}`,
              'Content-Type': 'application/json',
              Prefer: 'return=representation'
            },
            body: JSON.stringify(patchBody)
          }
        );
        if (await checkVoiceTableError(hbRes, res)) return;
        const hbRows = await hbRes.json().catch(() => []);
        if (!Array.isArray(hbRows) || hbRows.length === 0) {
          kicked = true;
        }
      }

      const peersRes = await fetch(
        `${SUPABASE_URL}/rest/v1/auction_voice_peers?auction_id=eq.${encodeURIComponent(auction.id)}&select=*`,
        {
          headers: {
            apikey: supabaseKey,
            Authorization: `Bearer ${supabaseKey}`
          }
        }
      );
      if (await checkVoiceTableError(peersRes, res)) return;
      const allPeers = await peersRes.json().catch(() => []);
      const activePeers = (Array.isArray(allPeers) ? allPeers : []).filter(
        (p) => p && nowMs - new Date(p.last_seen).getTime() < VOICE_PEER_TTL_MS
      );

      let deliveredSignals = [];
      if (hasPeer && !kicked) {
        const sigRes = await fetch(
          `${SUPABASE_URL}/rest/v1/auction_voice_signals?auction_id=eq.${encodeURIComponent(auction.id)}&to_peer=eq.${encodeURIComponent(peerId)}&select=*`,
          {
            headers: {
              apikey: supabaseKey,
              Authorization: `Bearer ${supabaseKey}`
            }
          }
        );
        if (await checkVoiceTableError(sigRes, res)) return;
        const rawSignals = await sigRes.json().catch(() => []);
        if (Array.isArray(rawSignals) && rawSignals.length > 0) {
          deliveredSignals = rawSignals.filter(
            (s) => !s.created_at || nowMs - new Date(s.created_at).getTime() < 45000
          );
          await fetch(
            `${SUPABASE_URL}/rest/v1/auction_voice_signals?auction_id=eq.${encodeURIComponent(auction.id)}&to_peer=eq.${encodeURIComponent(peerId)}`,
            {
              method: 'DELETE',
              headers: {
                apikey: supabaseKey,
                Authorization: `Bearer ${supabaseKey}`
              }
            }
          ).catch(() => {});
        }
      }

      return res.status(200).json({
        success: true,
        kicked,
        peers: activePeers,
        signals: deliveredSignals
      });
    }

    // 7e. Send WebRTC SDP Signal (Offer / Answer) to Remote Peer
    if (action === 'voice-signal') {
      const fromPeer = String(body.peerId || '').trim();
      const toPeer = String(body.toPeer || '').trim();
      const signalType = String(body.signalType || '').trim();
      const payload = body.payload;

      if (!PEER_ID_RE.test(fromPeer) || !PEER_ID_RE.test(toPeer) || fromPeer === toPeer) {
        return res.status(400).json({ error: 'Invalid voice peer identifiers.' });
      }
      if (signalType !== 'offer' && signalType !== 'answer') {
        return res.status(400).json({ error: 'Invalid voice signal type.' });
      }
      if (
        !payload ||
        typeof payload !== 'object' ||
        payload.type !== signalType ||
        typeof payload.sdp !== 'string' ||
        payload.sdp.length === 0 ||
        payload.sdp.length > 16000
      ) {
        return res.status(400).json({ error: 'Invalid or oversized WebRTC SDP payload.' });
      }

      // Confirm sender is actively registered in this voice room
      const chkRes = await fetch(
        `${SUPABASE_URL}/rest/v1/auction_voice_peers?peer_id=eq.${encodeURIComponent(fromPeer)}&auction_id=eq.${encodeURIComponent(auction.id)}&select=peer_id`,
        {
          headers: {
            apikey: supabaseKey,
            Authorization: `Bearer ${supabaseKey}`
          }
        }
      );
      if (await checkVoiceTableError(chkRes, res)) return;
      const chkRows = await chkRes.json().catch(() => []);
      if (!Array.isArray(chkRows) || chkRows.length === 0) {
        return res.status(403).json({ error: 'Join the voice room before sending signals.' });
      }

      const insRes = await fetch(`${SUPABASE_URL}/rest/v1/auction_voice_signals`, {
        method: 'POST',
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`,
          'Content-Type': 'application/json',
          Prefer: 'return=minimal'
        },
        body: JSON.stringify({
          auction_id: auction.id,
          from_peer: fromPeer,
          to_peer: toPeer,
          signal_type: signalType,
          payload: { type: payload.type, sdp: payload.sdp }
        })
      });
      if (await checkVoiceTableError(insRes, res)) return;

      return res.status(200).json({ success: true });
    }

    // 7f. Leave Voice Chat Room cleanly
    if (action === 'voice-leave') {
      const peerId = String(body.peerId || '').trim();
      if (!PEER_ID_RE.test(peerId)) {
        return res.status(400).json({ error: 'Invalid voice peer ID.' });
      }
      const delPeerRes = await fetch(
        `${SUPABASE_URL}/rest/v1/auction_voice_peers?peer_id=eq.${encodeURIComponent(peerId)}&auction_id=eq.${encodeURIComponent(auction.id)}`,
        {
          method: 'DELETE',
          headers: {
            apikey: supabaseKey,
            Authorization: `Bearer ${supabaseKey}`
          }
        }
      );
      if (await checkVoiceTableError(delPeerRes, res)) return;
      await Promise.all([
        fetch(
          `${SUPABASE_URL}/rest/v1/auction_voice_signals?auction_id=eq.${encodeURIComponent(auction.id)}&to_peer=eq.${encodeURIComponent(peerId)}`,
          { method: 'DELETE', headers: { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` } }
        ).catch(() => {}),
        fetch(
          `${SUPABASE_URL}/rest/v1/auction_voice_signals?auction_id=eq.${encodeURIComponent(auction.id)}&from_peer=eq.${encodeURIComponent(peerId)}`,
          { method: 'DELETE', headers: { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` } }
        ).catch(() => {})
      ]);
      return res.status(200).json({ success: true });
    }

    // ==================== MANAGEMENT-ONLY ACTIONS BELOW ====================
    if (ctx.role !== 'management') {
      return res.status(403).json({ error: 'Management password required for this action.' });
    }

    // 8. Update Rules, Pricing & Title (Fully Unlocked)
    if (action === 'update-config') {
      if (body.title) {
        const nextTitle = sanitizeText(body.title, 80);
        if (nextTitle.length >= 2) auction.title = nextTitle;
      }
      if (body.newManagementPassword) {
        const mp = String(body.newManagementPassword);
        if (mp.length < 6) return res.status(400).json({ error: 'New management password must be at least 6 chars.' });
        auction.management_pass_hash = hashAuctionSecret(mp);
      }

      const prevPurse = Number(auction.config?.purseCap) || 60000;
      const prevBranding = normalizeBranding(auction.config?.branding || {});
      let nextBranding = prevBranding;
      if (body.config && body.config.branding !== undefined) {
        const bIn = body.config.branding || {};
        if (bIn.cplLogoUrl !== undefined) {
          const chk = sanitizeLogoImage(bIn.cplLogoUrl, 'CPL Official Logo');
          if (!chk.ok) return res.status(400).json({ error: chk.error });
          nextBranding = normalizeBranding({ ...prevBranding, ...bIn, cplLogoUrl: chk.value });
        } else {
          nextBranding = normalizeBranding({ ...prevBranding, ...bIn });
        }
      }
      const baseNextConfig = body.useCplPreset ? { ...CPL_PRESET_CONFIG } : normalizeConfig(body.config || auction.config);
      const nextConfig = { ...baseNextConfig, manualPresentation: true, branding: nextBranding };
      auction.config = nextConfig;

      // Sync unassigned/fresh team purses & RTM cards if requested or while in SETUP
      if (body.syncTeamsToConfig || auction.status === 'SETUP') {
        const purseDiff = nextConfig.purseCap - prevPurse;
        auction.teams = (auction.teams || []).map((t) => ({
          ...t,
          purseTotal: nextConfig.purseCap,
          purseRemaining: Math.max(0, (Number(t.purseRemaining) || nextConfig.purseCap) + purseDiff),
          rtmCardsRemaining:
            Number(t.rtmUsed) === 0 ? nextConfig.maxRtmCards : Math.max(0, Number(t.rtmCardsRemaining) || 0),
          allowedBuys:
            t.allowedBuys !== null && t.allowedBuys !== undefined && t.allowedBuys !== ''
              ? Math.max(0, Math.min(nextConfig.squadSize, Math.floor(Number(t.allowedBuys))))
              : null
        }));
      } else {
        auction.teams = (auction.teams || []).map((t) =>
          t.allowedBuys !== null && t.allowedBuys !== undefined && t.allowedBuys !== ''
            ? { ...t, allowedBuys: Math.max(0, Math.min(nextConfig.squadSize, Math.floor(Number(t.allowedBuys)))) }
            : t
        );
      }

      auction = await persistAuction(auction, supabaseKey, ['title', 'management_pass_hash', 'config', 'teams']);
      await broadcastAuctionEvent(auction, 'config', supabaseKey);
      return res.status(200).json({ success: true, auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts) });
    }

    // 8b. Update CPL Official Logo & Auto-Matched Arena Theme Branding
    if (action === 'update-branding') {
      const prevBranding = normalizeBranding(auction.config?.branding || {});
      let nextBranding;
      if (body.reset === true) {
        nextBranding = normalizeBranding({});
      } else {
        let nextLogo = prevBranding.cplLogoUrl;
        if (body.cplLogoUrl !== undefined) {
          const chk = sanitizeLogoImage(body.cplLogoUrl, 'CPL Official Logo');
          if (!chk.ok) return res.status(400).json({ error: chk.error });
          nextLogo = chk.value;
        }
        nextBranding = normalizeBranding({
          cplLogoUrl: nextLogo,
          themePrimary: body.themePrimary !== undefined ? body.themePrimary : prevBranding.themePrimary,
          themeSecondary: body.themeSecondary !== undefined ? body.themeSecondary : prevBranding.themeSecondary,
          themeBgHex: body.themeBgHex !== undefined ? body.themeBgHex : prevBranding.themeBgHex,
          useLogoBackdrop: body.useLogoBackdrop !== undefined ? body.useLogoBackdrop : prevBranding.useLogoBackdrop
        });
      }

      const curCfg = normalizeConfig(auction.config);
      auction.config = { ...curCfg, branding: nextBranding };
      auction = await persistAuction(auction, supabaseKey, ['config']);
      await broadcastAuctionEvent(auction, 'branding', supabaseKey);
      return res.status(200).json({ success: true, auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts) });
    }

    const sanitizePreAddedPlayersList = (rawList) => {
      if (!Array.isArray(rawList)) return [];
      return rawList
        .slice(0, 30)
        .map((item) => {
          const nm = sanitizeText(item?.name || '', 50);
          if (!nm) return null;
          return {
            id: sanitizeText(item?.id || '', 64) || 'pre_' + crypto.randomBytes(5).toString('hex'),
            name: nm,
            uid: sanitizeText(item?.uid || '', 32),
            role: sanitizeText(item?.role || 'Flex', 32) || 'Flex',
            activeSkill: sanitizeText(item?.activeSkill || '', 40),
            loadout: sanitizeText(item?.loadout || '', 40),
            price: Math.max(0, Math.floor(Number(item?.price ?? item?.soldPrice) || 0))
          };
        })
        .filter(Boolean);
    };

    // 9. Create / Edit Franchise Team & Owner Password
    if (action === 'upsert-team') {
      const name = sanitizeText(body.name, 40);
      if (!name) return res.status(400).json({ error: 'Team name is required.' });

      const teams = Array.isArray(auction.teams) ? [...auction.teams] : [];
      const config = normalizeConfig(auction.config);
      const teamId = sanitizeText(body.teamId || '', 64) || 'tm_' + crypto.randomBytes(4).toString('hex');
      const existingIdx = teams.findIndex((t) => t.id === teamId);

      const tag = sanitizeText(body.tag || name.slice(0, 4).toUpperCase(), 8).toUpperCase();
      const color = /^#[0-9a-fA-F]{6}$/.test(String(body.color || '')) ? String(body.color) : '#22d3ee';
      const ownerPasswordRaw = String(body.ownerPassword || '');

      let hasLogoField = false;
      let parsedLogoUrl = '';
      if (body.logoUrl !== undefined) {
        hasLogoField = true;
        const logoCheck = sanitizeLogoImage(body.logoUrl, 'Team logo');
        if (!logoCheck.ok) return res.status(400).json({ error: logoCheck.error });
        parsedLogoUrl = logoCheck.value;
      }

      let hasAllowedBuysField = false;
      let parsedAllowedBuys = null;
      if (body.allowedBuys !== undefined) {
        hasAllowedBuysField = true;
        if (body.allowedBuys === '' || body.allowedBuys === null) {
          parsedAllowedBuys = null;
        } else {
          const rawNum = Number(body.allowedBuys);
          if (!Number.isFinite(rawNum) || rawNum < 0 || rawNum > config.squadSize) {
            return res.status(400).json({ error: `Allowed players to buy must be between 0 and ${config.squadSize}.` });
          }
          parsedAllowedBuys = Math.floor(rawNum);
        }
      }

      const hasPreAddedField = Array.isArray(body.preAddedPlayers);
      const parsedPreAdded = hasPreAddedField ? sanitizePreAddedPlayersList(body.preAddedPlayers) : null;
      if (parsedPreAdded && parsedPreAdded.length > config.squadSize) {
        return res.status(400).json({ error: `Pre-added players cannot exceed squad size (${config.squadSize}).` });
      }

      if (existingIdx >= 0) {
        const existing = { ...teams[existingIdx] };
        existing.name = name;
        existing.tag = tag;
        existing.color = color;
        if (hasLogoField) {
          existing.logoUrl = parsedLogoUrl;
        }
        if (hasAllowedBuysField) {
          existing.allowedBuys = parsedAllowedBuys;
        }
        if (parsedPreAdded !== null) {
          existing.preAddedPlayers = parsedPreAdded;
        } else if (!Array.isArray(existing.preAddedPlayers)) {
          existing.preAddedPlayers = [];
        }
        if (body.purseTotal !== undefined && body.purseTotal !== '') {
          existing.purseTotal = Math.max(0, Math.floor(Number(body.purseTotal)));
        }
        if (body.purseRemaining !== undefined && body.purseRemaining !== '') {
          existing.purseRemaining = Math.max(0, Math.floor(Number(body.purseRemaining)));
        }
        if (body.rtmCardsRemaining !== undefined && body.rtmCardsRemaining !== '') {
          existing.rtmCardsRemaining = Math.max(0, Math.floor(Number(body.rtmCardsRemaining)));
        }
        if (ownerPasswordRaw) {
          if (ownerPasswordRaw.length < 4) {
            return res.status(400).json({ error: 'Team owner password must be at least 4 characters.' });
          }
          existing.ownerPassHash = hashAuctionSecret(ownerPasswordRaw);
        }
        teams[existingIdx] = existing;
      } else {
        if (!ownerPasswordRaw || ownerPasswordRaw.length < 4) {
          return res.status(400).json({ error: 'Owner password (min 4 characters) is required when creating a team.' });
        }
        const purseTotal =
          body.purseTotal !== undefined && body.purseTotal !== ''
            ? Math.max(0, Math.floor(Number(body.purseTotal)))
            : config.purseCap;
        const rtmCards =
          body.rtmCardsRemaining !== undefined && body.rtmCardsRemaining !== ''
            ? Math.max(0, Math.floor(Number(body.rtmCardsRemaining)))
            : config.maxRtmCards;
        const preList = parsedPreAdded || [];
        const preCost = preList.reduce((sum, p) => sum + (Number(p.price) || 0), 0);
        if (preCost > purseTotal) {
          return res.status(400).json({ error: `Pre-added players total cost (${preCost.toLocaleString()} PTS) exceeds franchise purse (${purseTotal.toLocaleString()} PTS).` });
        }

        teams.push({
          id: teamId,
          name,
          tag,
          color,
          logoUrl: hasLogoField ? parsedLogoUrl : '',
          allowedBuys: hasAllowedBuysField ? parsedAllowedBuys : null,
          preAddedPlayers: preList,
          purseTotal,
          purseRemaining: Math.max(0, purseTotal - preCost),
          rtmCardsRemaining: rtmCards,
          rtmUsed: 0,
          ownerPassHash: hashAuctionSecret(ownerPasswordRaw)
        });
      }

      auction.teams = teams;
      auction = await persistAuction(auction, supabaseKey, ['teams']);
      await broadcastAuctionEvent(auction, 'teams', supabaseKey);
      return res.status(200).json({ success: true, auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts) });
    }

    // 9b. Add Manual Pre-Added Player to Franchise (Not from Auction Pool)
    if (action === 'add-team-pre-player') {
      const teamId = sanitizeText(body.teamId || '', 64);
      const name = sanitizeText(body.name || '', 50);
      if (!teamId) return res.status(400).json({ error: 'Franchise ID is required.' });
      if (!name) return res.status(400).json({ error: 'Player name is required.' });

      const teams = Array.isArray(auction.teams) ? [...auction.teams] : [];
      const players = Array.isArray(auction.players) ? auction.players : [];
      const config = normalizeConfig(auction.config);
      const tIdx = teams.findIndex((t) => t.id === teamId);
      if (tIdx < 0) return res.status(404).json({ error: 'Franchise team not found.' });

      const team = { ...teams[tIdx] };
      const metrics = computeTeamMetrics(team, players, config, auction.live_state?.roundType || 'MAIN');
      if (metrics.openSlots <= 0) {
        return res.status(400).json({ error: `${team.name} squad is already full (${config.squadSize}/${config.squadSize}).` });
      }

      const price = Math.max(0, Math.floor(Number(body.price) || 0));
      if (price > metrics.purseRemaining) {
        return res.status(400).json({ error: `Cost (${price.toLocaleString()} PTS) exceeds remaining purse (${metrics.purseRemaining.toLocaleString()} PTS).` });
      }

      const preList = Array.isArray(team.preAddedPlayers) ? [...team.preAddedPlayers] : [];
      const addedPlayer = {
        id: 'pre_' + crypto.randomBytes(5).toString('hex'),
        name,
        uid: sanitizeText(body.uid || '', 32),
        role: sanitizeText(body.role || 'Flex', 32) || 'Flex',
        activeSkill: sanitizeText(body.activeSkill || '', 40),
        loadout: sanitizeText(body.loadout || '', 40),
        price
      };
      preList.push(addedPlayer);
      team.preAddedPlayers = preList;
      team.purseRemaining = Math.max(0, metrics.purseRemaining - price);
      teams[tIdx] = team;

      auction.teams = teams;
      auction = await persistAuction(auction, supabaseKey, ['teams']);
      await broadcastAuctionEvent(auction, 'teams', supabaseKey);
      return res.status(200).json({ success: true, player: addedPlayer, auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts) });
    }

    // 9c. Remove Manual Pre-Added Player from Franchise (Refunds Purse)
    if (action === 'remove-team-pre-player') {
      const teamId = sanitizeText(body.teamId || '', 64);
      const playerId = sanitizeText(body.playerId || '', 64);
      if (!teamId || !playerId) {
        return res.status(400).json({ error: 'Team ID and Player ID are required.' });
      }

      const teams = Array.isArray(auction.teams) ? [...auction.teams] : [];
      const tIdx = teams.findIndex((t) => t.id === teamId);
      if (tIdx < 0) return res.status(404).json({ error: 'Franchise team not found.' });

      const team = { ...teams[tIdx] };
      const preList = Array.isArray(team.preAddedPlayers) ? [...team.preAddedPlayers] : [];
      const pIdx = preList.findIndex((p) => p && p.id === playerId);
      if (pIdx < 0) return res.status(404).json({ error: 'Pre-added player not found on this franchise.' });

      const [removed] = preList.splice(pIdx, 1);
      const refund = Math.max(0, Math.floor(Number(removed?.price) || 0));
      team.preAddedPlayers = preList;
      team.purseRemaining = (Number(team.purseRemaining) || 0) + refund;
      teams[tIdx] = team;

      auction.teams = teams;
      auction = await persistAuction(auction, supabaseKey, ['teams']);
      await broadcastAuctionEvent(auction, 'teams', supabaseKey);
      return res.status(200).json({ success: true, auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts) });
    }

    // 10. Delete Franchise Team (returns its players back to POOL cleanly)
    if (action === 'delete-team') {
      const teamId = sanitizeText(body.teamId || '', 64);
      auction.teams = (auction.teams || []).filter((t) => t.id !== teamId);
      auction.players = (auction.players || []).map((p) => {
        if (p.soldToTeamId === teamId) {
          return {
            ...p,
            status: 'POOL',
            soldToTeamId: null,
            soldToTeamName: '',
            soldPrice: 0,
            viaRtm: false
          };
        }
        if (p.previousTeamId === teamId) {
          return { ...p, previousTeamId: null, previousTeamName: '' };
        }
        return p;
      });
      auction = await persistAuction(auction, supabaseKey, ['teams', 'players']);
      await broadcastAuctionEvent(auction, 'teams', supabaseKey);
      return res.status(200).json({ success: true, auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts) });
    }

    // 11. Add Players (Single or Bulk CSV / JSON Text)
    if (action === 'add-players') {
      const players = Array.isArray(auction.players) ? [...auction.players] : [];
      const teams = Array.isArray(auction.teams) ? auction.teams : [];
      let nextOrder = players.reduce((m, p) => Math.max(m, Number(p.orderIndex) || 0), 0) + 1;

      const items = Array.isArray(body.players)
        ? body.players
        : body.bulkText
        ? parseBulkPlayersText(body.bulkText)
        : [body.player || body];

      if (items.length === 0) {
        return res.status(400).json({ error: 'No valid players found to add.' });
      }

      const skipDuplicates = body.skipDuplicates === true;
      const existingUids = new Set(
        players.map((p) => String(p.uid || '').trim().toLowerCase()).filter(Boolean)
      );
      const existingNamesAll = new Set(
        players.map((p) => String(p.name || '').trim().toLowerCase()).filter(Boolean)
      );

      let addedCount = 0;
      let skippedCount = 0;

      for (const item of items.slice(0, 200)) {
        const name = sanitizeText(item?.name, 50);
        if (!name) continue;
        const uid = sanitizeText(item?.uid || '', 32);

        const uidKey = uid.trim().toLowerCase();
        const nameKey = name.trim().toLowerCase();
        if (skipDuplicates) {
          const isDup = uidKey ? existingUids.has(uidKey) : existingNamesAll.has(nameKey);
          if (isDup) {
            skippedCount++;
            continue;
          }
        }

        const prevRefs = [
          item?.previousTeamId,
          item?.previousTeamRef,
          item?.previousTeamName,
          item?.previousTeamTag
        ]
          .map((r) => sanitizeText(r || '', 50))
          .filter(Boolean);

        let matchedPrev = null;
        for (const ref of prevRefs) {
          const refLow = ref.toLowerCase();
          matchedPrev =
            teams.find((t) => t.id === ref) ||
            teams.find((t) => String(t.name || '').trim().toLowerCase() === refLow) ||
            teams.find((t) => String(t.tag || '').trim().toLowerCase() === refLow) ||
            null;
          if (matchedPrev) break;
        }

        const customBasePrice = parseFlexibleNonNegInt(item?.customBasePrice, true);
        const prevPrice = parseFlexibleNonNegInt(item?.previousPrice, false);
        const photoCheck = sanitizePlayerPhoto(item?.photoUrl);
        if (!photoCheck.ok) {
          return res.status(400).json({ error: photoCheck.error });
        }

        players.push({
          id: 'pl_' + crypto.randomBytes(5).toString('hex'),
          name,
          uid,
          role: sanitizeText(item?.role || 'Flex', 32) || 'Flex',
          activeSkill: sanitizeText(item?.activeSkill || '', 40),
          loadout: sanitizeText(item?.loadout || '', 40),
          photoUrl: photoCheck.value,
          customBasePrice,
          previousTeamId: matchedPrev ? matchedPrev.id : null,
          previousTeamName: matchedPrev ? matchedPrev.name : '',
          previousPrice: prevPrice,
          status: 'POOL',
          soldToTeamId: null,
          soldToTeamName: '',
          soldPrice: 0,
          viaRtm: false,
          orderIndex: nextOrder++
        });

        addedCount++;
        if (uidKey) existingUids.add(uidKey);
        existingNamesAll.add(nameKey);
      }

      if (addedCount === 0 && skippedCount === 0) {
        return res.status(400).json({ error: 'No valid players found to add.' });
      }

      if (addedCount > 0) {
        auction.players = players;
        auction = await persistAuction(auction, supabaseKey, ['players']);
        await broadcastAuctionEvent(auction, 'pool', supabaseKey);
      }

      return res.status(200).json({
        success: true,
        addedCount,
        skippedCount,
        auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts)
      });
    }

    // 12. Edit Player (Including Base Price, Skill, Photo, Previous Team, Retention / Manual Roster Assignment!)
    if (action === 'edit-player') {
      const playerId = sanitizeText(body.playerId || '', 64);
      const players = Array.isArray(auction.players) ? [...auction.players] : [];
      const teams = Array.isArray(auction.teams) ? [...auction.teams] : [];
      const idx = players.findIndex((p) => p.id === playerId);
      if (idx < 0) return res.status(404).json({ error: 'Player not found.' });

      const player = { ...players[idx] };
      if (body.name !== undefined) {
        const nm = sanitizeText(body.name, 50);
        if (nm) player.name = nm;
      }
      if (body.uid !== undefined) player.uid = sanitizeText(body.uid, 32);
      if (body.role !== undefined) player.role = sanitizeText(body.role, 32) || 'Flex';
      if (body.activeSkill !== undefined) player.activeSkill = sanitizeText(body.activeSkill, 40);
      if (body.loadout !== undefined) player.loadout = sanitizeText(body.loadout, 40);
      if (body.photoUrl !== undefined) {
        const photoCheck = sanitizePlayerPhoto(body.photoUrl);
        if (!photoCheck.ok) {
          return res.status(400).json({ error: photoCheck.error });
        }
        player.photoUrl = photoCheck.value;
      }
      if (body.customBasePrice !== undefined) {
        player.customBasePrice =
          body.customBasePrice === '' || body.customBasePrice === null
            ? null
            : Math.max(0, Math.floor(Number(body.customBasePrice) || 0));
      }
      if (body.previousTeamId !== undefined) {
        const pt = teams.find((t) => t.id === body.previousTeamId);
        player.previousTeamId = pt ? pt.id : null;
        player.previousTeamName = pt ? pt.name : '';
      }
      if (body.previousPrice !== undefined) {
        player.previousPrice = Math.max(0, Math.floor(Number(body.previousPrice) || 0));
      }

      // Management Retain / Release / Manual Assignment override
      if (body.retainForTeamId !== undefined) {
        // Refund prior purse if player was already RETAINED or SOLD
        if ((player.status === 'RETAINED' || player.status === 'SOLD') && player.soldToTeamId) {
          const oldTeam = teams.find((t) => t.id === player.soldToTeamId);
          if (oldTeam) {
            oldTeam.purseRemaining = (Number(oldTeam.purseRemaining) || 0) + (Number(player.soldPrice) || 0);
            if (player.viaRtm) {
              oldTeam.rtmCardsRemaining = (Number(oldTeam.rtmCardsRemaining) || 0) + 1;
              oldTeam.rtmUsed = Math.max(0, (Number(oldTeam.rtmUsed) || 0) - 1);
            }
          }
        }

        if (!body.retainForTeamId) {
          player.status = 'POOL';
          player.soldToTeamId = null;
          player.soldToTeamName = '';
          player.soldPrice = 0;
          player.viaRtm = false;
        } else {
          const targetTeam = teams.find((t) => t.id === body.retainForTeamId);
          if (!targetTeam) return res.status(404).json({ error: 'Target team for retention not found.' });

          const config = normalizeConfig(auction.config);
          const metrics = computeTeamMetrics(targetTeam, players, config, auction.live_state?.roundType || 'MAIN');
          if (config.maxRetentions > 0 && metrics.retainedCount >= config.maxRetentions) {
            return res.status(400).json({
              error: `${targetTeam.name} already reached max retention limit (${config.maxRetentions}).`
            });
          }

          const retainCost =
            body.retainCost !== undefined && body.retainCost !== ''
              ? Math.max(0, Math.floor(Number(body.retainCost) || 0))
              : Math.max(0, Number(player.previousPrice) || Number(config.stdBasePrice) || 0);

          if (targetTeam.purseRemaining < retainCost) {
            return res.status(400).json({ error: `${targetTeam.name} purse (${targetTeam.purseRemaining}) is less than retention cost (${retainCost}).` });
          }

          targetTeam.purseRemaining -= retainCost;
          player.status = 'RETAINED';
          player.soldToTeamId = targetTeam.id;
          player.soldToTeamName = targetTeam.name;
          player.soldPrice = retainCost;
          player.previousTeamId = targetTeam.id;
          player.previousTeamName = targetTeam.name;
          player.previousPrice = retainCost;
        }
      }

      if (body.manualStatus === 'POOL' || body.manualStatus === 'UNSOLD') {
        if ((player.status === 'RETAINED' || player.status === 'SOLD') && player.soldToTeamId) {
          const oldTeam = teams.find((t) => t.id === player.soldToTeamId);
          if (oldTeam) {
            oldTeam.purseRemaining = (Number(oldTeam.purseRemaining) || 0) + (Number(player.soldPrice) || 0);
            if (player.viaRtm) {
              oldTeam.rtmCardsRemaining = (Number(oldTeam.rtmCardsRemaining) || 0) + 1;
              oldTeam.rtmUsed = Math.max(0, (Number(oldTeam.rtmUsed) || 0) - 1);
            }
          }
        }
        player.status = body.manualStatus;
        player.soldToTeamId = null;
        player.soldToTeamName = '';
        player.soldPrice = 0;
        player.viaRtm = false;
      }

      if (body.manualSoldTeamId) {
        if ((player.status === 'RETAINED' || player.status === 'SOLD') && player.soldToTeamId) {
          const oldTeam = teams.find((t) => t.id === player.soldToTeamId);
          if (oldTeam) {
            oldTeam.purseRemaining = (Number(oldTeam.purseRemaining) || 0) + (Number(player.soldPrice) || 0);
            if (player.viaRtm) {
              oldTeam.rtmCardsRemaining = (Number(oldTeam.rtmCardsRemaining) || 0) + 1;
              oldTeam.rtmUsed = Math.max(0, (Number(oldTeam.rtmUsed) || 0) - 1);
            }
          }
        }
        const targetTeam = teams.find((t) => t.id === body.manualSoldTeamId);
        if (!targetTeam) return res.status(404).json({ error: 'Target team not found.' });
        const customPrice = Math.max(0, Math.floor(Number(body.manualSoldPrice) || 0));
        targetTeam.purseRemaining = Math.max(0, (Number(targetTeam.purseRemaining) || 0) - customPrice);
        player.status = 'SOLD';
        player.soldToTeamId = targetTeam.id;
        player.soldToTeamName = targetTeam.name;
        player.soldPrice = customPrice;
        player.viaRtm = Boolean(body.viaRtm);
      }

      players[idx] = player;
      auction.players = players;
      auction.teams = teams;
      auction = await persistAuction(auction, supabaseKey, ['players', 'teams']);
      await broadcastAuctionEvent(auction, 'pool', supabaseKey);
      return res.status(200).json({ success: true, auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts) });
    }

    // 13. Delete Player
    if (action === 'delete-player') {
      const playerId = sanitizeText(body.playerId || '', 64);
      const players = Array.isArray(auction.players) ? auction.players : [];
      const target = players.find((p) => p.id === playerId);
      if (target && (target.status === 'SOLD' || target.status === 'RETAINED') && target.soldToTeamId) {
        const tm = (auction.teams || []).find((t) => t.id === target.soldToTeamId);
        if (tm) tm.purseRemaining = (Number(tm.purseRemaining) || 0) + (Number(target.soldPrice) || 0);
      }
      auction.players = players.filter((p) => p.id !== playerId);
      if (auction.live_state?.currentPlayerId === playerId) {
        auction.live_state = createDefaultLiveState();
      }
      auction = await persistAuction(auction, supabaseKey, ['players', 'teams', 'live_state']);
      await broadcastAuctionEvent(auction, 'lot', supabaseKey);
      return res.status(200).json({ success: true, auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts) });
    }

    // 14. Management Live Auction Flow Controls (Strict Manual Presentation Only)
    if (action === 'control-auction') {
      const cmd = String(body.command || '').toUpperCase();
      const live = auction.live_state || createDefaultLiveState();
      const config = normalizeConfig(auction.config);
      const nowMs = Date.now();

      if (cmd === 'START' || cmd === 'START_MANUAL') {
        if (!Array.isArray(auction.teams) || auction.teams.length < 2) {
          return res.status(400).json({ error: 'Add at least 2 franchise teams before starting the auction.' });
        }
        if (!Array.isArray(auction.players) || !auction.players.some((p) => p.status === 'POOL' || p.status === 'UNSOLD' || p.status === 'UNSOLD_QUEUE')) {
          return res.status(400).json({ error: 'Add players to the Auction Pool before starting.' });
        }
        if (
          live.phase === 'BIDDING' ||
          live.phase === 'PAUSED' ||
          live.phase === 'RTM_PENDING' ||
          live.phase === 'RTM_COUNTER' ||
          live.phase === 'RTM_FINAL'
        ) {
          return res.status(400).json({ error: 'A player lot is already active on the bidding table. Settle or hammer it before starting manually.' });
        }
        auction.config = { ...config, manualPresentation: true };
        const hasMain = auction.players.some((p) => p.status === 'POOL');
        if (!hasMain) {
          auction.players.forEach((p) => {
            if (p.status === 'UNSOLD') p.status = 'UNSOLD_QUEUE';
          });
        }
        live.roundType = hasMain ? 'MAIN' : 'UNSOLD';
        auction.status = hasMain ? 'LIVE' : 'UNSOLD_ROUND';
        live.phase = 'IDLE';
        live.currentPlayerId = null;
        live.basePrice = 0;
        live.currentBid = 0;
        live.highestTeamId = null;
        live.highestTeamName = '';
        live.bidHistory = [];
        live.rtmTeamId = null;
        live.rtmTeamName = '';
        live.rtmOriginalBidderId = null;
        live.rtmOriginalBid = 0;
        live.rtmCounterAllowed = false;
        live.roundEndsAt = null;
        live.pausedRemainingSec = 0;
        live.lastEventMsg = 'Auction floor is LIVE! Management will select and present each player manually to the Bidding Table.';
        auction.live_state = live;
      } else if (cmd === 'SET_MANUAL_MODE') {
        auction.config = { ...config, manualPresentation: true };
        live.lastEventMsg = 'Strict Manual Presentation Mode active — Management will present players one by one.';
        auction.live_state = live;
      } else if (cmd === 'PAUSE') {
        if (live.phase === 'BIDDING' && live.roundEndsAt) {
          live.pausedRemainingSec = Math.max(1, Math.ceil((new Date(live.roundEndsAt).getTime() - nowMs) / 1000));
          live.phase = 'PAUSED';
          live.roundEndsAt = null;
          live.lastEventMsg = 'Auction paused by Management.';
          auction.status = 'PAUSED';
          auction.live_state = live;
        }
      } else if (cmd === 'RESUME') {
        if (live.phase === 'PAUSED') {
          const sec = Math.max(5, Number(live.pausedRemainingSec) || config.lotDurationSec);
          live.phase = 'BIDDING';
          live.roundEndsAt = new Date(nowMs + sec * 1000).toISOString();
          live.pausedRemainingSec = 0;
          live.lastEventMsg = 'Auction resumed by Management.';
          auction.status = live.roundType === 'UNSOLD' ? 'UNSOLD_ROUND' : 'LIVE';
          auction.live_state = live;
        }
      } else if (cmd === 'ADD_TIME') {
        if (live.phase === 'BIDDING') {
          const baseEnd = live.roundEndsAt ? Math.max(nowMs, new Date(live.roundEndsAt).getTime()) : nowMs;
          live.roundEndsAt = new Date(baseEnd + 10000).toISOString();
          live.lastEventMsg = 'Management added +10 seconds to current lot.';
          auction.live_state = live;
        }
      } else if (cmd === 'UNDO_BID') {
        if ((live.phase === 'BIDDING' || live.phase === 'PAUSED') && Array.isArray(live.bidHistory) && live.bidHistory.length > 0) {
          const removed = live.bidHistory.shift();
          const prev = live.bidHistory[0] || null;
          if (prev) {
            live.currentBid = prev.amount;
            live.highestTeamId = prev.teamId;
            live.highestTeamName = prev.teamName;
          } else {
            live.currentBid = live.basePrice;
            live.highestTeamId = null;
            live.highestTeamName = '';
          }
          if (live.phase === 'BIDDING') {
            live.roundEndsAt = new Date(nowMs + config.lotDurationSec * 1000).toISOString();
          }
          live.lastEventMsg = `Management rolled back bid (${removed.teamName} • ${removed.amount.toLocaleString()} PTS).`;
          auction.live_state = live;
        }
      } else if (cmd === 'FORCE_SOLD') {
        if (live.phase === 'RTM_PENDING' || live.phase === 'RTM_COUNTER' || live.phase === 'RTM_FINAL') {
          return res.status(400).json({ error: 'RTM decision is active — use the RTM banner controls above to continue or decline.' });
        }
        if (live.highestTeamId) {
          settleCurrentLot(auction, nowMs);
        } else {
          markCurrentPlayerUnsold(auction, nowMs);
        }
      } else if (cmd === 'FORCE_UNSOLD') {
        if (live.phase === 'RTM_PENDING' || live.phase === 'RTM_COUNTER' || live.phase === 'RTM_FINAL') {
          return res.status(400).json({ error: 'RTM decision is active — resolve or decline RTM first.' });
        }
        markCurrentPlayerUnsold(auction, nowMs);
      } else if (cmd === 'NEXT_PLAYER') {
        if (live.phase === 'BIDDING' || live.phase === 'PAUSED') {
          settleCurrentLot(auction, nowMs);
        } else if (live.phase === 'RTM_PENDING' || live.phase === 'RTM_COUNTER' || live.phase === 'RTM_FINAL') {
          return res.status(400).json({ error: 'Complete or decline the active RTM decision before continuing.' });
        } else {
          return res.status(400).json({
            error: 'Players are presented manually only — select a player from the pool and click "Present Selected Player".'
          });
        }
      } else if (cmd === 'JUMP_PLAYER') {
        if (!Array.isArray(auction.teams) || auction.teams.length < 2) {
          return res.status(400).json({ error: 'Add at least 2 franchise teams before presenting a player.' });
        }
        if (live.phase === 'RTM_PENDING' || live.phase === 'RTM_COUNTER' || live.phase === 'RTM_FINAL') {
          return res.status(400).json({ error: 'Complete or decline the active RTM decision before presenting another player.' });
        }
        const targetPid = sanitizeText(body.playerId || '', 64);
        const players = auction.players || [];
        const target = players.find((p) => p.id === targetPid);
        if (!target) return res.status(404).json({ error: 'Player not found.' });

        const isTargetUnsold =
          target.status === 'UNSOLD' || target.status === 'UNSOLD_QUEUE' || target.status === 'UNSOLD_FINAL';
        const hasMainLeft = players.some((p) => p.id !== target.id && p.status === 'POOL');
        const roundType = isTargetUnsold && !hasMainLeft ? 'UNSOLD' : 'MAIN';

        // Return current ON_BLOCK player back to POOL if unbid
        if (live.currentPlayerId && (live.phase === 'BIDDING' || live.phase === 'PAUSED')) {
          const curP = players.find((p) => p.id === live.currentPlayerId);
          if (curP && curP.id !== target.id && curP.status === 'ON_BLOCK') {
            curP.status = live.roundType === 'UNSOLD' ? 'UNSOLD_QUEUE' : 'POOL';
          }
        }
        // Refund purse and RTM card if re-auctioning someone previously SOLD/RETAINED
        if ((target.status === 'SOLD' || target.status === 'RETAINED') && target.soldToTeamId) {
          const oldTm = (auction.teams || []).find((t) => t.id === target.soldToTeamId);
          if (oldTm) {
            oldTm.purseRemaining = (Number(oldTm.purseRemaining) || 0) + (Number(target.soldPrice) || 0);
            if (target.viaRtm) {
              oldTm.rtmCardsRemaining = (Number(oldTm.rtmCardsRemaining) || 0) + 1;
              oldTm.rtmUsed = Math.max(0, (Number(oldTm.rtmUsed) || 0) - 1);
            }
          }
        }

        target.status = 'ON_BLOCK';
        target.soldToTeamId = null;
        target.soldToTeamName = '';
        target.soldPrice = 0;
        target.viaRtm = false;
        const base = getEffectivePlayerBasePrice(target, config);

        live.roundType = roundType;
        live.phase = 'BIDDING';
        live.currentPlayerId = target.id;
        live.basePrice = base;
        live.currentBid = base;
        live.highestTeamId = null;
        live.highestTeamName = '';
        live.bidHistory = [];
        live.rtmTeamId = null;
        live.rtmTeamName = '';
        live.rtmOriginalBidderId = null;
        live.rtmOriginalBid = 0;
        live.rtmCounterAllowed = false;
        live.roundEndsAt = new Date(nowMs + config.lotDurationSec * 1000).toISOString();
        live.pausedRemainingSec = 0;
        live.lastEventMsg = `Management presented ${target.name} directly to the Bidding Table (${base.toLocaleString()} PTS).`;
        auction.status = roundType === 'UNSOLD' ? 'UNSOLD_ROUND' : 'LIVE';
        auction.config = { ...config, manualPresentation: true };
        auction.live_state = live;
      } else if (cmd === 'REBUILD_UNSOLD') {
        let requeued = 0;
        (auction.players || []).forEach((p) => {
          if (p.status === 'UNSOLD' || p.status === 'UNSOLD_FINAL' || p.status === 'UNSOLD_QUEUE') {
            p.status = 'UNSOLD_QUEUE';
            requeued++;
          }
        });
        if (requeued === 0) return res.status(400).json({ error: 'No unsold players to re-enter.' });
        live.roundType = 'UNSOLD';
        auction.status = 'UNSOLD_ROUND';
        auction.config = { ...config, manualPresentation: true };
        live.phase = 'IDLE';
        live.currentPlayerId = null;
        live.basePrice = 0;
        live.currentBid = 0;
        live.highestTeamId = null;
        live.highestTeamName = '';
        live.bidHistory = [];
        live.roundEndsAt = null;
        live.pausedRemainingSec = 0;
        live.lastEventMsg = 'Unsold Pool reopened! Select an unsold player to present manually.';
        auction.live_state = live;
      } else if (cmd === 'COMPLETE') {
        if (live.currentPlayerId) {
          const curP = (auction.players || []).find((p) => p.id === live.currentPlayerId);
          if (curP && curP.status === 'ON_BLOCK') {
            curP.status = live.roundType === 'UNSOLD' ? 'UNSOLD_QUEUE' : 'POOL';
          }
        }
        live.phase = 'COMPLETED';
        live.currentPlayerId = null;
        live.basePrice = 0;
        live.currentBid = 0;
        live.highestTeamId = null;
        live.highestTeamName = '';
        live.bidHistory = [];
        live.rtmTeamId = null;
        live.rtmTeamName = '';
        live.rtmOriginalBidderId = null;
        live.rtmOriginalBid = 0;
        live.rtmCounterAllowed = false;
        live.roundEndsAt = null;
        live.pausedRemainingSec = 0;
        live.lastEventMsg = 'Auction completed by Management. Review finalized franchise rosters below!';
        auction.status = 'COMPLETED';
        auction.live_state = live;
      } else if (cmd === 'RESET_AUCTION') {
        (auction.teams || []).forEach((t) => {
          const preCost = Array.isArray(t.preAddedPlayers)
            ? t.preAddedPlayers.reduce((sum, p) => sum + Math.max(0, Math.floor(Number(p?.price) || 0)), 0)
            : 0;
          t.purseTotal = config.purseCap;
          t.purseRemaining = Math.max(0, config.purseCap - preCost);
          t.rtmCardsRemaining = config.maxRtmCards;
          t.rtmUsed = 0;
        });
        (auction.players || []).forEach((p) => {
          p.status = 'POOL';
          p.soldToTeamId = null;
          p.soldToTeamName = '';
          p.soldPrice = 0;
          p.viaRtm = false;
        });
        auction.status = 'SETUP';
        auction.config = { ...config, manualPresentation: true };
        auction.live_state = createDefaultLiveState();
      } else {
        return res.status(400).json({ error: 'Unknown control command: ' + cmd });
      }

      const cols =
        cmd === 'PAUSE' || cmd === 'RESUME' || cmd === 'ADD_TIME' || cmd === 'UNDO_BID' || cmd === 'SET_MANUAL_MODE'
          ? ['live_state', 'status', 'config']
          : ['status', 'config', 'teams', 'players', 'live_state'];
      const evtName = cmd === 'JUMP_PLAYER' ? 'lot' : cmd === 'COMPLETE' ? 'complete' : 'control';
      auction = await persistAuction(auction, supabaseKey, cols);
      await broadcastAuctionEvent(auction, evtName, supabaseKey);
      return res.status(200).json({ success: true, auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts) });
    }

    // 14b. Management Kick Participant from Voice Room
    if (action === 'voice-kick') {
      const targetPeerId = String(body.targetPeerId || '').trim();
      if (!PEER_ID_RE.test(targetPeerId)) {
        return res.status(400).json({ error: 'Invalid target peer ID.' });
      }
      const delRes = await fetch(
        `${SUPABASE_URL}/rest/v1/auction_voice_peers?peer_id=eq.${encodeURIComponent(targetPeerId)}&auction_id=eq.${encodeURIComponent(auction.id)}`,
        {
          method: 'DELETE',
          headers: {
            apikey: supabaseKey,
            Authorization: `Bearer ${supabaseKey}`
          }
        }
      );
      if (await checkVoiceTableError(delRes, res)) return;
      await Promise.all([
        fetch(
          `${SUPABASE_URL}/rest/v1/auction_voice_signals?auction_id=eq.${encodeURIComponent(auction.id)}&to_peer=eq.${encodeURIComponent(targetPeerId)}`,
          { method: 'DELETE', headers: { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` } }
        ).catch(() => {}),
        fetch(
          `${SUPABASE_URL}/rest/v1/auction_voice_signals?auction_id=eq.${encodeURIComponent(auction.id)}&from_peer=eq.${encodeURIComponent(targetPeerId)}`,
          { method: 'DELETE', headers: { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` } }
        ).catch(() => {})
      ]);
      return res.status(200).json({ success: true });
    }

    // 14b. Management Chat Moderation (Delete Single Message / Clear Chat)
    if (action === 'delete-chat') {
      const msgId = sanitizeText(body.messageId || body.id || '', 64);
      if (!msgId) {
        return res.status(400).json({ error: 'Message ID is required.' });
      }
      const live = auction.live_state || createDefaultLiveState();
      const prevMsgs = Array.isArray(live.chatMessages) ? live.chatMessages : [];
      live.chatMessages = prevMsgs.filter((m) => m && m.id !== msgId);
      auction.live_state = live;
      auction = await persistAuction(auction, supabaseKey, ['live_state']);
      await broadcastAuctionEvent(auction, 'chat', supabaseKey);
      return res.status(200).json({ success: true, auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts) });
    }

    if (action === 'clear-chat') {
      const live = auction.live_state || createDefaultLiveState();
      live.chatMessages = [];
      auction.live_state = live;
      auction = await persistAuction(auction, supabaseKey, ['live_state']);
      await broadcastAuctionEvent(auction, 'chat', supabaseKey);
      return res.status(200).json({ success: true, auction: sanitizeAuctionForClient(auction, ctx, postSerializeOpts) });
    }

    // 15. Delete Entire Auction
    if (action === 'delete-auction') {
      const delRes = await fetch(`${SUPABASE_URL}/rest/v1/auctions?id=eq.${encodeURIComponent(auction.id)}`, {
        method: 'DELETE',
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`
        }
      });
      if (!delRes.ok) return res.status(502).json({ error: 'Failed to delete auction.' });
      return res.status(200).json({ success: true });
    }

    return res.status(400).json({ error: 'Unsupported auction action.' });
  } catch (error) {
    console.error('Auction API error:', error);
    return res.status(500).json({ error: error.message || 'Auction API error' });
  }
}
