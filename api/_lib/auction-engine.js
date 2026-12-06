// Pure Auction Rule Engine & Cryptographic Password Helpers
// Implements unlocked Management pricing, CPL Mega Auction Preset, Mandatory Reserve Cap,
// Tiered Bid Slabs, Automatic Player Presentation & Unsold Pool Re-Entry, and IPL-style RTM.

import crypto from 'crypto';
import { sanitizeText } from './security.js';

export const CPL_PRESET_CONFIG = {
  presetName: 'CPL Mega Auction',
  purseCap: 60000,
  squadSize: 4,
  maxRetentions: 1,
  maxRtmCards: 1,
  stdBasePrice: 2000,
  unsoldBasePrice: 2000,
  reservePerSlot: 2000,
  lotDurationSec: 60,
  bidIncrementResetSec: 60,
  timerResetMode: 'full_lot',
  manualPresentation: true,
  bidSlabs: [
    { upTo: 10000, increment: 500, label: 'Base & Opening Tier' },
    { upTo: 30000, increment: 1000, label: 'Mid & Competitive Tier' },
    { upTo: 60000, increment: 2500, label: 'High-Cap & Marquee Tier' }
  ]
};

export const DEFAULT_BRANDING = {
  cplLogoUrl: '',
  themePrimary: '#f59e0b',
  themeSecondary: '#22d3ee',
  themeBgHex: '#06080d',
  useLogoBackdrop: true
};

export function normalizeBranding(raw = {}) {
  const safeHex = (v, fb) => (/^#[0-9a-fA-F]{6}$/.test(String(v || '').trim()) ? String(v).trim().toLowerCase() : fb);
  const logoChk = sanitizeLogoImage(raw?.cplLogoUrl, 'CPL Official Logo');
  return {
    cplLogoUrl: logoChk.ok ? logoChk.value : '',
    themePrimary: safeHex(raw?.themePrimary, DEFAULT_BRANDING.themePrimary),
    themeSecondary: safeHex(raw?.themeSecondary, DEFAULT_BRANDING.themeSecondary),
    themeBgHex: safeHex(raw?.themeBgHex, DEFAULT_BRANDING.themeBgHex),
    useLogoBackdrop: raw?.useLogoBackdrop !== false
  };
}

export function sanitizeLogoImage(raw, label = 'Logo') {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: '' };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: `Invalid ${label.toLowerCase()} image format.` };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: '' };
  }
  if (!/^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/.test(trimmed) || trimmed.length > 160000) {
    return {
      ok: false,
      error: `${label} must be a PNG, JPEG, or WebP image under 120 KB.`
    };
  }
  return { ok: true, value: trimmed };
}

export function hashAuctionSecret(plainText) {
  const raw = String(plainText || '');
  if (!raw) return '';
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(raw, salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyAuctionSecret(plainText, storedHash) {
  if (!plainText || !storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derived = crypto.scryptSync(String(plainText), salt, 32);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch (e) {
    return false;
  }
}

export function normalizeConfig(raw = {}) {
  const toNonNegInt = (val, fallback) => {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Math.floor(Number(val));
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  const toPosInt = (val, fallback, min = 1, max = 100000000) => {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Math.floor(Number(val));
    return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
  };

  const DEFAULT_MEGA_BID_SLABS = [
    { upTo: 10000, increment: 500, label: 'Base & Opening Tier' },
    { upTo: 30000, increment: 1000, label: 'Mid & Competitive Tier' },
    { upTo: 60000, increment: 2500, label: 'High-Cap & Marquee Tier' }
  ];

  let bidSlabs = [];
  if (Array.isArray(raw.bidSlabs) && raw.bidSlabs.length > 0) {
    bidSlabs = raw.bidSlabs
      .map((s) => ({
        upTo: toPosInt(s?.upTo, 10000000, 1, 100000000),
        increment: toPosInt(s?.increment, 500, 1, 10000000),
        label: sanitizeText(s?.label || '', 40)
      }))
      .sort((a, b) => a.upTo - b.upTo);
  }
  const isLegacySingleSlab =
    bidSlabs.length === 1 &&
    bidSlabs[0].upTo === 1000000 &&
    bidSlabs[0].increment === 500 &&
    bidSlabs[0].label === 'Standard Increment';
  if (isLegacySingleSlab || bidSlabs.length === 0) {
    if (bidSlabs.length === 0 && raw.flatIncrement !== undefined && raw.flatIncrement !== null && String(raw.flatIncrement).trim() !== '') {
      bidSlabs = [{ upTo: 1000000, increment: toPosInt(raw.flatIncrement, 500, 1), label: 'Standard Increment' }];
    } else {
      bidSlabs = DEFAULT_MEGA_BID_SLABS.map((s) => ({ ...s }));
    }
  }

  const stdBasePrice = toNonNegInt(raw.stdBasePrice, 2000);
  const isLegacyDefaultTimer =
    !raw.timerResetMode &&
    Number(raw.lotDurationSec) === 20 &&
    Number(raw.bidIncrementResetSec) === 12;
  const lotDurationSec = isLegacyDefaultTimer
    ? 60
    : toPosInt(raw.lotDurationSec, 60, 5, 300);

  return {
    presetName: sanitizeText(raw.presetName || 'Custom Auction', 40) || 'Custom Auction',
    purseCap: toPosInt(raw.purseCap, 60000, 100, 100000000),
    squadSize: toPosInt(raw.squadSize, 4, 1, 30),
    maxRetentions: toNonNegInt(raw.maxRetentions, 1),
    maxRtmCards: toNonNegInt(raw.maxRtmCards, 1),
    stdBasePrice,
    unsoldBasePrice: toNonNegInt(raw.unsoldBasePrice, stdBasePrice),
    reservePerSlot: toNonNegInt(raw.reservePerSlot, 2000),
    lotDurationSec,
    bidIncrementResetSec: lotDurationSec,
    timerResetMode: 'full_lot',
    manualPresentation: true,
    bidSlabs,
    branding: normalizeBranding(raw.branding || {})
  };
}

export function createDefaultLiveState() {
  return {
    phase: 'IDLE', // IDLE | BIDDING | PAUSED | RTM_PENDING | RTM_COUNTER | RTM_FINAL | COMPLETED
    roundType: 'MAIN', // MAIN | UNSOLD
    currentPlayerId: null,
    basePrice: 0,
    currentBid: 0,
    highestTeamId: null,
    highestTeamName: '',
    bidHistory: [],
    rtmTeamId: null,
    rtmTeamName: '',
    rtmOriginalBidderId: null,
    rtmOriginalBid: 0,
    rtmCounterAllowed: false,
    roundEndsAt: null,
    pausedRemainingSec: 0,
    lastEventMsg: 'Waiting for Management to start the live auction.',
    chatMessages: []
  };
}

export function normalizeTeamPreAddedPlayers(rawList = [], teamId = '', teamName = '') {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .slice(0, 30)
    .map((p, idx) => {
      const name = sanitizeText(p?.name || '', 50);
      if (!name) return null;
      const price = Math.max(0, Math.floor(Number(p?.price ?? p?.soldPrice) || 0));
      return {
        id: sanitizeText(p?.id || '', 64) || `pre_${idx + 1}`,
        name,
        uid: sanitizeText(p?.uid || '', 32),
        role: sanitizeText(p?.role || 'Flex', 32) || 'Flex',
        activeSkill: sanitizeText(p?.activeSkill || '', 40),
        loadout: sanitizeText(p?.loadout || '', 40),
        price,
        soldPrice: price,
        soldToTeamId: teamId || null,
        soldToTeamName: teamName || '',
        status: 'PRE_ADDED',
        isPreAdded: true,
        viaRtm: false,
        photoUrl: ''
      };
    })
    .filter(Boolean);
}

export function computeTeamMetrics(team, players = [], config = CPL_PRESET_CONFIG, roundType = 'MAIN') {
  const preAddedPlayers = normalizeTeamPreAddedPlayers(team?.preAddedPlayers, team?.id, team?.name);
  const poolRoster = players.filter(
    (p) => (p.status === 'SOLD' || p.status === 'RETAINED') && p.soldToTeamId === team.id
  );
  const preAddedCount = preAddedPlayers.length;
  const retainedCount = poolRoster.filter((p) => p.status === 'RETAINED').length;
  const soldCount = poolRoster.filter((p) => p.status === 'SOLD').length;
  const roster = [...preAddedPlayers, ...poolRoster];
  const squadSize = Math.max(1, Number(config.squadSize) || 4);
  const rawAllowed =
    team.allowedBuys !== null && team.allowedBuys !== undefined && team.allowedBuys !== ''
      ? Math.floor(Number(team.allowedBuys))
      : null;
  const allowedBuys =
    rawAllowed !== null && Number.isFinite(rawAllowed)
      ? Math.max(0, Math.min(squadSize, rawAllowed))
      : null;
  const preFilledSlots =
    allowedBuys !== null ? Math.max(0, squadSize - allowedBuys - retainedCount - preAddedCount) : 0;
  const filledSlots = Math.min(squadSize, roster.length + preFilledSlots);
  const openSlots = Math.max(0, squadSize - filledSlots);
  const reserveSlots = Math.max(0, openSlots - 1);

  const baseReserve = Math.max(0, Number(config.reservePerSlot) || 0);
  const effectiveReserve = baseReserve;

  const reserveHeld = reserveSlots * effectiveReserve;
  const purseRemaining = Math.max(0, Number(team.purseRemaining) || 0);
  const isBidLocked = openSlots <= 0 || purseRemaining <= 0;
  const maxPermittedBid = isBidLocked ? 0 : Math.max(0, purseRemaining - reserveHeld);

  return {
    roster,
    preAddedPlayers,
    preAddedCount,
    retainedCount,
    soldCount,
    allowedBuys,
    preFilledSlots,
    filledSlots,
    openSlots,
    reserveSlots,
    reserveHeld,
    purseRemaining,
    isBidLocked,
    maxPermittedBid,
    rtmCardsRemaining: Math.max(0, Number(team.rtmCardsRemaining) || 0)
  };
}

export function getEffectivePlayerBasePrice(player, config) {
  if (player && player.customBasePrice !== null && player.customBasePrice !== undefined && player.customBasePrice !== '') {
    return Math.max(0, Math.floor(Number(player.customBasePrice) || 0));
  }
  return Math.max(0, Math.floor(Number(config?.stdBasePrice) || 0));
}

export function getBidStepInfo(liveState, player, config) {
  const basePrice =
    liveState?.currentPlayerId && Number.isFinite(Number(liveState.basePrice))
      ? Math.max(0, Number(liveState.basePrice))
      : getEffectivePlayerBasePrice(player, config, liveState?.roundType || 'MAIN');

  if (!liveState || !liveState.highestTeamId) {
    return {
      isOpeningBid: true,
      increment: 0,
      nextBidAmount: basePrice,
      tierLabel: 'Base & Opening Tier'
    };
  }

  const currentBid = Math.max(0, Number(liveState.currentBid) || 0);
  const slabs = Array.isArray(config?.bidSlabs) && config.bidSlabs.length > 0
    ? [...config.bidSlabs].sort((a, b) => a.upTo - b.upTo)
    : [{ upTo: 10000, increment: 500, label: 'Base & Opening Tier' }];

  let chosen = slabs[slabs.length - 1];
  for (const slab of slabs) {
    if (currentBid < Number(slab.upTo)) {
      chosen = slab;
      break;
    }
  }
  const inc = Math.max(1, Number(chosen.increment) || 500);
  return {
    isOpeningBid: false,
    increment: inc,
    nextBidAmount: currentBid + inc,
    tierLabel: chosen.label || ''
  };
}

export function presentNextPlayer(auction, nowMs = Date.now()) {
  const config = normalizeConfig(auction.config);
  const players = Array.isArray(auction.players) ? auction.players : [];
  const teams = Array.isArray(auction.teams) ? auction.teams : [];
  const live = auction.live_state || createDefaultLiveState();

  // Check if all teams already filled their squads
  const allFull = teams.length > 0 && teams.every((t) => computeTeamMetrics(t, players, config, live.roundType).openSlots === 0);
  if (allFull) {
    live.phase = 'COMPLETED';
    live.currentPlayerId = null;
    live.highestTeamId = null;
    live.highestTeamName = '';
    live.roundEndsAt = null;
    live.lastEventMsg = 'All franchises have completed their rosters. Auction Complete!';
    auction.status = 'COMPLETED';
    auction.live_state = live;
    return auction;
  }

  // Prefer MAIN POOL first
  let poolCandidates = players
    .filter((p) => p.status === 'POOL')
    .sort((a, b) => (Number(a.orderIndex) || 0) - (Number(b.orderIndex) || 0));

  if (poolCandidates.length > 0) {
    live.roundType = 'MAIN';
    auction.status = 'LIVE';
    const nextP = poolCandidates[0];
    nextP.status = 'ON_BLOCK';
    const base = getEffectivePlayerBasePrice(nextP, config, 'MAIN');
    live.phase = 'BIDDING';
    live.currentPlayerId = nextP.id;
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
    live.lastEventMsg = `${nextP.name} presented to the Bidding Table (Base: ${base} PTS).`;
    auction.live_state = live;
    return auction;
  }

  // Main pool finished -> automatic Unsold Pool Re-Entry (convert UNSOLD -> UNSOLD_QUEUE if coming from MAIN)
  if (live.roundType === 'MAIN') {
    const unsoldList = players.filter((p) => p.status === 'UNSOLD');
    if (unsoldList.length > 0) {
      unsoldList.forEach((p) => {
        p.status = 'UNSOLD_QUEUE';
      });
      live.roundType = 'UNSOLD';
      auction.status = 'UNSOLD_ROUND';
    }
  }

  const unsoldQueue = players
    .filter((p) => p.status === 'UNSOLD_QUEUE')
    .sort((a, b) => (Number(a.orderIndex) || 0) - (Number(b.orderIndex) || 0));

  if (unsoldQueue.length > 0) {
    live.roundType = 'UNSOLD';
    auction.status = 'UNSOLD_ROUND';
    const nextP = unsoldQueue[0];
    nextP.status = 'ON_BLOCK';
    const base = getEffectivePlayerBasePrice(nextP, config, 'UNSOLD');
    live.phase = 'BIDDING';
    live.currentPlayerId = nextP.id;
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
    live.lastEventMsg = `UNSOLD POOL RE-ENTRY: ${nextP.name} enters at ${base} PTS.`;
    auction.live_state = live;
    return auction;
  }

  // Nothing left to present
  live.phase = 'COMPLETED';
  live.currentPlayerId = null;
  live.highestTeamId = null;
  live.highestTeamName = '';
  live.roundEndsAt = null;
  live.lastEventMsg = 'All players in Main Pool and Unsold List have been processed.';
  auction.status = 'COMPLETED';
  auction.live_state = live;
  return auction;
}

export function advanceAfterLot(auction, nowMs = Date.now()) {
  const config = normalizeConfig(auction.config);
  const players = Array.isArray(auction.players) ? auction.players : [];
  const teams = Array.isArray(auction.teams) ? auction.teams : [];
  const live = auction.live_state || createDefaultLiveState();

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

  const allFull = teams.length > 0 && teams.every((t) => computeTeamMetrics(t, players, config, live.roundType).openSlots === 0);
  if (allFull) {
    live.phase = 'COMPLETED';
    live.lastEventMsg = 'All franchises have completed their rosters. Auction Complete!';
    auction.status = 'COMPLETED';
    auction.live_state = live;
    return auction;
  }

  const hasMainPool = players.some((p) => p.status === 'POOL');
  if (!hasMainPool && live.roundType === 'MAIN') {
    const unsoldList = players.filter((p) => p.status === 'UNSOLD');
    if (unsoldList.length > 0) {
      unsoldList.forEach((p) => {
        p.status = 'UNSOLD_QUEUE';
      });
      live.roundType = 'UNSOLD';
    }
  }

  const hasUnsoldQueue = players.some((p) => p.status === 'UNSOLD_QUEUE');
  if (!hasMainPool && !hasUnsoldQueue) {
    live.phase = 'COMPLETED';
    live.lastEventMsg = 'All players in Main Pool and Unsold List have been processed.';
    auction.status = 'COMPLETED';
    auction.live_state = live;
    return auction;
  }

  live.phase = 'IDLE';
  auction.status = live.roundType === 'UNSOLD' ? 'UNSOLD_ROUND' : 'LIVE';
  live.lastEventMsg = `${live.lastEventMsg || 'Lot settled.'} — Waiting for Management to present the next player.`;
  auction.live_state = live;
  return auction;
}

export function finalizePlayerSale(auction, winnerTeamId, finalPrice, viaRtm = false, nowMs = Date.now()) {
  const teams = Array.isArray(auction.teams) ? auction.teams : [];
  const players = Array.isArray(auction.players) ? auction.players : [];
  const live = auction.live_state || createDefaultLiveState();
  const currentPlayer = players.find((p) => p.id === live.currentPlayerId);
  const winnerTeam = teams.find((t) => t.id === winnerTeamId);

  if (!currentPlayer || !winnerTeam) {
    return advanceAfterLot(auction, nowMs);
  }

  const price = Math.max(0, Math.floor(Number(finalPrice) || 0));
  winnerTeam.purseRemaining = Math.max(0, (Number(winnerTeam.purseRemaining) || 0) - price);
  if (viaRtm) {
    winnerTeam.rtmCardsRemaining = Math.max(0, (Number(winnerTeam.rtmCardsRemaining) || 0) - 1);
    winnerTeam.rtmUsed = (Number(winnerTeam.rtmUsed) || 0) + 1;
  }

  currentPlayer.status = 'SOLD';
  currentPlayer.soldToTeamId = winnerTeam.id;
  currentPlayer.soldToTeamName = winnerTeam.name;
  currentPlayer.soldPrice = price;
  currentPlayer.viaRtm = Boolean(viaRtm);

  const label = viaRtm ? 'SOLD VIA RTM' : 'SOLD';
  live.lastEventMsg = `${label}: ${currentPlayer.name} → ${winnerTeam.name} for ${price.toLocaleString()} PTS!`;

  return advanceAfterLot(auction, nowMs);
}

export function markCurrentPlayerUnsold(auction, nowMs = Date.now()) {
  const players = Array.isArray(auction.players) ? auction.players : [];
  const live = auction.live_state || createDefaultLiveState();
  const currentPlayer = players.find((p) => p.id === live.currentPlayerId);

  if (currentPlayer) {
    if (live.roundType === 'UNSOLD') {
      currentPlayer.status = 'UNSOLD_FINAL';
      live.lastEventMsg = `UNSOLD (Final): ${currentPlayer.name} received no bids in the Unsold Pool.`;
    } else {
      currentPlayer.status = 'UNSOLD';
      live.lastEventMsg = `UNSOLD: ${currentPlayer.name} moved to the Unsold List for post-round re-entry.`;
    }
  }

  return advanceAfterLot(auction, nowMs);
}

export function settleCurrentLot(auction, nowMs = Date.now()) {
  const config = normalizeConfig(auction.config);
  const teams = Array.isArray(auction.teams) ? auction.teams : [];
  const players = Array.isArray(auction.players) ? auction.players : [];
  const live = auction.live_state || createDefaultLiveState();

  if ((live.phase !== 'BIDDING' && live.phase !== 'PAUSED') || !live.currentPlayerId) return auction;
  const currentPlayer = players.find((p) => p.id === live.currentPlayerId);
  if (!currentPlayer) return advanceAfterLot(auction, nowMs);

  if (!live.highestTeamId) {
    return markCurrentPlayerUnsold(auction, nowMs);
  }

  // Check RTM eligibility (released player whose previous franchise has RTM Card, slot, and budget)
  const prevTeamId = currentPlayer.previousTeamId;
  if (prevTeamId && prevTeamId !== live.highestTeamId) {
    const prevTeam = teams.find((t) => t.id === prevTeamId);
    if (prevTeam) {
      const metrics = computeTeamMetrics(prevTeam, players, config, live.roundType);
      if (metrics.rtmCardsRemaining > 0 && metrics.openSlots > 0 && metrics.purseRemaining > 0 && metrics.maxPermittedBid >= Number(live.currentBid)) {
        live.phase = 'RTM_PENDING';
        live.rtmTeamId = prevTeam.id;
        live.rtmTeamName = prevTeam.name;
        live.rtmOriginalBidderId = live.highestTeamId;
        live.rtmOriginalBid = Number(live.currentBid);
        live.rtmCounterAllowed = true;
        live.roundEndsAt = null;
        live.pausedRemainingSec = 0;
        live.lastEventMsg = `RTM TRIGGERED: ${prevTeam.name} (${metrics.rtmCardsRemaining} RTM card left) may use RTM and enter a custom amount (>= ${Number(live.currentBid).toLocaleString()} PTS) on ${currentPlayer.name}, or Decline so ${live.highestTeamName} keeps him.`;
        auction.live_state = live;
        return auction;
      }
    }
  }

  return finalizePlayerSale(auction, live.highestTeamId, live.currentBid, false, nowMs);
}

export function resolveTimerIfElapsed(auction, nowMs = Date.now()) {
  const live = auction?.live_state;
  if (!live || live.phase !== 'BIDDING' || !live.roundEndsAt) return { changed: false, auction };
  const endMs = new Date(live.roundEndsAt).getTime();
  if (!Number.isFinite(endMs) || nowMs < endMs) {
    return { changed: false, auction };
  }
  settleCurrentLot(auction, nowMs);
  return { changed: true, auction };
}

export function placeTeamBid(auction, teamId, nowMs = Date.now(), customAmount = null) {
  const config = normalizeConfig(auction.config);
  const teams = Array.isArray(auction.teams) ? auction.teams : [];
  const players = Array.isArray(auction.players) ? auction.players : [];
  const live = auction.live_state || createDefaultLiveState();

  if (live.phase !== 'BIDDING' || !live.currentPlayerId) {
    return { ok: false, status: 400, error: 'Bidding is not active right now.' };
  }

  const endMs = live.roundEndsAt ? new Date(live.roundEndsAt).getTime() : Infinity;
  if (Number.isFinite(endMs) && nowMs >= endMs) {
    settleCurrentLot(auction, nowMs);
    return { ok: false, status: 409, error: 'Timer expired for this lot.', settled: true };
  }

  const team = teams.find((t) => t.id === teamId);
  if (!team) return { ok: false, status: 404, error: 'Team not found.' };
  if (live.highestTeamId === team.id) {
    return { ok: false, status: 400, error: 'Your team already holds the highest bid.' };
  }

  const currentPlayer = players.find((p) => p.id === live.currentPlayerId);
  const metrics = computeTeamMetrics(team, players, config, live.roundType);
  if (metrics.openSlots <= 0) {
    return { ok: false, status: 400, error: `${team.name} squad is full (${config.squadSize}/${config.squadSize}). Bidding is locked.` };
  }
  if (metrics.purseRemaining <= 0) {
    return { ok: false, status: 400, error: `${team.name} purse is empty (0 PTS). Bidding is locked.` };
  }

  if (customAmount !== null && customAmount !== undefined && String(customAmount).trim() !== '') {
    return {
      ok: false,
      status: 400,
      error: 'Custom bid is only allowed when exercising an RTM Card. Normal bidding follows fixed bid slab increments.'
    };
  }

  const stepInfo = getBidStepInfo(live, currentPlayer, config);
  const nextBid = stepInfo.nextBidAmount;

  if (nextBid > metrics.maxPermittedBid) {
    return {
      ok: false,
      status: 400,
      error: `Bid (${nextBid.toLocaleString()} PTS) exceeds max permitted bid (${metrics.maxPermittedBid.toLocaleString()} PTS — ${metrics.reserveHeld.toLocaleString()} PTS mandatory reserve held).`
    };
  }

  live.currentBid = nextBid;
  live.highestTeamId = team.id;
  live.highestTeamName = team.name;
  live.bidHistory = [
    {
      teamId: team.id,
      teamName: team.name,
      teamTag: team.tag || team.name.slice(0, 4).toUpperCase(),
      teamColor: team.color || '#22d3ee',
      amount: nextBid,
      at: new Date(nowMs).toISOString()
    },
    ...(Array.isArray(live.bidHistory) ? live.bidHistory.slice(0, 29) : [])
  ];

  const resetSec = Math.max(5, Number(config.lotDurationSec) || 60);
  live.roundEndsAt = new Date(nowMs + resetSec * 1000).toISOString();
  live.lastEventMsg = `${team.name} bids ${nextBid.toLocaleString()} PTS for ${currentPlayer?.name || 'player'} — timer reset to ${resetSec}s.`;
  auction.live_state = live;

  return { ok: true, amount: nextBid };
}

export function sanitizePlayerPhoto(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: '' };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Invalid player image format.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: '' };
  }
  if (!/^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/.test(trimmed) || trimmed.length > 220000) {
    return {
      ok: false,
      error: 'Player photo must be a PNG, JPEG, or WebP image under 160 KB.'
    };
  }
  return { ok: true, value: trimmed };
}

export function fastMediaHash(str) {
  if (!str || typeof str !== 'string') return '';
  let h = 2166136261;
  const len = str.length;
  const step = Math.max(1, Math.floor(len / 96));
  for (let i = 0; i < len; i += step) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= str.charCodeAt(len - 1);
  h = Math.imul(h, 16777619);
  return `${len.toString(36)}_${(h >>> 0).toString(36)}`;
}

export function computeAuctionVersions(auction) {
  const config = normalizeConfig(auction?.config);
  const players = Array.isArray(auction?.players) ? auction.players : [];
  const teams = Array.isArray(auction?.teams) ? auction.teams : [];
  const poolSig =
    players
      .map(
        (p) =>
          `${p.id}:${p.status}:${p.soldToTeamId || ''}:${p.soldPrice || 0}:${p.name || ''}:${p.customBasePrice ?? ''}`
      )
      .join('|') +
    '||' +
    teams.map((t) => `${t.id}:${t.name}:${t.tag || ''}:${(t.preAddedPlayers || []).length}`).join('|');
  const mediaSig =
    fastMediaHash(config.branding?.cplLogoUrl) +
    '||' +
    teams.map((t) => `${t.id}:${fastMediaHash(t.logoUrl)}`).join('|') +
    '||' +
    players.map((p) => `${p.id}:${fastMediaHash(p.photoUrl)}`).join('|');
  return {
    poolVersion: fastMediaHash(poolSig) || '0',
    mediaVersion: fastMediaHash(mediaSig) || '0'
  };
}

export function sanitizeAuctionForClient(auction, authContext = { role: 'audience', claimedTeamId: null }, options = {}) {
  const config = normalizeConfig(auction.config);
  const players = Array.isArray(auction.players) ? auction.players : [];
  const teams = Array.isArray(auction.teams) ? auction.teams : [];
  const live = auction.live_state || createDefaultLiveState();
  const includeMedia = options?.includeMedia !== false;
  const cachedCurPhotoHash = typeof options?.curPhotoHash === 'string' ? options.curPhotoHash : '';
  const { poolVersion, mediaVersion } = computeAuctionVersions(auction);

  const rawCurrentPlayer = players.find((p) => p.id === live.currentPlayerId) || null;
  const stepInfo = getBidStepInfo(live, rawCurrentPlayer, config);

  const safeTeams = teams.map((t) => {
    const metrics = computeTeamMetrics(t, players, config, live.roundType);
    const activeSkills = metrics.roster.map((p) => p.activeSkill).filter(Boolean);
    const hasDuplicateSkill = activeSkills.length !== new Set(activeSkills.map((s) => s.toLowerCase())).size;
    const rawLogo = typeof t.logoUrl === 'string' ? t.logoUrl : '';
    const logoHash = fastMediaHash(rawLogo);
    const safeRoster = metrics.roster.map((rp) => {
      const rpPhoto = typeof rp?.photoUrl === 'string' ? rp.photoUrl : '';
      return {
        ...rp,
        hasPhoto: Boolean(rpPhoto),
        photoHash: fastMediaHash(rpPhoto),
        photoUrl: includeMedia ? rpPhoto : ''
      };
    });

    return {
      id: t.id,
      name: t.name,
      tag: t.tag || t.name.slice(0, 4).toUpperCase(),
      color: t.color || '#22d3ee',
      hasLogo: Boolean(rawLogo),
      logoHash,
      logoUrl: includeMedia ? rawLogo : '',
      purseTotal: Number(t.purseTotal) || config.purseCap,
      purseRemaining: metrics.purseRemaining,
      rtmCardsRemaining: metrics.rtmCardsRemaining,
      rtmUsed: Number(t.rtmUsed) || 0,
      hasOwnerPassword: Boolean(t.ownerPassHash),
      allowedBuys: metrics.allowedBuys,
      preAddedPlayers: metrics.preAddedPlayers,
      preAddedCount: metrics.preAddedCount,
      preFilledSlots: metrics.preFilledSlots,
      soldCount: metrics.soldCount,
      filledSlots: metrics.filledSlots,
      openSlots: metrics.openSlots,
      retainedCount: metrics.retainedCount,
      reserveSlots: metrics.reserveSlots,
      reserveHeld: metrics.reserveHeld,
      isBidLocked: metrics.isBidLocked,
      maxPermittedBid: metrics.maxPermittedBid,
      hasDuplicateSkill,
      roster: safeRoster
    };
  });

  const isAudienceViewer = (authContext?.role || 'audience') === 'audience';
  const safePlayers = players.map((p) => {
    if (isAudienceViewer && p.status === 'POOL') {
      return {
        id: p.id,
        status: 'POOL',
        orderIndex: p.orderIndex,
        name: '',
        uid: '',
        role: '',
        activeSkill: '',
        loadout: '',
        photoUrl: '',
        hasPhoto: false,
        photoHash: '',
        customBasePrice: null,
        previousTeamId: null,
        previousTeamName: '',
        previousPrice: 0,
        soldToTeamId: null,
        soldToTeamName: '',
        soldPrice: 0,
        viaRtm: false,
        effectiveBasePrice: 0
      };
    }
    const rawPhoto = typeof p.photoUrl === 'string' ? p.photoUrl : '';
    const photoHash = fastMediaHash(rawPhoto);
    return {
      ...p,
      hasPhoto: Boolean(rawPhoto),
      photoHash,
      photoUrl: includeMedia ? rawPhoto : '',
      effectiveBasePrice: getEffectivePlayerBasePrice(p, config, live.roundType)
    };
  });

  let safeCurrentPlayer = null;
  if (rawCurrentPlayer) {
    const rawCurPhoto = typeof rawCurrentPlayer.photoUrl === 'string' ? rawCurrentPlayer.photoUrl : '';
    const curPhotoHash = fastMediaHash(rawCurPhoto);
    const needInlineCurPhoto = includeMedia || (Boolean(rawCurPhoto) && curPhotoHash !== cachedCurPhotoHash);
    safeCurrentPlayer = {
      ...rawCurrentPlayer,
      hasPhoto: Boolean(rawCurPhoto),
      photoHash: curPhotoHash,
      photoUrl: needInlineCurPhoto ? rawCurPhoto : '',
      effectiveBasePrice: getEffectivePlayerBasePrice(rawCurrentPlayer, config, live.roundType)
    };
  }

  const cplLogoRaw = typeof config.branding?.cplLogoUrl === 'string' ? config.branding.cplLogoUrl : '';
  const safeConfig = {
    ...config,
    branding: {
      ...config.branding,
      hasCplLogo: Boolean(cplLogoRaw),
      cplLogoHash: fastMediaHash(cplLogoRaw),
      cplLogoUrl: includeMedia ? cplLogoRaw : ''
    }
  };

  const safeChat = Array.isArray(live.chatMessages)
    ? live.chatMessages
        .filter((m) => m && typeof m.text === 'string' && m.text.trim())
        .slice(-80)
        .map((m) => ({
          id: String(m.id || ''),
          displayName: String(m.displayName || 'Visitor'),
          role: m.role === 'management' ? 'management' : m.role === 'owner' ? 'owner' : 'audience',
          teamName: String(m.teamName || ''),
          teamTag: String(m.teamTag || ''),
          teamColor: /^#[0-9a-fA-F]{6}$/.test(String(m.teamColor || '')) ? String(m.teamColor) : '#22d3ee',
          text: String(m.text),
          at: m.at || ''
        }))
    : [];

  return {
    id: auction.id,
    title: auction.title,
    status: auction.status,
    updatedAt: auction.updated_at,
    serverNow: Date.now(),
    poolVersion,
    mediaVersion,
    mediaStripped: !includeMedia,
    viewerRole: authContext.role || 'audience',
    claimedTeamId: authContext.claimedTeamId || null,
    config: safeConfig,
    teams: safeTeams,
    players: safePlayers,
    liveState: {
      ...live,
      chatMessages: safeChat,
      nextBidAmount: stepInfo.nextBidAmount,
      nextBidIncrement: stepInfo.increment,
      nextBidTierLabel: stepInfo.tierLabel || '',
      isOpeningBid: stepInfo.isOpeningBid
    },
    currentPlayer: safeCurrentPlayer
  };
}

export function buildRealtimeBroadcastPayload(auction, eventType = 'state') {
  const config = normalizeConfig(auction.config);
  const players = Array.isArray(auction.players) ? auction.players : [];
  const teams = Array.isArray(auction.teams) ? auction.teams : [];
  const live = auction.live_state || createDefaultLiveState();
  const { poolVersion, mediaVersion } = computeAuctionVersions(auction);
  const rawCurPlayer = players.find((p) => p.id === live.currentPlayerId) || null;
  const stepInfo = getBidStepInfo(live, rawCurPlayer, config);

  const safeCurPlayer = rawCurPlayer
    ? {
        id: rawCurPlayer.id,
        status: rawCurPlayer.status,
        orderIndex: rawCurPlayer.orderIndex,
        name: rawCurPlayer.name || '',
        uid: rawCurPlayer.uid || '',
        role: rawCurPlayer.role || '',
        activeSkill: rawCurPlayer.activeSkill || '',
        loadout: rawCurPlayer.loadout || '',
        customBasePrice: rawCurPlayer.customBasePrice ?? null,
        previousTeamId: rawCurPlayer.previousTeamId || null,
        previousTeamName: rawCurPlayer.previousTeamName || '',
        previousPrice: Number(rawCurPlayer.previousPrice) || 0,
        soldToTeamId: rawCurPlayer.soldToTeamId || null,
        soldToTeamName: rawCurPlayer.soldToTeamName || '',
        soldPrice: Number(rawCurPlayer.soldPrice) || 0,
        viaRtm: Boolean(rawCurPlayer.viaRtm),
        photoUrl: '',
        hasPhoto: Boolean(rawCurPlayer.photoUrl),
        photoHash: fastMediaHash(rawCurPlayer.photoUrl),
        effectiveBasePrice: getEffectivePlayerBasePrice(rawCurPlayer, config, live.roundType)
      }
    : null;

  const compactTeams = teams.map((t) => {
    const metrics = computeTeamMetrics(t, players, config, live.roundType);
    const activeSkills = metrics.roster.map((p) => p.activeSkill).filter(Boolean);
    const hasDuplicateSkill = activeSkills.length !== new Set(activeSkills.map((s) => s.toLowerCase())).size;
    return {
      id: t.id,
      name: t.name,
      tag: t.tag || t.name.slice(0, 4).toUpperCase(),
      color: t.color || '#22d3ee',
      hasLogo: Boolean(t.logoUrl),
      logoHash: fastMediaHash(t.logoUrl),
      purseTotal: Number(t.purseTotal) || config.purseCap,
      purseRemaining: metrics.purseRemaining,
      rtmCardsRemaining: metrics.rtmCardsRemaining,
      rtmUsed: Number(t.rtmUsed) || 0,
      allowedBuys: metrics.allowedBuys,
      preAddedCount: metrics.preAddedCount,
      preFilledSlots: metrics.preFilledSlots,
      soldCount: metrics.soldCount,
      filledSlots: metrics.filledSlots,
      openSlots: metrics.openSlots,
      retainedCount: metrics.retainedCount,
      reserveSlots: metrics.reserveSlots,
      reserveHeld: metrics.reserveHeld,
      isBidLocked: metrics.isBidLocked,
      maxPermittedBid: metrics.maxPermittedBid,
      hasDuplicateSkill
    };
  });

  const safeChat = Array.isArray(live.chatMessages)
    ? live.chatMessages
        .filter((m) => m && typeof m.text === 'string' && m.text.trim())
        .slice(-30)
        .map((m) => ({
          id: String(m.id || ''),
          displayName: String(m.displayName || 'Visitor'),
          role: m.role === 'management' ? 'management' : m.role === 'owner' ? 'owner' : 'audience',
          teamName: String(m.teamName || ''),
          teamTag: String(m.teamTag || ''),
          teamColor: /^#[0-9a-fA-F]{6}$/.test(String(m.teamColor || '')) ? String(m.teamColor) : '#22d3ee',
          text: String(m.text),
          at: m.at || ''
        }))
    : [];

  return {
    v: auction.updated_at || new Date().toISOString(),
    serverNow: Date.now(),
    eventType,
    status: auction.status,
    title: auction.title,
    poolVersion,
    mediaVersion,
    liveState: {
      ...live,
      chatMessages: safeChat,
      nextBidAmount: stepInfo.nextBidAmount,
      nextBidIncrement: stepInfo.increment,
      nextBidTierLabel: stepInfo.tierLabel || '',
      isOpeningBid: stepInfo.isOpeningBid
    },
    currentPlayer: safeCurPlayer,
    teams: compactTeams
  };
}
