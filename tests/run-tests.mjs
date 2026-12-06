import test from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
process.env.SESSION_SECRET = 'test-super-secret-signing-key-32bytes';

import authActionHandler from '../api/auth/[action].js';
import googleAuthHandler from '../api/auth/google.js';
import tournamentsHandler from '../api/tournaments.js';
import registerSquadHandler from '../api/register-squad.js';
import scanGmailHandler from '../api/scan-gmail-payments.js';
import auctionHandler from '../api/auction.js';
import {
  normalizeConfig,
  presentNextPlayer,
  placeTeamBid,
  resolveTimerIfElapsed,
  sanitizeAuctionForClient
} from '../api/_lib/auction-engine.js';

const otpSendHandler = (req, res) => authActionHandler({ ...req, url: '/api/auth/otp-send', query: { ...(req.query || {}), action: 'otp-send' } }, res);
const otpVerifyHandler = (req, res) => authActionHandler({ ...req, url: '/api/auth/otp-verify', query: { ...(req.query || {}), action: 'otp-verify' } }, res);
const completeProfileHandler = (req, res) => authActionHandler({ ...req, url: '/api/auth/complete-profile', query: { ...(req.query || {}), action: 'complete-profile' } }, res);
const meHandler = (req, res) => authActionHandler({ ...req, url: '/api/auth/me', query: { ...(req.query || {}), action: 'me' } }, res);
const logoutHandler = (req, res) => authActionHandler({ ...req, url: '/api/auth/logout', query: { ...(req.query || {}), action: 'logout' } }, res);

function createReq({
  method = 'GET',
  url = '/api/test',
  headers = {},
  body = undefined,
  query = {},
  ip = '203.0.113.10'
} = {}) {
  return {
    method,
    url,
    query,
    body,
    socket: { remoteAddress: ip },
    headers: {
      host: 'vortex.example.com',
      origin: 'https://vortex.example.com',
      'x-forwarded-proto': 'https',
      ...headers
    }
  };
}

function createRes() {
  const headers = {};
  return {
    statusCode: 200,
    headers,
    body: null,
    ended: false,
    setHeader(name, value) {
      headers[String(name).toLowerCase()] = value;
    },
    getHeader(name) {
      return headers[String(name).toLowerCase()];
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    end(payload) {
      this.ended = true;
      if (payload !== undefined) this.body = payload;
      return this;
    }
  };
}

function extractCookiesHeader(res) {
  const raw = res.getHeader('set-cookie');
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list
    .map((entry) => String(entry).split(';')[0].trim())
    .filter((pair) => {
      const idx = pair.indexOf('=');
      return idx > 0 && pair.slice(idx + 1).length > 0;
    })
    .join('; ');
}

function mergeCookies(existing, res) {
  const map = new Map();
  for (const part of String(existing || '').split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) map.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
  }
  const raw = res.getHeader('set-cookie');
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const entry of list) {
    const pair = String(entry).split(';')[0].trim();
    const eq = pair.indexOf('=');
    if (eq > 0) {
      const k = pair.slice(0, eq);
      const v = pair.slice(eq + 1);
      if (!v) map.delete(k);
      else map.set(k, v);
    }
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function createMemorySupabase() {
  const db = {
    otp_challenges: [],
    user_profiles: [],
    tournaments: [],
    organizer_integrations: [],
    sms_alerts: [],
    auctions: [],
    auction_voice_peers: [],
    auction_voice_signals: []
  };
  const broadcasts = [];
  let nextTourneyId = 100;
  let nextVoiceSigId = 1;

  const originalFetch = global.fetch;

  function makeJsonRes(status, data) {
    return {
      ok: status >= 200 && status < 300,
      status,
      async json() {
        return JSON.parse(JSON.stringify(data));
      },
      async text() {
        return typeof data === 'string' ? data : JSON.stringify(data);
      }
    };
  }

  function applyFilter(rows, urlObj) {
    return rows.filter((row) => {
      for (const [k, v] of urlObj.searchParams.entries()) {
        if (k === 'select' || k === 'order' || k === 'on_conflict') continue;
        if (v.startsWith('eq.')) {
          const target = v.slice(3);
          if (String(row[k]) !== String(target)) return false;
        }
      }
      return true;
    });
  }

  global.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr.includes('/realtime/v1/api/broadcast')) {
      const parsed = init.body ? JSON.parse(init.body) : null;
      if (parsed && Array.isArray(parsed.messages)) {
        for (const msg of parsed.messages) {
          broadcasts.push(JSON.parse(JSON.stringify(msg)));
        }
      }
      return makeJsonRes(202, { ok: true });
    }
    if (!urlStr.includes('/rest/v1/')) {
      return originalFetch(url, init);
    }
    const urlObj = new URL(urlStr);
    const table = urlObj.pathname.split('/rest/v1/')[1];
    const method = String(init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;

    if (!db[table]) {
      return makeJsonRes(404, { error: 'Unknown table ' + table });
    }

    if (method === 'GET') {
      return makeJsonRes(200, applyFilter(db[table], urlObj));
    }

    if (method === 'POST') {
      if (table === 'otp_challenges' && urlObj.searchParams.get('on_conflict') === 'phone') {
        const idx = db.otp_challenges.findIndex((r) => r.phone === body.phone);
        if (idx >= 0) db.otp_challenges[idx] = { ...db.otp_challenges[idx], ...body };
        else db.otp_challenges.push({ ...body });
        return makeJsonRes(201, [body]);
      }
      if (table === 'auction_voice_peers' && urlObj.searchParams.get('on_conflict') === 'peer_id') {
        const idx = db.auction_voice_peers.findIndex((r) => r.peer_id === body.peer_id);
        if (idx >= 0) db.auction_voice_peers[idx] = { ...db.auction_voice_peers[idx], ...body };
        else db.auction_voice_peers.push({ ...body });
        return makeJsonRes(201, [{ ...body }]);
      }
      if (table === 'auction_voice_signals') {
        const record = { id: nextVoiceSigId++, created_at: new Date().toISOString(), ...body };
        db.auction_voice_signals.push(record);
        return makeJsonRes(201, [record]);
      }
      if (table === 'tournaments') {
        const record = { id: nextTourneyId++, ...body };
        db.tournaments.push(record);
        return makeJsonRes(201, [record]);
      }
      const record = { ...body };
      db[table].push(record);
      return makeJsonRes(201, [record]);
    }

    if (method === 'PATCH') {
      const matched = applyFilter(db[table], urlObj);
      const updated = [];
      for (const row of matched) {
        Object.assign(row, body);
        updated.push({ ...row });
      }
      const preferHdr = String(init.headers?.Prefer || init.headers?.prefer || '').toLowerCase();
      if (preferHdr.includes('return=minimal')) {
        return {
          ok: true,
          status: 204,
          async json() {
            return null;
          },
          async text() {
            return '';
          }
        };
      }
      return makeJsonRes(200, updated);
    }

    if (method === 'DELETE') {
      const matchedSet = new Set(applyFilter(db[table], urlObj));
      db[table] = db[table].filter((r) => !matchedSet.has(r));
      return makeJsonRes(200, []);
    }

    return makeJsonRes(400, { error: 'Unsupported method' });
  };

  return {
    db,
    broadcasts,
    restore() {
      global.fetch = originalFetch;
    }
  };
}

test('otp-send fails closed (503) when no SMS gateway or OTP_DEV_ECHO is configured', async () => {
  const mem = createMemorySupabase();
  delete process.env.OTP_DEV_ECHO;
  delete process.env.OTP_WEBHOOK_URL;
  delete process.env.TWILIO_ACCOUNT_SID;
  delete process.env.FAST2SMS_API_KEY;
  delete process.env.MSG91_AUTH_KEY;

  try {
    const req = createReq({
      method: 'POST',
      url: '/api/auth/otp-send',
      ip: '198.51.100.1',
      body: { phone: '9876543210' }
    });
    const res = createRes();
    await otpSendHandler(req, res);
    assert.equal(res.statusCode, 503);
    assert.match(res.body.error, /No SMS OTP gateway/i);
  } finally {
    mem.restore();
  }
});

test('Mobile OTP flow enforces cooldown, lockout after 5 bad codes, single-use invalidation, and immutable roles', async () => {
  const mem = createMemorySupabase();
  process.env.OTP_DEV_ECHO = 'true';

  try {
    // 1. Send OTP to new player number
    const sendReq1 = createReq({
      method: 'POST',
      url: '/api/auth/otp-send',
      ip: '198.51.100.2',
      body: { phone: '9123456789' }
    });
    const sendRes1 = createRes();
    await otpSendHandler(sendReq1, sendRes1);
    assert.equal(sendRes1.statusCode, 200);
    assert.equal(sendRes1.body.success, true);
    assert.match(sendRes1.body.devOtp, /^\d{6}$/);
    const otp1 = sendRes1.body.devOtp;

    // 2. Immediate resend hits 30s cooldown (429)
    const sendResCooldown = createRes();
    await otpSendHandler(
      createReq({ method: 'POST', url: '/api/auth/otp-send', ip: '198.51.100.2', body: { phone: '+919123456789' } }),
      sendResCooldown
    );
    assert.equal(sendResCooldown.statusCode, 429);

    // 3. Wrong OTP verify x4 -> 401, then 5th failure -> 429 Lockout
    const wrongOtp = otp1 === '000000' ? '111111' : '000000';
    for (let i = 1; i <= 4; i++) {
      const r = createRes();
      await otpVerifyHandler(
        createReq({ method: 'POST', url: '/api/auth/otp-verify', body: { phone: '9123456789', otp: wrongOtp } }),
        r
      );
      assert.equal(r.statusCode, 401);
    }
    const rLock = createRes();
    await otpVerifyHandler(
      createReq({ method: 'POST', url: '/api/auth/otp-verify', body: { phone: '9123456789', otp: wrongOtp } }),
      rLock
    );
    assert.equal(rLock.statusCode, 429);

    // Even the real OTP is now blocked while locked
    const rLockedValid = createRes();
    await otpVerifyHandler(
      createReq({ method: 'POST', url: '/api/auth/otp-verify', body: { phone: '9123456789', otp: otp1 } }),
      rLockedValid
    );
    assert.equal(rLockedValid.statusCode, 429);

    // Clear lock on challenge to test valid single-use flow + onboarding
    mem.db.otp_challenges[0].locked_until = null;
    mem.db.otp_challenges[0].attempts = 0;

    const verifyRes = createRes();
    await otpVerifyHandler(
      createReq({ method: 'POST', url: '/api/auth/otp-verify', body: { phone: '9123456789', otp: otp1 } }),
      verifyRes
    );
    assert.equal(verifyRes.statusCode, 200);
    assert.equal(verifyRes.body.needsProfile, true);
    let cookieJar = mergeCookies('', verifyRes);
    assert.match(cookieJar, /vtx_onboarding=/);

    // Reusing the same OTP must fail (single-use deleted)
    const replayRes = createRes();
    await otpVerifyHandler(
      createReq({ method: 'POST', url: '/api/auth/otp-verify', body: { phone: '9123456789', otp: otp1 } }),
      replayRes
    );
    assert.equal(replayRes.statusCode, 400);

    // 4. Check /api/auth/me shows needsProfile while only onboarding cookie is set
    const meOnboardingRes = createRes();
    await meHandler(createReq({ method: 'GET', url: '/api/auth/me', headers: { cookie: cookieJar } }), meOnboardingRes);
    assert.equal(meOnboardingRes.statusCode, 200);
    assert.equal(meOnboardingRes.body.authenticated, false);
    assert.equal(meOnboardingRes.body.needsProfile, true);

    // 5. Complete profile as Player
    const profileRes = createRes();
    await completeProfileHandler(
      createReq({
        method: 'POST',
        url: '/api/auth/complete-profile',
        headers: { cookie: cookieJar },
        body: { display_name: 'PlayerOne', gamer_uid: '551122', preferred_game: 'Free Fire MAX', role: 'player' }
      }),
      profileRes
    );
    assert.equal(profileRes.statusCode, 200);
    assert.equal(profileRes.body.authenticated, true);
    assert.equal(profileRes.body.user.role, 'player');
    cookieJar = mergeCookies(cookieJar, profileRes);
    assert.match(cookieJar, /vtx_session=/);
    assert.doesNotMatch(cookieJar, /vtx_onboarding=/);

    // 6. Attempt privilege escalation (player posts role: 'organizer' on complete-profile) -> role stays 'player'
    const escalateRes = createRes();
    await completeProfileHandler(
      createReq({
        method: 'POST',
        url: '/api/auth/complete-profile',
        headers: { cookie: cookieJar },
        body: { display_name: 'PlayerOneEdited', gamer_uid: '551122', role: 'organizer' }
      }),
      escalateRes
    );
    assert.equal(escalateRes.statusCode, 200);
    assert.equal(escalateRes.body.user.role, 'player');
    assert.equal(mem.db.user_profiles[0].role, 'player');

    // 7. Logout clears cookies
    const logoutRes = createRes();
    await logoutHandler(
      createReq({ method: 'POST', url: '/api/auth/logout', headers: { cookie: cookieJar } }),
      logoutRes
    );
    assert.equal(logoutRes.statusCode, 200);
    cookieJar = mergeCookies(cookieJar, logoutRes);
    assert.equal(cookieJar, '');
  } finally {
    delete process.env.OTP_DEV_ECHO;
    mem.restore();
  }
});

test('Strict RBAC: Players cannot create/edit/delete tournaments or access Gmail scanner; Owner Organizers can; Guests/Cross-Organizers blocked', async () => {
  const mem = createMemorySupabase();
  process.env.OTP_DEV_ECHO = 'true';

  async function onboardMobileUser(phone, displayName, role, ip) {
    const sendR = createRes();
    await otpSendHandler(createReq({ method: 'POST', ip, body: { phone } }), sendR);
    assert.equal(sendR.statusCode, 200);

    const verR = createRes();
    await otpVerifyHandler(createReq({ method: 'POST', ip, body: { phone, otp: sendR.body.devOtp } }), verR);
    assert.equal(verR.statusCode, 200);
    const onboardCookie = extractCookiesHeader(verR);

    const profR = createRes();
    await completeProfileHandler(
      createReq({
        method: 'POST',
        ip,
        headers: { cookie: onboardCookie },
        body: { display_name: displayName, gamer_uid: '9001', role }
      }),
      profR
    );
    assert.equal(profR.statusCode, 200);
    return {
      cookie: extractCookiesHeader(profR),
      user: profR.body.user
    };
  }

  try {
    const player = await onboardMobileUser('9800000001', 'SquadPlayer', 'player', '198.51.100.11');
    const orgA = await onboardMobileUser('9800000002', 'HostAlpha', 'organizer', '198.51.100.12');
    const orgB = await onboardMobileUser('9800000003', 'HostBravo', 'organizer', '198.51.100.13');

    // Guest cannot create tournament (401)
    const guestCreate = createRes();
    await tournamentsHandler(
      createReq({ method: 'POST', url: '/api/tournaments', body: { title: 'Guest Cup' } }),
      guestCreate
    );
    assert.equal(guestCreate.statusCode, 401);

    // Player cannot create tournament (403)
    const playerCreate = createRes();
    await tournamentsHandler(
      createReq({ method: 'POST', url: '/api/tournaments', headers: { cookie: player.cookie }, body: { title: 'Player Cup' } }),
      playerCreate
    );
    assert.equal(playerCreate.statusCode, 403);

    // Organizer A creates paid tournament (201)
    const orgACreate = createRes();
    await tournamentsHandler(
      createReq({
        method: 'POST',
        url: '/api/tournaments',
        headers: { cookie: orgA.cookie },
        body: {
          title: 'Vortex Global Open',
          slots: 12,
          placement_points: {
            _meta: { entryType: 'PAID', entryFee: 100, upiId: 'alpha@okaxis' }
          },
          matches: [
            { id: 1, title: 'Match 1', roomId: '998877', roomPass: 'SECRET99', status: 'LIVE', scores: [] }
          ]
        }
      }),
      orgACreate
    );
    assert.equal(orgACreate.statusCode, 201);
    const createdId = orgACreate.body.tournament.id;

    // Cross-organizer B cannot PATCH or DELETE Org A's tournament (403)
    const orgBPatch = createRes();
    await tournamentsHandler(
      createReq({
        method: 'PATCH',
        url: `/api/tournaments?id=${createdId}`,
        query: { id: String(createdId) },
        headers: { cookie: orgB.cookie },
        body: { title: 'Hijacked' }
      }),
      orgBPatch
    );
    assert.equal(orgBPatch.statusCode, 403);

    const orgBDel = createRes();
    await tournamentsHandler(
      createReq({
        method: 'DELETE',
        url: `/api/tournaments?id=${createdId}`,
        query: { id: String(createdId) },
        headers: { cookie: orgB.cookie }
      }),
      orgBDel
    );
    assert.equal(orgBDel.statusCode, 403);

    // Player cannot PATCH tournament (403)
    const playerPatch = createRes();
    await tournamentsHandler(
      createReq({
        method: 'PATCH',
        url: `/api/tournaments?id=${createdId}`,
        query: { id: String(createdId) },
        headers: { cookie: player.cookie },
        body: { title: 'Player Hack' }
      }),
      playerPatch
    );
    assert.equal(playerPatch.statusCode, 403);

    // Public GET strips secret room credentials from unauthenticated guests
    const guestGet = createRes();
    await tournamentsHandler(createReq({ method: 'GET', url: '/api/tournaments' }), guestGet);
    assert.equal(guestGet.statusCode, 200);
    assert.equal(guestGet.body.tournaments[0].matches[0].roomId, '');
    assert.equal(guestGet.body.tournaments[0].matches[0].roomPass, '');

    // Owner Organizer GET receives real room credentials
    const orgAGet = createRes();
    await tournamentsHandler(
      createReq({ method: 'GET', url: '/api/tournaments', headers: { cookie: orgA.cookie } }),
      orgAGet
    );
    assert.equal(orgAGet.statusCode, 200);
    assert.equal(orgAGet.body.tournaments[0].matches[0].roomId, '998877');
    assert.equal(orgAGet.body.tournaments[0].matches[0].roomPass, 'SECRET99');

    // Player CAN register a squad using vtx_session cookie (no legacy Bearer JWT required)
    const regRes = createRes();
    await registerSquadHandler(
      createReq({
        method: 'POST',
        url: '/api/register-squad',
        headers: { cookie: player.cookie },
        body: {
          tourneyId: String(createdId),
          mode: 'register',
          squadName: 'Phoenix Rising',
          squadTag: 'PHX',
          leaderName: 'Player One',
          leaderIGN: 'SquadPlayer',
          leaderUID: '9001',
          whatsapp: '+919800000001',
          p2IGN: 'PhoenixTwo',
          p2UID: '9002',
          utr: '445566778899'
        }
      }),
      regRes
    );
    assert.equal(regRes.statusCode, 200);
    assert.equal(regRes.body.success, true);

    // CSRF origin rejection on state-changing endpoints
    const csrfReg = createRes();
    await registerSquadHandler(
      createReq({
        method: 'POST',
        url: '/api/register-squad',
        headers: { cookie: player.cookie, origin: 'https://evil.example' },
        body: { tourneyId: String(createdId), squadName: 'Evil' }
      }),
      csrfReg
    );
    assert.equal(csrfReg.statusCode, 403);

    // Non-organizers blocked from Google OAuth init & Gmail payment scanner
    const playerGoogle = createRes();
    await googleAuthHandler(
      createReq({ method: 'GET', url: '/api/auth/google', headers: { cookie: player.cookie } }),
      playerGoogle
    );
    assert.equal(playerGoogle.statusCode, 403);

    const playerGmail = createRes();
    await scanGmailHandler(
      createReq({ method: 'POST', url: '/api/scan-gmail-payments', headers: { cookie: player.cookie }, body: {} }),
      playerGmail
    );
    assert.equal(playerGmail.statusCode, 403);

    // Owner Organizer CAN DELETE tournament (200)
    const orgADel = createRes();
    await tournamentsHandler(
      createReq({
        method: 'DELETE',
        url: `/api/tournaments?id=${createdId}`,
        query: { id: String(createdId) },
        headers: { cookie: orgA.cookie }
      }),
      orgADel
    );
    assert.equal(orgADel.statusCode, 200);
    assert.equal(mem.db.tournaments.length, 0);
  } finally {
    delete process.env.OTP_DEV_ECHO;
    mem.restore();
  }
});

test('Mega Auction: Password-protected Management, Owner Team Claim (Team Dhurandhar), Audience isolation, Reserve Formula & IPL RTM + Unsold Re-Entry', async () => {
  const mem = createMemorySupabase();

  try {
    // 1. Create Auction with custom Management Password + CPL Rulebook Preset (editable anytime)
    const aucCreateRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: {
          action: 'create-auction',
          title: 'CPL Season 4 Mega Auction',
          managementPassword: 'MgmtSecret#2026',
          useCplPreset: true
        }
      }),
      aucCreateRes
    );
    assert.equal(aucCreateRes.statusCode, 201);
    const aucId = aucCreateRes.body.auction.id;
    const mgmtCookie = extractCookiesHeader(aucCreateRes);
    assert.equal(aucCreateRes.body.auction.viewerRole, 'management');

    // Verify password hashes are NEVER leaked on public Audience GET
    const audGet = createRes();
    await auctionHandler(createReq({ method: 'GET', url: `/api/auction?id=${aucId}`, query: { id: aucId } }), audGet);
    assert.equal(audGet.statusCode, 200);
    assert.equal(audGet.body.auction.viewerRole, 'audience');
    assert.equal(audGet.body.auction.management_pass_hash, undefined);

    // Audience cannot mutate rules or bid (403)
    const audMutate = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', body: { action: 'update-config', auctionId: aucId, title: 'Hacked' } }),
      audMutate
    );
    assert.equal(audMutate.statusCode, 403);

    const audBid = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', body: { action: 'place-bid', auctionId: aucId } }),
      audBid
    );
    assert.equal(audBid.statusCode, 403);

    // 2. Management creates Team Dhurandhar & Team Phoenix with Owner Passwords
    const addDhu = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'upsert-team',
          auctionId: aucId,
          name: 'Team Dhurandhar',
          tag: 'DHU',
          ownerPassword: 'dhu-pass-99'
        }
      }),
      addDhu
    );
    assert.equal(addDhu.statusCode, 200);
    const dhuTeam = addDhu.body.auction.teams.find((t) => t.name === 'Team Dhurandhar');
    assert.ok(dhuTeam);
    assert.equal(dhuTeam.ownerPassHash, undefined);
    assert.equal(dhuTeam.hasOwnerPassword, true);
    assert.equal(dhuTeam.maxPermittedBid, 54000); // 60,000 - (3 remaining slots * 2,000)

    const addPhx = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'upsert-team',
          auctionId: aucId,
          name: 'Team Phoenix',
          tag: 'PHX',
          ownerPassword: 'phx-pass-88'
        }
      }),
      addPhx
    );
    assert.equal(addPhx.statusCode, 200);
    const phxTeam = addPhx.body.auction.teams.find((t) => t.name === 'Team Phoenix');

    // 3. Management unlocks custom pricing check: set custom base price on Player 1 (unsold test), release Player 2 (RTM test), retain Player 3 on Dhurandhar
    const addPlayersRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'add-players',
          auctionId: aucId,
          players: [
            { name: 'Skip_Guy', uid: '101', role: 'Flex', activeSkill: 'Alok', loadout: 'Bonfire' },
            {
              name: 'Released_Star',
              uid: '102',
              role: 'Rusher',
              activeSkill: 'Tatsuya',
              loadout: 'Armor Crate',
              customBasePrice: 2000,
              previousTeamId: dhuTeam.id,
              previousPrice: 12000
            },
            {
              name: 'Retained_Cap',
              uid: '103',
              role: 'IGL',
              activeSkill: 'K',
              loadout: 'Supply Crate',
              previousTeamId: dhuTeam.id,
              previousPrice: 10000
            }
          ]
        }
      }),
      addPlayersRes
    );
    assert.equal(addPlayersRes.statusCode, 200);
    const skipGuy = addPlayersRes.body.auction.players.find((p) => p.name === 'Skip_Guy');
    const releasedStar = addPlayersRes.body.auction.players.find((p) => p.name === 'Released_Star');
    const retainedPlayer = addPlayersRes.body.auction.players.find((p) => p.name === 'Retained_Cap');

    // Retain Retained_Cap on Team Dhurandhar (deducts 10,000 PTS -> 50,000 left; 3 open slots -> 4,000 reserve -> 46,000 max bid)
    const retainRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'edit-player',
          auctionId: aucId,
          playerId: retainedPlayer.id,
          retainForTeamId: dhuTeam.id,
          retainCost: 10000
        }
      }),
      retainRes
    );
    assert.equal(retainRes.statusCode, 200);
    const dhuAfterRetain = retainRes.body.auction.teams.find((t) => t.id === dhuTeam.id);
    assert.equal(dhuAfterRetain.purseRemaining, 50000);
    assert.equal(dhuAfterRetain.filledSlots, 1);
    assert.equal(dhuAfterRetain.reserveHeld, 4000);
    assert.equal(dhuAfterRetain.maxPermittedBid, 46000);

    // 4. Visitor claims Team Dhurandhar using its password (wrong password fails 401; correct succeeds)
    const badClaim = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: { action: 'unlock-owner', auctionId: aucId, teamName: 'Team Dhurandhar', password: 'wrong' }
      }),
      badClaim
    );
    assert.equal(badClaim.statusCode, 401);

    const claimDhu = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: { action: 'unlock-owner', auctionId: aucId, teamName: 'Team Dhurandhar', password: 'dhu-pass-99' }
      }),
      claimDhu
    );
    assert.equal(claimDhu.statusCode, 200);
    assert.equal(claimDhu.body.viewerRole, 'owner');
    assert.equal(claimDhu.body.claimedTeamId, dhuTeam.id);
    const dhuCookie = extractCookiesHeader(claimDhu);

    const claimPhx = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: { action: 'unlock-owner', auctionId: aucId, teamId: phxTeam.id, password: 'phx-pass-88' }
      }),
      claimPhx
    );
    assert.equal(claimPhx.statusCode, 200);
    const phxCookie = extractCookiesHeader(claimPhx);

    // 5. Management starts floor in IDLE -> manually presents Skip_Guy -> marks UNSOLD -> stays IDLE -> manually presents Released_Star
    const startRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'control-auction', auctionId: aucId, command: 'START' }
      }),
      startRes
    );
    assert.equal(startRes.statusCode, 200);
    assert.equal(startRes.body.auction.status, 'LIVE');
    assert.equal(startRes.body.auction.liveState.phase, 'IDLE');
    assert.equal(startRes.body.auction.currentPlayer, null);

    const presentSkipRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'control-auction', auctionId: aucId, command: 'JUMP_PLAYER', playerId: skipGuy.id }
      }),
      presentSkipRes
    );
    assert.equal(presentSkipRes.statusCode, 200);
    assert.equal(presentSkipRes.body.auction.currentPlayer.name, 'Skip_Guy');
    assert.equal(presentSkipRes.body.auction.liveState.nextBidAmount, 2000);

    const unsoldCmd = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'control-auction', auctionId: aucId, command: 'FORCE_UNSOLD' }
      }),
      unsoldCmd
    );
    assert.equal(unsoldCmd.statusCode, 200);
    assert.equal(unsoldCmd.body.auction.liveState.phase, 'IDLE');
    assert.equal(unsoldCmd.body.auction.currentPlayer, null);

    const presentStarRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'control-auction', auctionId: aucId, command: 'JUMP_PLAYER', playerId: releasedStar.id }
      }),
      presentStarRes
    );
    assert.equal(presentStarRes.statusCode, 200);
    assert.equal(presentStarRes.body.auction.currentPlayer.name, 'Released_Star');

    // 6. Phoenix opens bidding at 2,000 -> Dhurandhar bids 2,500 (+500 slab) -> Phoenix raises to 3,000
    const bidPhx1 = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: phxCookie },
        body: { action: 'place-bid', auctionId: aucId }
      }),
      bidPhx1
    );
    assert.equal(bidPhx1.statusCode, 200);
    assert.equal(bidPhx1.body.amount, 2000);

    const bidDhu1 = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: dhuCookie },
        body: { action: 'place-bid', auctionId: aucId }
      }),
      bidDhu1
    );
    assert.equal(bidDhu1.statusCode, 200);
    assert.equal(bidDhu1.body.amount, 2500);

    // Custom bids during normal BIDDING phase are rejected (400 — allowed only during RTM_COUNTER)
    for (const badCustom of [2700, 3500, 56000]) {
      const badCustomRes = createRes();
      await auctionHandler(
        createReq({
          method: 'POST',
          url: '/api/auction',
          headers: { cookie: phxCookie },
          body: { action: 'place-bid', auctionId: aucId, customAmount: badCustom }
        }),
        badCustomRes
      );
      assert.equal(badCustomRes.statusCode, 400);
    }

    // Valid standard slab increment bid by Phoenix to 3,000 PTS (+500 slab)
    const bidPhx2 = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: phxCookie },
        body: { action: 'place-bid', auctionId: aucId }
      }),
      bidPhx2
    );
    assert.equal(bidPhx2.statusCode, 200);
    assert.equal(bidPhx2.body.amount, 3000);

    // 7. Management clicks NEXT_PLAYER (or timer expires) -> Released_Star enters RTM_PENDING for Team Dhurandhar!
    const triggerRtm = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'control-auction', auctionId: aucId, command: 'NEXT_PLAYER' }
      }),
      triggerRtm
    );
    assert.equal(triggerRtm.statusCode, 200);
    assert.equal(triggerRtm.body.auction.liveState.phase, 'RTM_PENDING');
    assert.equal(triggerRtm.body.auction.liveState.rtmTeamId, dhuTeam.id);

    // Phoenix CANNOT respond to Dhurandhar's RTM prompt (403)
    const phxCheatRtm = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: phxCookie },
        body: { action: 'rtm-decision', auctionId: aucId, decision: 'DECLINE' }
      }),
      phxCheatRtm
    );
    assert.equal(phxCheatRtm.statusCode, 403);

    // Dhurandhar uses RTM Card with custom amount 4,000 -> enters RTM_FINAL -> Dhurandhar CANNOT click YES/NO (403) -> Phoenix (Buyer) chooses NO -> SOLD VIA RTM AND auto-transitions to UNSOLD POOL RE-ENTRY (Skip_Guy at 2,000 PTS)!
    const dhuOffer = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: dhuCookie },
        body: { action: 'rtm-decision', auctionId: aucId, decision: 'EXERCISE', customAmount: 4000 }
      }),
      dhuOffer
    );
    assert.equal(dhuOffer.statusCode, 200);
    assert.equal(dhuOffer.body.auction.liveState.phase, 'RTM_FINAL');
    assert.equal(dhuOffer.body.auction.liveState.currentBid, 4000);

    // RTM Franchise (Dhurandhar) CANNOT see or submit YES/NO in RTM_FINAL (403)
    const dhuCheatFinal = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: dhuCookie },
        body: { action: 'rtm-decision', auctionId: aucId, decision: 'NO' }
      }),
      dhuCheatFinal
    );
    assert.equal(dhuCheatFinal.statusCode, 403);

    // Only Winning Buyer (Phoenix) responds YES/NO in RTM_FINAL -> NO gives player to Dhurandhar via RTM at 4,000
    const phxBuyerNo = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: phxCookie },
        body: { action: 'rtm-decision', auctionId: aucId, decision: 'NO' }
      }),
      phxBuyerNo
    );
    assert.equal(phxBuyerNo.statusCode, 200);
    const soldStar = phxBuyerNo.body.auction.players.find((p) => p.name === 'Released_Star');
    assert.equal(soldStar.status, 'SOLD');
    assert.equal(soldStar.viaRtm, true);
    assert.equal(soldStar.soldToTeamId, dhuTeam.id);
    assert.equal(soldStar.soldPrice, 4000);

    // Strict manual presentation: returns to IDLE after RTM completion without auto-presenting Skip_Guy
    assert.equal(phxBuyerNo.body.auction.liveState.phase, 'IDLE');
    assert.equal(phxBuyerNo.body.auction.currentPlayer, null);

    // Manually present UNSOLD Skip_Guy -> enters UNSOLD_ROUND at full base price (2,000 PTS)!
    const presentUnsoldSkip = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'control-auction', auctionId: aucId, command: 'JUMP_PLAYER', playerId: skipGuy.id }
      }),
      presentUnsoldSkip
    );
    assert.equal(presentUnsoldSkip.statusCode, 200);
    assert.equal(presentUnsoldSkip.body.auction.status, 'UNSOLD_ROUND');
    assert.equal(presentUnsoldSkip.body.auction.liveState.roundType, 'UNSOLD');
    assert.equal(presentUnsoldSkip.body.auction.currentPlayer.name, 'Skip_Guy');
    assert.equal(presentUnsoldSkip.body.auction.liveState.basePrice, 2000);

    // Verify Team Dhurandhar purse & RTM cards consumed cleanly (50,000 - 4,000 = 46,000; 0 RTM left)
    const finalDhu = presentUnsoldSkip.body.auction.teams.find((t) => t.id === dhuTeam.id);
    assert.equal(finalDhu.purseRemaining, 46000);
    assert.equal(finalDhu.rtmCardsRemaining, 0);

    // 8. Audience can send whitelisted crowd emoji reaction; invalid payload rejected
    const rxOk = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', body: { action: 'send-reaction', auctionId: aucId, emoji: '🔥' } }),
      rxOk
    );
    assert.equal(rxOk.statusCode, 200);
    assert.equal(rxOk.body.auction.liveState.reactions.at(-1).emoji, '🔥');

    const rxBad = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', body: { action: 'send-reaction', auctionId: aucId, emoji: '<script>' } }),
      rxBad
    );
    assert.equal(rxBad.statusCode, 400);

    // 9. Device Player Photo Upload, Rejection of SVG/Oversized Images, and Edit/Clear
    const validPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const addPhotoOk = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'add-players',
          auctionId: aucId,
          player: {
            name: 'Photo_Star',
            uid: '77889900',
            role: 'Rusher',
            photoUrl: validPng
          }
        }
      }),
      addPhotoOk
    );
    assert.equal(addPhotoOk.statusCode, 200);
    const addedPhotoPlayer = addPhotoOk.body.auction.players.find((p) => p.name === 'Photo_Star');
    assert.ok(addedPhotoPlayer, 'Added player with valid photo should exist');
    assert.equal(addedPhotoPlayer.photoUrl, validPng);

    const addPhotoSvg = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'add-players',
          auctionId: aucId,
          player: {
            name: 'Svg_Bad',
            photoUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='
          }
        }
      }),
      addPhotoSvg
    );
    assert.equal(addPhotoSvg.statusCode, 400);

    const addPhotoBig = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'add-players',
          auctionId: aucId,
          player: {
            name: 'Big_Bad',
            photoUrl: 'data:image/jpeg;base64,' + 'A'.repeat(230000)
          }
        }
      }),
      addPhotoBig
    );
    assert.equal(addPhotoBig.statusCode, 400);

    const editPhotoReplace = createRes();
    const validJpeg = 'data:image/jpeg;base64,' + 'AAAA'.repeat(8);
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'edit-player',
          auctionId: aucId,
          playerId: addedPhotoPlayer.id,
          photoUrl: validJpeg
        }
      }),
      editPhotoReplace
    );
    assert.equal(editPhotoReplace.statusCode, 200);
    assert.equal(
      editPhotoReplace.body.auction.players.find((p) => p.id === addedPhotoPlayer.id).photoUrl,
      validJpeg
    );

    const editPhotoClear = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'edit-player',
          auctionId: aucId,
          playerId: addedPhotoPlayer.id,
          photoUrl: ''
        }
      }),
      editPhotoClear
    );
    assert.equal(editPhotoClear.statusCode, 200);
    assert.equal(
      editPhotoClear.body.auction.players.find((p) => p.id === addedPhotoPlayer.id).photoUrl,
      ''
    );

    // 10. Live Voice Chat Room Signaling, Server Role Derivation, One-Shot Signals & Kick Moderation
    const audiencePeerId = 'vp_112233445566';
    const ownerPeerId = 'vp_aabbccddeeff';

    const voiceJoinAud = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: {
          action: 'voice-join',
          auctionId: aucId,
          peerId: audiencePeerId,
          displayName: 'Fan_One',
          role: 'management',
          muted: false
        }
      }),
      voiceJoinAud
    );
    assert.equal(voiceJoinAud.statusCode, 200);
    assert.equal(voiceJoinAud.body.self.role, 'audience');
    assert.equal(voiceJoinAud.body.self.team_name, '');
    assert.equal(voiceJoinAud.body.peers.length, 1);

    const voiceJoinOwner = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: dhuCookie },
        body: {
          action: 'voice-join',
          auctionId: aucId,
          peerId: ownerPeerId,
          displayName: 'Dhu Captain',
          muted: true
        }
      }),
      voiceJoinOwner
    );
    assert.equal(voiceJoinOwner.statusCode, 200);
    assert.equal(voiceJoinOwner.body.self.role, 'owner');
    assert.equal(voiceJoinOwner.body.self.team_name, 'Team Dhurandhar');
    assert.equal(voiceJoinOwner.body.peers.length, 2);

    const offerRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: {
          action: 'voice-signal',
          auctionId: aucId,
          peerId: audiencePeerId,
          toPeer: ownerPeerId,
          signalType: 'offer',
          payload: { type: 'offer', sdp: 'v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n' }
        }
      }),
      offerRes
    );
    assert.equal(offerRes.statusCode, 200);

    const ownerSync1 = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: dhuCookie },
        body: { action: 'voice-sync', auctionId: aucId, peerId: ownerPeerId, muted: false }
      }),
      ownerSync1
    );
    assert.equal(ownerSync1.statusCode, 200);
    assert.equal(ownerSync1.body.kicked, false);
    assert.equal(ownerSync1.body.signals.length, 1);
    assert.equal(ownerSync1.body.signals[0].from_peer, audiencePeerId);
    assert.equal(ownerSync1.body.signals[0].signal_type, 'offer');

    const ownerSync2 = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: dhuCookie },
        body: { action: 'voice-sync', auctionId: aucId, peerId: ownerPeerId }
      }),
      ownerSync2
    );
    assert.equal(ownerSync2.statusCode, 200);
    assert.equal(ownerSync2.body.signals.length, 0);

    const audKickDenied = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: { action: 'voice-kick', auctionId: aucId, targetPeerId: ownerPeerId }
      }),
      audKickDenied
    );
    assert.equal(audKickDenied.statusCode, 403);

    const mgmtKickOk = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'voice-kick', auctionId: aucId, targetPeerId: audiencePeerId }
      }),
      mgmtKickOk
    );
    assert.equal(mgmtKickOk.statusCode, 200);

    const audSyncKicked = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: { action: 'voice-sync', auctionId: aucId, peerId: audiencePeerId }
      }),
      audSyncKicked
    );
    assert.equal(audSyncKicked.statusCode, 200);
    assert.equal(audSyncKicked.body.kicked, true);

    const ownerLeaveOk = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: dhuCookie },
        body: { action: 'voice-leave', auctionId: aucId, peerId: ownerPeerId }
      }),
      ownerLeaveOk
    );
    assert.equal(ownerLeaveOk.statusCode, 200);

    const passiveSync = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: { action: 'voice-sync', auctionId: aucId }
      }),
      passiveSync
    );
    assert.equal(passiveSync.statusCode, 200);
    assert.equal(passiveSync.body.peers.length, 0);
  } finally {
    mem.restore();
  }
});

test('Auction allowedBuys (1/4 pre-retained math), squad-full/empty-purse bid locks, and full custom base price on Unsold re-entry', async () => {
  const mem = createMemorySupabase();
  try {
    // 1. Create fresh auction (squadSize=4, stdBasePrice=2000, purseCap=20000, reservePerSlot=2000)
    const createAucRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: {
          action: 'create-auction',
          title: 'Allowed Buys & Lock Test',
          managementPassword: 'master-test-password-123'
        }
      }),
      createAucRes
    );
    assert.equal(createAucRes.statusCode, 201);
    const aucId = createAucRes.body.auction.id;
    const mgmtCookie = extractCookiesHeader(createAucRes);

    const cfgRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'update-config',
          auctionId: aucId,
          syncTeamsToConfig: true,
          config: {
            purseCap: 20000,
            squadSize: 4,
            stdBasePrice: 2000,
            reservePerSlot: 2000,
            maxRetentions: 1,
            maxRtmCards: 1,
            lotDurationSec: 20,
            bidIncrementResetSec: 12,
            bidSlabs: [{ upTo: 100000, increment: 500, label: 'Flat 500' }]
          }
        }
      }),
      cfgRes
    );
    assert.equal(cfgRes.statusCode, 200);

    // 2. Team with allowedBuys=3 in a 4-slot squad starts at 1/4 (1 preFilled, 3 open, not locked)
    const addTeamARes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'upsert-team',
          auctionId: aucId,
          name: 'DHURANDHARS',
          tag: 'DHU',
          ownerPassword: 'dhu-lock-pass',
          allowedBuys: 3
        }
      }),
      addTeamARes
    );
    assert.equal(addTeamARes.statusCode, 200);
    const teamA = addTeamARes.body.auction.teams.find((t) => t.name === 'DHURANDHARS');
    assert.equal(teamA.allowedBuys, 3);
    assert.equal(teamA.preFilledSlots, 1);
    assert.equal(teamA.filledSlots, 1);
    assert.equal(teamA.openSlots, 3);
    assert.equal(teamA.isBidLocked, false);

    // Second team (Team Zero Purse Test) and third team (Observer so auction doesn't end after A fills)
    const addTeamBRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'upsert-team',
          auctionId: aucId,
          name: 'Broke_Squad',
          tag: 'BRK',
          ownerPassword: 'brk-lock-pass',
          purseTotal: 20000
        }
      }),
      addTeamBRes
    );
    assert.equal(addTeamBRes.statusCode, 200);
    const teamB = addTeamBRes.body.auction.teams.find((t) => t.name === 'Broke_Squad');

    // Empty Team B's purse via edit so purseRemaining === 0
    const editZeroPurse = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'upsert-team',
          auctionId: aucId,
          teamId: teamB.id,
          name: 'Broke_Squad',
          tag: 'BRK',
          purseRemaining: 0
        }
      }),
      editZeroPurse
    );
    assert.equal(editZeroPurse.statusCode, 200);
    const zeroTeam = editZeroPurse.body.auction.teams.find((t) => t.id === teamB.id);
    assert.equal(zeroTeam.purseRemaining, 0);
    assert.equal(zeroTeam.isBidLocked, true);

    // Restrict Team A down to allowedBuys=1 (so 3/4 filled -> 1 buy remaining!)
    const editOneBuy = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'upsert-team',
          auctionId: aucId,
          teamId: teamA.id,
          name: 'DHURANDHARS',
          tag: 'DHU',
          allowedBuys: 1
        }
      }),
      editOneBuy
    );
    assert.equal(editOneBuy.statusCode, 200);
    const updatedA = editOneBuy.body.auction.teams.find((t) => t.id === teamA.id);
    assert.equal(updatedA.filledSlots, 3);
    assert.equal(updatedA.openSlots, 1);

    // Add 2 players: Lot 1 (Custom_Star at 5,000 customBasePrice), Lot 2 (Fill_Slot at 2,000)
    const addP1 = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'add-players',
          auctionId: aucId,
          player: { name: 'Custom_Star', role: 'Rusher', customBasePrice: 5000 }
        }
      }),
      addP1
    );
    assert.equal(addP1.statusCode, 200);
    const customStar = addP1.body.auction.players.find((p) => p.name === 'Custom_Star');

    const addP2 = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'add-players',
          auctionId: aucId,
          player: { name: 'Fill_Slot', role: 'IGL' }
        }
      }),
      addP2
    );
    assert.equal(addP2.statusCode, 200);
    const fillSlot = addP2.body.auction.players.find((p) => p.name === 'Fill_Slot');

    // Add Team C so auction can stay active when Team A reaches 4/4
    const addTeamC = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'upsert-team',
          auctionId: aucId,
          name: 'Open_Giants',
          tag: 'OPG',
          ownerPassword: 'opg-lock-pass'
        }
      }),
      addTeamC
    );
    assert.equal(addTeamC.statusCode, 200);

    // Start auction (opens IDLE) -> manually present Custom_Star at 5,000 -> verify Broke_Squad (0 PTS) is blocked with 400
    const startRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'control-auction', auctionId: aucId, command: 'START' }
      }),
      startRes
    );
    assert.equal(startRes.statusCode, 200);
    assert.equal(startRes.body.auction.liveState.phase, 'IDLE');
    assert.equal(startRes.body.auction.currentPlayer, null);

    const presentCustomRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'control-auction', auctionId: aucId, command: 'JUMP_PLAYER', playerId: customStar.id }
      }),
      presentCustomRes
    );
    assert.equal(presentCustomRes.statusCode, 200);
    assert.equal(presentCustomRes.body.auction.currentPlayer.name, 'Custom_Star');

    const emptyPurseBid = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'place-bid', auctionId: aucId, teamId: teamB.id }
      }),
      emptyPurseBid
    );
    assert.equal(emptyPurseBid.statusCode, 400);
    assert.match(emptyPurseBid.body.error, /purse is empty/i);

    // Mark Custom_Star UNSOLD -> stays IDLE -> manually present Fill_Slot -> Team A buys Fill_Slot (reaches 4/4 full & locked) -> stays IDLE -> manually re-enter Custom_Star in UNSOLD_ROUND at full 5,000 base price!
    const markUnsoldRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'control-auction', auctionId: aucId, command: 'FORCE_UNSOLD' }
      }),
      markUnsoldRes
    );
    assert.equal(markUnsoldRes.statusCode, 200);
    assert.equal(markUnsoldRes.body.auction.liveState.phase, 'IDLE');
    assert.equal(markUnsoldRes.body.auction.currentPlayer, null);

    const presentFillRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'control-auction', auctionId: aucId, command: 'JUMP_PLAYER', playerId: fillSlot.id }
      }),
      presentFillRes
    );
    assert.equal(presentFillRes.statusCode, 200);
    assert.equal(presentFillRes.body.auction.currentPlayer.name, 'Fill_Slot');

    const teamABid = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'place-bid', auctionId: aucId, teamId: teamA.id }
      }),
      teamABid
    );
    assert.equal(teamABid.statusCode, 200);

    const sellToA = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'control-auction', auctionId: aucId, command: 'FORCE_SOLD' }
      }),
      sellToA
    );
    assert.equal(sellToA.statusCode, 200);
    assert.equal(sellToA.body.auction.liveState.phase, 'IDLE');
    assert.equal(sellToA.body.auction.currentPlayer, null);

    // Manually re-present Custom_Star -> enters UNSOLD_ROUND at its FULL 5,000 customBasePrice (not discounted!)
    const presentUnsoldCustom = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'control-auction', auctionId: aucId, command: 'JUMP_PLAYER', playerId: customStar.id }
      }),
      presentUnsoldCustom
    );
    assert.equal(presentUnsoldCustom.statusCode, 200);
    assert.equal(presentUnsoldCustom.body.auction.status, 'UNSOLD_ROUND');
    assert.equal(presentUnsoldCustom.body.auction.liveState.roundType, 'UNSOLD');
    assert.equal(presentUnsoldCustom.body.auction.currentPlayer.name, 'Custom_Star');
    assert.equal(presentUnsoldCustom.body.auction.liveState.basePrice, 5000);

    // Verify DHURANDHARS now has 4/4 filled, 0 open, isBidLocked === true, and bidding fails 400
    const fullTeamA = presentUnsoldCustom.body.auction.teams.find((t) => t.id === teamA.id);
    assert.equal(fullTeamA.filledSlots, 4);
    assert.equal(fullTeamA.openSlots, 0);
    assert.equal(fullTeamA.isBidLocked, true);

    const fullSquadBid = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'place-bid', auctionId: aucId, teamId: teamA.id }
      }),
      fullSquadBid
    );
    assert.equal(fullSquadBid.statusCode, 400);
    assert.match(fullSquadBid.body.error, /squad is full/i);
  } finally {
    mem.restore();
  }
});

test('Mega Auction: 60s Default Timer, Dual-Cookie Portal Isolation, Scoped Logout & Active-Room Auto-Select', async () => {
  const mem = createMemorySupabase();

  try {
    // (a) Default lotDurationSec === 60 for both preset and custom rooms
    const setupRoomRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: {
          action: 'create-auction',
          title: 'Setup Room 1',
          managementPassword: 'Mgmt#Password1',
          useCplPreset: true
        }
      }),
      setupRoomRes
    );
    assert.equal(setupRoomRes.statusCode, 201);
    const setupRoomId = setupRoomRes.body.auction.id;
    assert.equal(setupRoomRes.body.auction.config.lotDurationSec, 60);

    const liveRoomRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: {
          action: 'create-auction',
          title: 'Live Night Auction',
          managementPassword: 'Mgmt#Password2',
          useCplPreset: false
        }
      }),
      liveRoomRes
    );
    assert.equal(liveRoomRes.statusCode, 201);
    const liveRoomId = liveRoomRes.body.auction.id;
    const mgmtCookie = extractCookiesHeader(liveRoomRes);
    assert.equal(liveRoomRes.body.auction.config.lotDurationSec, 60);

    // Setup team + player in liveRoom and START it
    const teamRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'upsert-team',
          auctionId: liveRoomId,
          portal: 'management',
          name: 'Alpha Strikers',
          tag: 'ALP',
          ownerPassword: 'alp-owner-pass'
        }
      }),
      teamRes
    );
    assert.equal(teamRes.statusCode, 200);
    const alphaTeam = teamRes.body.auction.teams.find((t) => t.name === 'Alpha Strikers');
    assert.ok(alphaTeam);

    const team2Res = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'upsert-team',
          auctionId: liveRoomId,
          portal: 'management',
          name: 'Beta Legends',
          tag: 'BET',
          ownerPassword: 'bet-owner-pass'
        }
      }),
      team2Res
    );
    assert.equal(team2Res.statusCode, 200);

    const playerRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'add-players',
          auctionId: liveRoomId,
          portal: 'management',
          players: [{ name: 'Clutch_One', uid: '9911', role: 'Rusher' }]
        }
      }),
      playerRes
    );
    assert.equal(playerRes.statusCode, 200);
    const clutchPlayer = playerRes.body.auction.players.find((p) => p.name === 'Clutch_One');

    const startRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'control-auction', auctionId: liveRoomId, portal: 'management', command: 'START' }
      }),
      startRes
    );
    assert.equal(startRes.statusCode, 200, JSON.stringify(startRes.body));
    assert.equal(startRes.body.auction.status, 'LIVE');
    assert.equal(startRes.body.auction.liveState.phase, 'IDLE');
    assert.equal(startRes.body.auction.currentPlayer, null);

    const presentClutchRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'control-auction', auctionId: liveRoomId, portal: 'management', command: 'JUMP_PLAYER', playerId: clutchPlayer.id }
      }),
      presentClutchRes
    );
    assert.equal(presentClutchRes.statusCode, 200);
    assert.equal(presentClutchRes.body.auction.currentPlayer.id, clutchPlayer.id);

    // Newer idle SETUP room created after LIVE room to confirm active LIVE priority
    const newerSetupRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: {
          action: 'create-auction',
          title: 'Later Setup Draft',
          managementPassword: 'Mgmt#Password3',
          useCplPreset: true
        }
      }),
      newerSetupRes
    );
    assert.equal(newerSetupRes.statusCode, 201);

    // (b) Dual-cookie isolation: claim owner while already holding vtx_auc_mgmt
    const claimRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'unlock-owner',
          auctionId: liveRoomId,
          portal: 'owner',
          teamId: alphaTeam.id,
          password: 'alp-owner-pass'
        }
      }),
      claimRes
    );
    assert.equal(claimRes.statusCode, 200);
    assert.equal(claimRes.body.viewerRole, 'owner');
    const dualCookie = mergeCookies(mgmtCookie, claimRes);
    assert.ok(dualCookie.includes('vtx_auc_mgmt='), 'vtx_auc_mgmt must be preserved on unlock-owner');
    assert.ok(dualCookie.includes('vtx_auc_owner='), 'vtx_auc_owner must be set on unlock-owner');

    const getAsOwner = createRes();
    await auctionHandler(
      createReq({
        method: 'GET',
        url: `/api/auction?id=${liveRoomId}&portal=owner`,
        query: { id: liveRoomId, portal: 'owner' },
        headers: { cookie: dualCookie }
      }),
      getAsOwner
    );
    assert.equal(getAsOwner.statusCode, 200);
    assert.equal(getAsOwner.body.auction.viewerRole, 'owner');
    assert.equal(getAsOwner.body.auction.claimedTeamId, alphaTeam.id);
    assert.deepEqual(getAsOwner.body.auctions.map((a) => a.id), [liveRoomId]);

    const getAsAudience = createRes();
    await auctionHandler(
      createReq({
        method: 'GET',
        url: `/api/auction?id=${liveRoomId}&portal=audience`,
        query: { id: liveRoomId, portal: 'audience' },
        headers: { cookie: dualCookie }
      }),
      getAsAudience
    );
    assert.equal(getAsAudience.statusCode, 200);
    assert.equal(getAsAudience.body.auction.viewerRole, 'audience');
    assert.equal(getAsAudience.body.auction.claimedTeamId, null);
    assert.deepEqual(getAsAudience.body.auctions.map((a) => a.id), [liveRoomId]);

    const getAsMgmt = createRes();
    await auctionHandler(
      createReq({
        method: 'GET',
        url: `/api/auction?id=${liveRoomId}&portal=management`,
        query: { id: liveRoomId, portal: 'management' },
        headers: { cookie: dualCookie }
      }),
      getAsMgmt
    );
    assert.equal(getAsMgmt.statusCode, 200);
    assert.equal(getAsMgmt.body.auction.viewerRole, 'management');
    assert.ok(getAsMgmt.body.auctions.some((a) => a.id === setupRoomId));
    assert.ok(getAsMgmt.body.auctions.some((a) => a.id === liveRoomId));

    // Place bid as claimed owner even while vtx_auc_mgmt cookie is also present
    const bidRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: dualCookie },
        body: {
          action: 'place-bid',
          auctionId: liveRoomId,
          portal: 'owner'
        }
      }),
      bidRes
    );
    assert.equal(bidRes.statusCode, 200);
    assert.equal(bidRes.body.auction.liveState.highestTeamId, alphaTeam.id);

    // Scoped owner logout preserves vtx_auc_mgmt
    const logoutOwnerRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: dualCookie },
        body: {
          action: 'logout-role',
          auctionId: liveRoomId,
          portal: 'owner',
          scope: 'owner'
        }
      }),
      logoutOwnerRes
    );
    assert.equal(logoutOwnerRes.statusCode, 200);
    const afterOwnerLogoutCookie = mergeCookies(dualCookie, logoutOwnerRes);
    assert.ok(afterOwnerLogoutCookie.includes('vtx_auc_mgmt='), 'vtx_auc_mgmt must survive scope: owner logout');

    const checkOwnerLoggedOut = createRes();
    await auctionHandler(
      createReq({
        method: 'GET',
        url: `/api/auction?id=${liveRoomId}&portal=owner`,
        query: { id: liveRoomId, portal: 'owner' },
        headers: { cookie: afterOwnerLogoutCookie }
      }),
      checkOwnerLoggedOut
    );
    assert.equal(checkOwnerLoggedOut.body.auction.viewerRole, 'audience');

    const checkMgmtPreserved = createRes();
    await auctionHandler(
      createReq({
        method: 'GET',
        url: `/api/auction?id=${liveRoomId}&portal=management`,
        query: { id: liveRoomId, portal: 'management' },
        headers: { cookie: afterOwnerLogoutCookie }
      }),
      checkMgmtPreserved
    );
    assert.equal(checkMgmtPreserved.body.auction.viewerRole, 'management');

    // (c) Active-room priority auto-selection on GET /api/auction?portal=audience (no id)
    const autoSelectAud = createRes();
    await auctionHandler(
      createReq({
        method: 'GET',
        url: '/api/auction?portal=audience',
        query: { portal: 'audience' }
      }),
      autoSelectAud
    );
    assert.equal(autoSelectAud.statusCode, 200);
    assert.equal(autoSelectAud.body.auction.id, liveRoomId);
    assert.equal(autoSelectAud.body.auctions[0].id, liveRoomId);
    assert.ok(autoSelectAud.body.auctions.some((a) => a.id === setupRoomId));
  } finally {
    mem.restore();
  }
});

test('Mega Auction: Full 1-Minute Reset on Every Bid, Auto-Sold/Unsold Expiry & Next-Player Cycle, Legacy Config Upgrade', () => {
  // 1. Legacy 20s / 12s config auto-upgrades to 60s full_lot
  const upgraded = normalizeConfig({ lotDurationSec: 20, bidIncrementResetSec: 12 });
  assert.equal(upgraded.lotDurationSec, 60);
  assert.equal(upgraded.bidIncrementResetSec, 60);
  assert.equal(upgraded.timerResetMode, 'full_lot');

  // 2. Explicit custom full_lot config preserves custom seconds & syncs reset sec
  const customCfg = normalizeConfig({ lotDurationSec: 45, timerResetMode: 'full_lot' });
  assert.equal(customCfg.lotDurationSec, 45);
  assert.equal(customCfg.bidIncrementResetSec, 45);
  assert.equal(customCfg.timerResetMode, 'full_lot');

  // 3. Multi-bid reset loop across Main Pool -> Auto-SOLD -> Next Player -> Auto-UNSOLD -> Unsold Re-Entry
  const cfg = normalizeConfig({ purseCap: 60000, squadSize: 4, stdBasePrice: 2000, unsoldBasePrice: 2000, reservePerSlot: 2000 });
  const auction = {
    id: 'auc_timer_test',
    title: '1-Min Bid Reset Verification',
    status: 'LIVE',
    updated_at: new Date().toISOString(),
    config: cfg,
    teams: [
      { id: 'tm_a', name: 'Team Alpha', tag: 'ALP', color: '#22d3ee', purseTotal: 60000, purseRemaining: 60000, rtmCardsRemaining: 1, rtmUsed: 0 },
      { id: 'tm_b', name: 'Team Bravo', tag: 'BRV', color: '#f59e0b', purseTotal: 60000, purseRemaining: 60000, rtmCardsRemaining: 1, rtmUsed: 0 }
    ],
    players: [
      { id: 'pl_1', name: 'Player_One', orderIndex: 1, status: 'POOL', basePrice: 2000 },
      { id: 'pl_2', name: 'Player_Two', orderIndex: 2, status: 'POOL', basePrice: 2000 }
    ],
    live_state: {
      phase: 'IDLE',
      roundType: 'MAIN',
      currentPlayerId: null,
      basePrice: 0,
      currentBid: 0,
      highestTeamId: null,
      highestTeamName: '',
      bidHistory: [],
      rtmTeamId: null,
      rtmTeamName: '',
      rtmOriginalBidderId: null,
      rtmCounterAllowed: false,
      roundEndsAt: null,
      pausedRemainingSec: 0,
      lastEventMsg: '',
      reactions: []
    }
  };

  const t0 = 1_700_000_000_000;
  presentNextPlayer(auction, t0);
  assert.equal(auction.live_state.currentPlayerId, 'pl_1');
  assert.equal(new Date(auction.live_state.roundEndsAt).getTime(), t0 + 60_000);

  // 4. Opening bid at t0 + 45s resets timer to full +60s
  const tBid1 = t0 + 45_000;
  const b1 = placeTeamBid(auction, 'tm_a', tBid1);
  assert.equal(b1.ok, true);
  assert.equal(new Date(auction.live_state.roundEndsAt).getTime(), tBid1 + 60_000);

  // 5. Counter-bid by Team Bravo at t0 + 95s resets timer to full +60s
  const tBid2 = t0 + 95_000;
  const b2 = placeTeamBid(auction, 'tm_b', tBid2);
  assert.equal(b2.ok, true);
  assert.equal(new Date(auction.live_state.roundEndsAt).getTime(), tBid2 + 60_000);

  // 6. Custom jump bid rejected during normal bidding; standard slab bid by Team Alpha at t0 + 150s resets timer to full +60s
  const tBid3 = t0 + 150_000;
  const badCustomNormal = placeTeamBid(auction, 'tm_a', tBid3, 8000);
  assert.equal(badCustomNormal.ok, false);
  assert.equal(badCustomNormal.status, 400);

  const b3 = placeTeamBid(auction, 'tm_a', tBid3);
  assert.equal(b3.ok, true);
  assert.equal(b3.amount, 3000);
  assert.equal(new Date(auction.live_state.roundEndsAt).getTime(), tBid3 + 60_000);

  // 7. 59s after final bid -> still open; 60s after final bid -> SOLD and returns to IDLE (never auto-presents next player)
  const notYet = resolveTimerIfElapsed(auction, tBid3 + 59_000);
  assert.equal(notYet.changed, false);
  assert.equal(auction.live_state.currentPlayerId, 'pl_1');

  const settleTime = tBid3 + 60_000;
  const soldRes = resolveTimerIfElapsed(auction, settleTime);
  assert.equal(soldRes.changed, true);
  const pl1 = auction.players.find((p) => p.id === 'pl_1');
  assert.equal(pl1.status, 'SOLD');
  assert.equal(pl1.soldToTeamId, 'tm_a');
  assert.equal(pl1.soldPrice, 3000);
  assert.equal(auction.live_state.currentPlayerId, null);
  assert.equal(auction.live_state.phase, 'IDLE');

  // Management manually presents Player_Two with fresh 60s timer
  presentNextPlayer(auction, settleTime);
  assert.equal(auction.live_state.currentPlayerId, 'pl_2');
  assert.equal(new Date(auction.live_state.roundEndsAt).getTime(), settleTime + 60_000);

  // 8. Player_Two receives NO bids -> expires at settleTime + 60s -> Unsold Re-Entry ready in IDLE (no auto-present) -> manual present with 60s -> bid at +50s resets +60s
  const unsoldTime = settleTime + 60_000;
  const unsoldRes = resolveTimerIfElapsed(auction, unsoldTime);
  assert.equal(unsoldRes.changed, true);
  assert.equal(auction.players.find((p) => p.id === 'pl_2').status, 'UNSOLD_QUEUE');
  assert.equal(auction.status, 'UNSOLD_ROUND');
  assert.equal(auction.live_state.roundType, 'UNSOLD');
  assert.equal(auction.live_state.currentPlayerId, null);
  assert.equal(auction.live_state.phase, 'IDLE');

  presentNextPlayer(auction, unsoldTime);
  assert.equal(auction.status, 'UNSOLD_ROUND');
  assert.equal(auction.live_state.roundType, 'UNSOLD');
  assert.equal(auction.live_state.currentPlayerId, 'pl_2');
  assert.equal(new Date(auction.live_state.roundEndsAt).getTime(), unsoldTime + 60_000);

  const tUnsoldBid = unsoldTime + 50_000;
  const bUnsold = placeTeamBid(auction, 'tm_b', tUnsoldBid);
  assert.equal(bUnsold.ok, true);
  assert.equal(new Date(auction.live_state.roundEndsAt).getTime(), tUnsoldBid + 60_000);

  // 9. sanitizeAuctionForClient includes finite numeric serverNow
  const clientView = sanitizeAuctionForClient(auction, { role: 'audience', claimedTeamId: null });
  assert.equal(typeof clientView.serverNow, 'number');
  assert.ok(Number.isFinite(clientView.serverNow));
});

test('Mega Auction: Official IPL 2025 RTM Flow — FORCE_SOLD Trigger, Counter-Raise & Decline Preserves Card, Maxed-Out Bidder Auto-Finalize, RTM Refund on Revert', async () => {
  const mem = createMemorySupabase();

  try {
    const cr = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: { action: 'create-auction', title: 'IPL 2025 RTM Rules Audit', managementPassword: 'MgmtRtm#Password', useCplPreset: false }
      }),
      cr
    );
    assert.equal(cr.statusCode, 201);
    const aucId = cr.body.auction.id;
    const mgmtCookie = extractCookiesHeader(cr);

    const cfgRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'update-config',
          auctionId: aucId,
          syncTeamsToConfig: true,
          config: {
            purseCap: 20000,
            squadSize: 4,
            stdBasePrice: 2000,
            reservePerSlot: 2000,
            maxRetentions: 1,
            maxRtmCards: 1,
            lotDurationSec: 60,
            timerResetMode: 'full_lot',
            bidSlabs: [{ upTo: 100000, increment: 500, label: 'Flat 500' }]
          }
        }
      }),
      cfgRes
    );
    assert.equal(cfgRes.statusCode, 200);

    const addTeam = async (name, tag, pass, customPurse) => {
      const r = createRes();
      await auctionHandler(
        createReq({
          method: 'POST',
          url: '/api/auction',
          headers: { cookie: mgmtCookie },
          body: {
            action: 'upsert-team',
            auctionId: aucId,
            name,
            tag,
            ownerPassword: pass,
            purseTotal: customPurse,
            purseRemaining: customPurse
          }
        }),
        r
      );
      assert.equal(r.statusCode, 200);
      return r.body.auction.teams.find((t) => t.tag === tag);
    };

    // Alpha: 20k purse (14k max bid, 1 RTM); Bravo: 30k purse (24k max bid); Charlie: 8k purse (exact 2k max bid)
    const alpha = await addTeam('Alpha Former', 'ALP', 'alpha-pass', 20000);
    const bravo = await addTeam('Bravo Whale', 'BRV', 'bravo-pass', 30000);
    const charlie = await addTeam('Charlie Capped', 'CHR', 'charlie-pass', 8000);

    const claimTeam = async (teamId, pass) => {
      const r = createRes();
      await auctionHandler(
        createReq({ method: 'POST', url: '/api/auction', body: { action: 'unlock-owner', auctionId: aucId, portal: 'owner', teamId, password: pass } }),
        r
      );
      assert.equal(r.statusCode, 200);
      return extractCookiesHeader(r);
    };
    const alphaCookie = await claimTeam(alpha.id, 'alpha-pass');
    const bravoCookie = await claimTeam(bravo.id, 'bravo-pass');
    const charlieCookie = await claimTeam(charlie.id, 'charlie-pass');

    const pAddRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'add-players',
          auctionId: aucId,
          players: [
            { name: 'RTM_RaiseDecline', uid: '501', previousTeamId: alpha.id, previousPrice: 5000 },
            { name: 'RTM_PricedOut', uid: '502', previousTeamId: alpha.id, previousPrice: 5000 },
            { name: 'RTM_PassRefund', uid: '503', previousTeamId: alpha.id, previousPrice: 4000 },
            { name: 'RTM_BidderMaxed', uid: '504', previousTeamId: alpha.id, previousPrice: 3000 }
          ]
        }
      }),
      pAddRes
    );
    assert.equal(pAddRes.statusCode, 200);
    const [r1, r2, r3, r4] = pAddRes.body.auction.players;

    // Start auction (opens in IDLE) -> manually present RTM_RaiseDecline
    const startRes = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'START' } }),
      startRes
    );
    assert.equal(startRes.statusCode, 200);
    assert.equal(startRes.body.auction.liveState.phase, 'IDLE');
    assert.equal(startRes.body.auction.currentPlayer, null);

    const presentR1 = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'JUMP_PLAYER', playerId: r1.id } }),
      presentR1
    );
    assert.equal(presentR1.statusCode, 200);
    assert.equal(presentR1.body.auction.currentPlayer.name, 'RTM_RaiseDecline');

    // Standard slab bidding reaches 3,000 (Bravo 2,000 -> Alpha 2,500 -> Bravo 3,000)
    for (const ck of [bravoCookie, alphaCookie, bravoCookie]) {
      const br = createRes();
      await auctionHandler(
        createReq({ method: 'POST', url: '/api/auction', headers: { cookie: ck }, body: { action: 'place-bid', auctionId: aucId, portal: 'owner' } }),
        br
      );
      assert.equal(br.statusCode, 200);
    }

    // PAUSE then FORCE_SOLD -> must trigger RTM_PENDING (not bypass RTM!) and record rtmOriginalBid
    const pauseRes = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'PAUSE' } }),
      pauseRes
    );
    assert.equal(pauseRes.statusCode, 200);

    const forceSoldRtm = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'FORCE_SOLD' } }),
      forceSoldRtm
    );
    assert.equal(forceSoldRtm.statusCode, 200);
    assert.equal(forceSoldRtm.body.auction.liveState.phase, 'RTM_PENDING');
    assert.equal(forceSoldRtm.body.auction.liveState.rtmOriginalBid, 3000);
    assert.equal(forceSoldRtm.body.auction.liveState.rtmTeamId, alpha.id);

    // Clicking FORCE_SOLD or NEXT_PLAYER during active RTM returns 400
    for (const blockedCmd of ['FORCE_SOLD', 'NEXT_PLAYER', 'FORCE_UNSOLD']) {
      const blockedRes = createRes();
      await auctionHandler(
        createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: blockedCmd } }),
        blockedRes
      );
      assert.equal(blockedRes.statusCode, 400);
    }

    // Validation: Buyer (Bravo) cannot act in RTM_PENDING (403); invalid customAmount (< 3000 or > 14000) returns 400
    const buyerWaitPending = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: bravoCookie }, body: { action: 'rtm-decision', auctionId: aucId, portal: 'owner', decision: 'YES' } }),
      buyerWaitPending
    );
    assert.equal(buyerWaitPending.statusCode, 403);

    for (const badAmt of [2500, 15000]) {
      const badOffer = createRes();
      await auctionHandler(
        createReq({ method: 'POST', url: '/api/auction', headers: { cookie: alphaCookie }, body: { action: 'rtm-decision', auctionId: aucId, portal: 'owner', decision: 'EXERCISE', customAmount: badAmt } }),
        badOffer
      );
      assert.equal(badOffer.statusCode, 400);
    }

    // Scenario A (Buyer YES): Alpha uses RTM Card with custom 8,500 -> RTM_FINAL -> Alpha & Charlie get 403 -> Bravo clicks YES -> Bravo keeps at 8,500 & Alpha keeps RTM Card
    const aOffer = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: alphaCookie }, body: { action: 'rtm-decision', auctionId: aucId, portal: 'owner', decision: 'EXERCISE', customAmount: 8500 } }),
      aOffer
    );
    assert.equal(aOffer.statusCode, 200);
    assert.equal(aOffer.body.auction.liveState.phase, 'RTM_FINAL');
    assert.equal(aOffer.body.auction.liveState.currentBid, 8500);

    // Strictly ONLY Buyer (Bravo) can answer YES/NO in RTM_FINAL -> Alpha (RTM holder) and Charlie (3rd team) get 403
    for (const nonBuyerCookie of [alphaCookie, charlieCookie]) {
      const cheatFinal = createRes();
      await auctionHandler(
        createReq({ method: 'POST', url: '/api/auction', headers: { cookie: nonBuyerCookie }, body: { action: 'rtm-decision', auctionId: aucId, portal: 'owner', decision: 'NO' } }),
        cheatFinal
      );
      assert.equal(cheatFinal.statusCode, 403);
    }

    const bYes = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: bravoCookie }, body: { action: 'rtm-decision', auctionId: aucId, portal: 'owner', decision: 'YES' } }),
      bYes
    );
    assert.equal(bYes.statusCode, 200);
    const p1Done = bYes.body.auction.players.find((p) => p.name === 'RTM_RaiseDecline');
    assert.equal(p1Done.status, 'SOLD');
    assert.equal(p1Done.soldToTeamId, bravo.id);
    assert.equal(p1Done.soldPrice, 8500);
    assert.equal(p1Done.viaRtm, false);
    const alphaAfterA = bYes.body.auction.teams.find((t) => t.id === alpha.id);
    assert.equal(alphaAfterA.rtmCardsRemaining, 1);
    assert.equal(alphaAfterA.rtmUsed, 0);
    assert.equal(bYes.body.auction.liveState.phase, 'IDLE');
    assert.equal(bYes.body.auction.currentPlayer, null);

    // Manually present RTM_PricedOut
    const presentR2 = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'JUMP_PLAYER', playerId: r2.id } }),
      presentR2
    );
    assert.equal(presentR2.statusCode, 200);
    assert.equal(presentR2.body.auction.currentPlayer.name, 'RTM_PricedOut');

    // Scenario B (RTM Decline): Bravo buys RTM_PricedOut at 2,000 -> Alpha declines RTM -> Bravo wins at 2,000 & Alpha keeps RTM Card
    await auctionHandler(createReq({ method: 'POST', url: '/api/auction', headers: { cookie: bravoCookie }, body: { action: 'place-bid', auctionId: aucId, portal: 'owner' } }), createRes());
    await auctionHandler(createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'NEXT_PLAYER' } }), createRes());

    const legacyCounterRes = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: bravoCookie }, body: { action: 'rtm-counter-bid', auctionId: aucId, portal: 'owner', counterAmount: 2500 } }),
      legacyCounterRes
    );
    assert.equal(legacyCounterRes.statusCode, 400);

    const aDeclineB = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: alphaCookie }, body: { action: 'rtm-decision', auctionId: aucId, portal: 'owner', decision: 'DECLINE' } }),
      aDeclineB
    );
    assert.equal(aDeclineB.statusCode, 200);
    const p2Done = aDeclineB.body.auction.players.find((p) => p.name === 'RTM_PricedOut');
    assert.equal(p2Done.status, 'SOLD');
    assert.equal(p2Done.soldToTeamId, bravo.id);
    assert.equal(p2Done.soldPrice, 2000);
    assert.equal(p2Done.viaRtm, false);
    assert.equal(aDeclineB.body.auction.teams.find((t) => t.id === alpha.id).rtmCardsRemaining, 1);
    assert.equal(aDeclineB.body.auction.liveState.phase, 'IDLE');
    assert.equal(aDeclineB.body.auction.currentPlayer, null);

    // Manually present RTM_PassRefund
    const presentR3 = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'JUMP_PLAYER', playerId: r3.id } }),
      presentR3
    );
    assert.equal(presentR3.statusCode, 200);
    assert.equal(presentR3.body.auction.currentPlayer.name, 'RTM_PassRefund');

    // Scenario C (Buyer NO + Revert): Bravo buys at 2,000 -> Alpha offers 6,000 via RTM -> Bravo clicks NO -> Alpha wins at 6,000 & uses 1 RTM Card -> Revert refunds BOTH
    await auctionHandler(createReq({ method: 'POST', url: '/api/auction', headers: { cookie: bravoCookie }, body: { action: 'place-bid', auctionId: aucId, portal: 'owner' } }), createRes());
    await auctionHandler(createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'FORCE_SOLD' } }), createRes());
    const aOfferC = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: alphaCookie }, body: { action: 'rtm-decision', auctionId: aucId, portal: 'owner', decision: 'EXERCISE', customAmount: 6000 } }),
      aOfferC
    );
    assert.equal(aOfferC.statusCode, 200);
    assert.equal(aOfferC.body.auction.liveState.phase, 'RTM_FINAL');

    const bNoC = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: bravoCookie }, body: { action: 'rtm-decision', auctionId: aucId, portal: 'owner', decision: 'NO' } }),
      bNoC
    );
    assert.equal(bNoC.statusCode, 200);
    const p3Done = bNoC.body.auction.players.find((p) => p.name === 'RTM_PassRefund');
    assert.equal(p3Done.status, 'SOLD');
    assert.equal(p3Done.soldToTeamId, alpha.id);
    assert.equal(p3Done.soldPrice, 6000);
    assert.equal(p3Done.viaRtm, true);
    const alphaAfterC = bNoC.body.auction.teams.find((t) => t.id === alpha.id);
    assert.equal(alphaAfterC.purseRemaining, 14000);
    assert.equal(alphaAfterC.rtmCardsRemaining, 0);
    assert.equal(alphaAfterC.rtmUsed, 1);
    assert.equal(bNoC.body.auction.liveState.phase, 'IDLE');
    assert.equal(bNoC.body.auction.currentPlayer, null);

    // Manually present RTM_BidderMaxed
    const presentR4 = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'JUMP_PLAYER', playerId: r4.id } }),
      presentR4
    );
    assert.equal(presentR4.statusCode, 200);
    assert.equal(presentR4.body.auction.currentPlayer.name, 'RTM_BidderMaxed');

    // Revert P3 back to POOL via edit-player -> Alpha recovers both purse (20,000) and RTM card (1)
    const revertRes = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'edit-player', auctionId: aucId, playerId: p3Done.id, manualStatus: 'POOL' } }),
      revertRes
    );
    assert.equal(revertRes.statusCode, 200);
    const alphaAfterRevert = revertRes.body.auction.teams.find((t) => t.id === alpha.id);
    assert.equal(alphaAfterRevert.purseRemaining, 20000);
    assert.equal(alphaAfterRevert.rtmCardsRemaining, 1);
    assert.equal(alphaAfterRevert.rtmUsed, 0);

    // Scenario D (Buyer Maxed Out / Priced Out): Charlie (8k purse, maxPermittedBid = 2k) opens at 2k -> FORCE_SOLD -> Alpha offers 5,000 via RTM (> Charlie's 2k max) -> immediately finalizes via RTM without sticking in RTM_FINAL
    const cBid = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: charlieCookie }, body: { action: 'place-bid', auctionId: aucId, portal: 'owner' } }),
      cBid
    );
    assert.equal(cBid.statusCode, 200);
    assert.equal(cBid.body.amount, 2000);

    await auctionHandler(createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'FORCE_SOLD' } }), createRes());
    const alphaInstantRtm = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: alphaCookie }, body: { action: 'rtm-decision', auctionId: aucId, portal: 'owner', decision: 'EXERCISE', customAmount: 5000 } }),
      alphaInstantRtm
    );
    assert.equal(alphaInstantRtm.statusCode, 200);
    const p4Done = alphaInstantRtm.body.auction.players.find((p) => p.name === 'RTM_BidderMaxed');
    assert.equal(p4Done.status, 'SOLD');
    assert.equal(p4Done.soldToTeamId, alpha.id);
    assert.equal(p4Done.soldPrice, 5000);
    assert.equal(p4Done.viaRtm, true);
    assert.notEqual(alphaInstantRtm.body.auction.liveState.phase, 'RTM_FINAL');
    const alphaFinal = alphaInstantRtm.body.auction.teams.find((t) => t.id === alpha.id);
    assert.equal(alphaFinal.purseRemaining, 15000);
    assert.equal(alphaFinal.rtmCardsRemaining, 0);
  } finally {
    mem.restore();
  }
});

test('Mega Auction: Strict Tiered Bid Slabs (2k-10k +500, 10k-30k +1000, 30k-60k +2500) & Custom Bid Restricted to RTM Only', async () => {
  const mem = createMemorySupabase();

  try {
    // 1. Default and legacy single-slab Standard Increment normalize to exact 3-tier Mega Auction Slabs
    const defaultCfg = normalizeConfig({});
    assert.deepEqual(defaultCfg.bidSlabs, [
      { upTo: 10000, increment: 500, label: 'Base & Opening Tier' },
      { upTo: 30000, increment: 1000, label: 'Mid & Competitive Tier' },
      { upTo: 60000, increment: 2500, label: 'High-Cap & Marquee Tier' }
    ]);

    const upgradedLegacy = normalizeConfig({
      bidSlabs: [{ upTo: 1000000, increment: 500, label: 'Standard Increment' }]
    });
    assert.deepEqual(upgradedLegacy.bidSlabs, defaultCfg.bidSlabs);

    // 2. Step two high-purse teams through every slab tier cleanly
    const cr = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: { action: 'create-auction', title: 'Slab Tier & RTM Custom Audit', managementPassword: 'SlabPassword#9', useCplPreset: true }
      }),
      cr
    );
    assert.equal(cr.statusCode, 201);
    const aucId = cr.body.auction.id;
    const mgmtCookie = extractCookiesHeader(cr);

    const addHighPurseTeam = async (name, tag, pass) => {
      const r = createRes();
      await auctionHandler(
        createReq({
          method: 'POST',
          url: '/api/auction',
          headers: { cookie: mgmtCookie },
          body: { action: 'upsert-team', auctionId: aucId, name, tag, ownerPassword: pass, purseTotal: 100000, purseRemaining: 100000 }
        }),
        r
      );
      assert.equal(r.statusCode, 200);
      return r.body.auction.teams.find((t) => t.tag === tag);
    };

    const tA = await addHighPurseTeam('Apex Royals', 'APX', 'apx-pass');
    const tB = await addHighPurseTeam('Blitz Titans', 'BLZ', 'blz-pass');

    const claim = async (teamId, password) => {
      const r = createRes();
      await auctionHandler(createReq({ method: 'POST', url: '/api/auction', body: { action: 'unlock-owner', auctionId: aucId, portal: 'owner', teamId, password } }), r);
      assert.equal(r.statusCode, 200);
      return extractCookiesHeader(r);
    };
    const ckA = await claim(tA.id, 'apx-pass');
    const ckB = await claim(tB.id, 'blz-pass');

    const addAceRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'add-players',
          auctionId: aucId,
          players: [{ name: 'Marquee_Ace', uid: '900', previousTeamId: tA.id, previousPrice: 12000 }]
        }
      }),
      addAceRes
    );
    assert.equal(addAceRes.statusCode, 200);
    const acePlayer = addAceRes.body.auction.players.find((p) => p.name === 'Marquee_Ace');

    const startRes = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'START' } }),
      startRes
    );
    assert.equal(startRes.statusCode, 200);
    assert.equal(startRes.body.auction.liveState.phase, 'IDLE');
    assert.equal(startRes.body.auction.currentPlayer, null);

    const presentAceRes = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'JUMP_PLAYER', playerId: acePlayer.id } }),
      presentAceRes
    );
    assert.equal(presentAceRes.statusCode, 200);
    assert.equal(presentAceRes.body.auction.liveState.nextBidTierLabel, 'Base & Opening Tier');

    const placeStep = async (ck) => {
      const r = createRes();
      await auctionHandler(createReq({ method: 'POST', url: '/api/auction', headers: { cookie: ck }, body: { action: 'place-bid', auctionId: aucId, portal: 'owner' } }), r);
      assert.equal(r.statusCode, 200);
      return r.body.auction.liveState;
    };

    // Opening bid: 2,000 (+500 next)
    let st = await placeStep(ckA);
    assert.equal(st.currentBid, 2000);
    assert.equal(st.nextBidIncrement, 500);
    assert.equal(st.nextBidTierLabel, 'Base & Opening Tier');

    // Step through 2,500 .. 10,000 (+500 each = 16 steps)
    for (let step = 1; step <= 16; step++) {
      st = await placeStep(step % 2 === 1 ? ckB : ckA);
      assert.equal(st.currentBid, 2000 + step * 500);
    }
    assert.equal(st.currentBid, 10000);
    // Crossing into 10,000 – 30,000 switches automatically to +1,000 Mid & Competitive Tier!
    assert.equal(st.nextBidIncrement, 1000);
    assert.equal(st.nextBidTierLabel, 'Mid & Competitive Tier');

    // Step through 11,000 .. 30,000 (+1,000 each = 20 steps)
    for (let step = 1; step <= 20; step++) {
      st = await placeStep(step % 2 === 1 ? ckB : ckA);
      assert.equal(st.currentBid, 10000 + step * 1000);
    }
    assert.equal(st.currentBid, 30000);
    // Crossing into 30,000 – 60,000 switches automatically to +2,500 High-Cap & Marquee Tier!
    assert.equal(st.nextBidIncrement, 2500);
    assert.equal(st.nextBidTierLabel, 'High-Cap & Marquee Tier');

    st = await placeStep(ckB); // B holds 32,500
    assert.equal(st.currentBid, 32500);
    st = await placeStep(ckA); // A holds 35,000
    assert.equal(st.currentBid, 35000);
    st = await placeStep(ckB); // B holds 37,500 (Blitz Titans is highest bidder)
    assert.equal(st.currentBid, 37500);

    // 3. Normal phase rejects custom bids with 400
    const badNormalCustom = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: ckA }, body: { action: 'place-bid', auctionId: aucId, portal: 'owner', customAmount: 40000 } }),
      badNormalCustom
    );
    assert.equal(badNormalCustom.statusCode, 400);

    // 4. RTM phase ALLOWS custom offer price (37,500 -> 41,250) submitted by RTM team (ckA)
    await auctionHandler(createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'FORCE_SOLD' } }), createRes());

    const rtmCustomOffer = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: ckA }, body: { action: 'rtm-decision', auctionId: aucId, portal: 'owner', decision: 'EXERCISE', customAmount: 41250 } }),
      rtmCustomOffer
    );
    assert.equal(rtmCustomOffer.statusCode, 200);
    assert.equal(rtmCustomOffer.body.auction.liveState.phase, 'RTM_FINAL');
    assert.equal(rtmCustomOffer.body.auction.liveState.currentBid, 41250);
  } finally {
    mem.restore();
  }
});

test('10. Mega Auction: Team Custom Logos, CPL Official Icon Logo & Auto-Matched Arena Theme Sync', async () => {
  const mem = createMemorySupabase();
  try {
    const sampleRedPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const sampleGoldPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';

    const createResObj = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: {
          action: 'create-auction',
          title: 'Branding Sync Arena',
          managementPassword: 'mgr-brand-99',
          useCplPreset: true
        }
      }),
      createResObj
    );
    assert.equal(createResObj.statusCode, 201);
    const aucId = createResObj.body.auction.id;
    const mgmtCookie = extractCookiesHeader(createResObj);
    assert.equal(createResObj.body.auction.config.branding.themePrimary, '#f59e0b');
    assert.equal(createResObj.body.auction.config.branding.themeBgHex, '#06080d');
    assert.equal(createResObj.body.auction.config.branding.cplLogoUrl, '');

    // 1. Create Team A with valid custom PNG logo
    const resTeamA = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'upsert-team',
          auctionId: aucId,
          name: 'Crimson Kings',
          tag: 'CRK',
          color: '#e11d48',
          ownerPassword: 'crk-pass',
          logoUrl: sampleRedPng
        }
      }),
      resTeamA
    );
    assert.equal(resTeamA.statusCode, 200);
    const teamA = resTeamA.body.auction.teams.find((t) => t.tag === 'CRK');
    assert.ok(teamA);
    assert.equal(teamA.logoUrl, sampleRedPng);

    // 2. Reject SVG and external URL in upsert-team logoUrl
    const resBadSvg = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'upsert-team',
          auctionId: aucId,
          name: 'Evil SVG Club',
          tag: 'SVG',
          ownerPassword: 'svg-pass',
          logoUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='
        }
      }),
      resBadSvg
    );
    assert.equal(resBadSvg.statusCode, 400);

    const resBadExt = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'upsert-team',
          auctionId: aucId,
          name: 'External URL Club',
          tag: 'EXT',
          ownerPassword: 'ext-pass',
          logoUrl: 'https://example.com/logo.png'
        }
      }),
      resBadExt
    );
    assert.equal(resBadExt.statusCode, 400);

    // 3. Edit Team A omitting logoUrl preserves existing logo; logoUrl: '' clears it
    const resPreserveLogo = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'upsert-team',
          auctionId: aucId,
          teamId: teamA.id,
          name: 'Crimson Kings XI',
          tag: 'CRK'
        }
      }),
      resPreserveLogo
    );
    assert.equal(resPreserveLogo.statusCode, 200);
    assert.equal(resPreserveLogo.body.auction.teams.find((t) => t.id === teamA.id).logoUrl, sampleRedPng);

    const resClearLogo = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'upsert-team',
          auctionId: aucId,
          teamId: teamA.id,
          name: 'Crimson Kings XI',
          tag: 'CRK',
          logoUrl: ''
        }
      }),
      resClearLogo
    );
    assert.equal(resClearLogo.statusCode, 200);
    assert.equal(resClearLogo.body.auction.teams.find((t) => t.id === teamA.id).logoUrl, '');

    // Re-attach logo so Audience GET can verify it
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'upsert-team',
          auctionId: aucId,
          teamId: teamA.id,
          name: 'Crimson Kings XI',
          tag: 'CRK',
          logoUrl: sampleRedPng
        }
      }),
      createRes()
    );

    // 4. Owner session cannot update-branding (403)
    const ownerClaimRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: { action: 'unlock-owner', auctionId: aucId, portal: 'owner', teamId: teamA.id, password: 'crk-pass' }
      }),
      ownerClaimRes
    );
    assert.equal(ownerClaimRes.statusCode, 200);
    const ownerCookie = extractCookiesHeader(ownerClaimRes);

    const forbiddenBrandingRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: ownerCookie },
        body: {
          action: 'update-branding',
          auctionId: aucId,
          cplLogoUrl: sampleGoldPng,
          themePrimary: '#e11d48'
        }
      }),
      forbiddenBrandingRes
    );
    assert.equal(forbiddenBrandingRes.statusCode, 403);

    // 5. Reject SVG in update-branding
    const badBrandSvg = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'update-branding',
          auctionId: aucId,
          cplLogoUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='
        }
      }),
      badBrandSvg
    );
    assert.equal(badBrandSvg.statusCode, 400);

    // 6. Management updates CPL Official Logo + theme colors -> syncs to Audience & Owner GETs
    const goodBrandRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'update-branding',
          auctionId: aucId,
          cplLogoUrl: sampleGoldPng,
          themePrimary: '#E11D48',
          themeSecondary: '#FBBF24',
          themeBgHex: '#270D1A',
          useLogoBackdrop: true
        }
      }),
      goodBrandRes
    );
    assert.equal(goodBrandRes.statusCode, 200);
    assert.equal(goodBrandRes.body.auction.config.branding.cplLogoUrl, sampleGoldPng);
    assert.equal(goodBrandRes.body.auction.config.branding.themePrimary, '#e11d48');
    assert.equal(goodBrandRes.body.auction.config.branding.themeBgHex, '#270d1a');

    // Verify Audience GET (unauthenticated) receives both Team logo and CPL branding
    const audienceGet = createRes();
    await auctionHandler(
      createReq({ method: 'GET', url: `/api/auction?id=${aucId}&portal=audience`, query: { id: aucId, portal: 'audience' } }),
      audienceGet
    );
    assert.equal(audienceGet.statusCode, 200);
    assert.equal(audienceGet.body.auction.teams.find((t) => t.id === teamA.id).logoUrl, sampleRedPng);
    assert.equal(audienceGet.body.auction.config.branding.cplLogoUrl, sampleGoldPng);
    assert.equal(audienceGet.body.auction.config.branding.themePrimary, '#e11d48');
    assert.equal(audienceGet.body.auction.config.branding.themeBgHex, '#270d1a');

    // Verify Owner GET also sees updated branding
    const ownerGet = createRes();
    await auctionHandler(
      createReq({
        method: 'GET',
        url: `/api/auction?id=${aucId}&portal=owner`,
        headers: { cookie: ownerCookie },
        query: { id: aucId, portal: 'owner' }
      }),
      ownerGet
    );
    assert.equal(ownerGet.statusCode, 200);
    assert.equal(ownerGet.body.auction.config.branding.themeSecondary, '#fbbf24');

    // 7. update-config (custom & useCplPreset) preserves branding instead of wiping it!
    const cfgSaveRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'update-config',
          auctionId: aucId,
          title: 'Branding Preserved Arena',
          config: { purseCap: 70000 }
        }
      }),
      cfgSaveRes
    );
    assert.equal(cfgSaveRes.statusCode, 200);
    assert.equal(cfgSaveRes.body.auction.config.purseCap, 70000);
    assert.equal(cfgSaveRes.body.auction.config.branding.cplLogoUrl, sampleGoldPng);
    assert.equal(cfgSaveRes.body.auction.config.branding.themePrimary, '#e11d48');

    const presetResetRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'update-config',
          auctionId: aucId,
          useCplPreset: true
        }
      }),
      presetResetRes
    );
    assert.equal(presetResetRes.statusCode, 200);
    assert.equal(presetResetRes.body.auction.config.branding.cplLogoUrl, sampleGoldPng);
    assert.equal(presetResetRes.body.auction.config.branding.themeBgHex, '#270d1a');

    // 8. Reset branding restores studio defaults
    const resetBrandRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'update-branding', auctionId: aucId, reset: true }
      }),
      resetBrandRes
    );
    assert.equal(resetBrandRes.statusCode, 200);
    assert.equal(resetBrandRes.body.auction.config.branding.cplLogoUrl, '');
    assert.equal(resetBrandRes.body.auction.config.branding.themePrimary, '#f59e0b');
    assert.equal(resetBrandRes.body.auction.config.branding.themeSecondary, '#22d3ee');
    assert.equal(resetBrandRes.body.auction.config.branding.themeBgHex, '#06080d');
    assert.equal(resetBrandRes.body.auction.config.branding.useLogoBackdrop, true);
  } finally {
    mem.restore();
  }
});

test('Mega Auction: Live Auction Chat identity isolation, cross-portal sync, rate limit & management moderation', async () => {
  const mem = createMemorySupabase();

  try {
    // 1. Setup auction & 2 teams (Dhurandhar claimed by owner)
    const cr = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: { action: 'create-auction', title: 'Live Chat Room Audit', managementPassword: 'ChatMgmt#2026', useCplPreset: true }
      }),
      cr
    );
    assert.equal(cr.statusCode, 201);
    const aucId = cr.body.auction.id;
    const mgmtCookie = extractCookiesHeader(cr);

    const teamRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'upsert-team',
          auctionId: aucId,
          name: 'Dhurandhar',
          tag: 'DHU',
          color: '#dc143c',
          ownerPassword: 'dhu-owner-pass',
          purseTotal: 60000,
          purseRemaining: 60000
        }
      }),
      teamRes
    );
    assert.equal(teamRes.statusCode, 200);
    const dhuTeam = teamRes.body.auction.teams.find((t) => t.tag === 'DHU');

    const unlockRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: { action: 'unlock-owner', auctionId: aucId, portal: 'owner', teamId: dhuTeam.id, password: 'dhu-owner-pass' }
      }),
      unlockRes
    );
    assert.equal(unlockRes.statusCode, 200);
    const ownerCookie = extractCookiesHeader(unlockRes);

    // 2. Empty message rejected with 400
    const emptyRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        ip: '198.51.100.1',
        body: { action: 'send-chat', auctionId: aucId, portal: 'audience', displayName: 'Fan', message: '   ' }
      }),
      emptyRes
    );
    assert.equal(emptyRes.statusCode, 400);

    // 3. Audience message cannot spoof role or teamName/teamTag
    const audChatRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        ip: '198.51.100.1',
        body: {
          action: 'send-chat',
          auctionId: aucId,
          portal: 'audience',
          displayName: 'Fan_One',
          role: 'management',
          teamName: 'FakeAdmin',
          teamTag: 'HOST',
          message: 'Go Dhurandhar!'
        }
      }),
      audChatRes
    );
    assert.equal(audChatRes.statusCode, 200);
    assert.equal(audChatRes.body.message.role, 'audience');
    assert.equal(audChatRes.body.message.teamName, '');
    assert.equal(audChatRes.body.message.teamTag, '');
    assert.equal(audChatRes.body.message.displayName, 'Fan_One');
    assert.equal(audChatRes.body.message.text, 'Go Dhurandhar!');
    const audMsgId = audChatRes.body.message.id;
    assert.ok(audMsgId);

    // 4. Owner message gets server-verified team metadata
    const ownerChatRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        ip: '198.51.100.2',
        headers: { cookie: ownerCookie },
        body: {
          action: 'send-chat',
          auctionId: aucId,
          portal: 'owner',
          displayName: 'Captain',
          message: 'Ready to bid big!'
        }
      }),
      ownerChatRes
    );
    assert.equal(ownerChatRes.statusCode, 200);
    assert.equal(ownerChatRes.body.message.role, 'owner');
    assert.equal(ownerChatRes.body.message.teamName, 'Dhurandhar');
    assert.equal(ownerChatRes.body.message.teamTag, 'DHU');
    assert.equal(ownerChatRes.body.message.teamColor, '#dc143c');
    assert.equal(ownerChatRes.body.message.displayName, 'Captain');

    // 5. Management message gets HOST identity by default
    const mgmtChatRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        ip: '198.51.100.3',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'send-chat',
          auctionId: aucId,
          portal: 'management',
          displayName: '',
          message: 'Lot 2 starts now'
        }
      }),
      mgmtChatRes
    );
    assert.equal(mgmtChatRes.statusCode, 200);
    assert.equal(mgmtChatRes.body.message.role, 'management');
    assert.equal(mgmtChatRes.body.message.teamTag, 'MGMT');
    assert.equal(mgmtChatRes.body.message.displayName, 'Management');

    // 6. Cross-portal GET reflects all 3 chat messages
    const audGetRes = createRes();
    await auctionHandler(
      createReq({ method: 'GET', url: `/api/auction?id=${aucId}&portal=audience`, query: { id: aucId, portal: 'audience' } }),
      audGetRes
    );
    assert.equal(audGetRes.statusCode, 200);
    assert.equal(audGetRes.body.auction.liveState.chatMessages.length, 3);

    // 7. Non-management callers rejected with 403 on delete-chat & clear-chat
    for (const [headers, act] of [
      [{}, 'delete-chat'],
      [{ cookie: ownerCookie }, 'delete-chat'],
      [{}, 'clear-chat'],
      [{ cookie: ownerCookie }, 'clear-chat']
    ]) {
      const deniedRes = createRes();
      await auctionHandler(
        createReq({
          method: 'POST',
          url: '/api/auction',
          headers,
          body: { action: act, auctionId: aucId, messageId: audMsgId }
        }),
        deniedRes
      );
      assert.equal(deniedRes.statusCode, 403);
    }

    // 8. Management delete-chat removes targeted message
    const delRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'delete-chat', auctionId: aucId, messageId: audMsgId }
      }),
      delRes
    );
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.body.auction.liveState.chatMessages.length, 2);
    assert.equal(delRes.body.auction.liveState.chatMessages.some((m) => m.id === audMsgId), false);

    // 9. Per-IP rate limit blocks 13th message within 30s with 429
    for (let i = 1; i <= 12; i++) {
      const rlOk = createRes();
      await auctionHandler(
        createReq({
          method: 'POST',
          url: '/api/auction',
          ip: '198.51.100.99',
          body: { action: 'send-chat', auctionId: aucId, portal: 'audience', displayName: 'Spammer', message: `Burst ${i}` }
        }),
        rlOk
      );
      assert.equal(rlOk.statusCode, 200);
    }
    const rlBlocked = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        ip: '198.51.100.99',
        body: { action: 'send-chat', auctionId: aucId, portal: 'audience', displayName: 'Spammer', message: 'Burst 13' }
      }),
      rlBlocked
    );
    assert.equal(rlBlocked.statusCode, 429);

    // 10. Management clear-chat empties all messages
    const clearRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'clear-chat', auctionId: aucId }
      }),
      clearRes
    );
    assert.equal(clearRes.statusCode, 200);
    assert.deepEqual(clearRes.body.auction.liveState.chatMessages, []);
  } finally {
    mem.restore();
  }
});

test('Mega Auction: Lossless Player Pool Export & Auto-Fill Import (RFC-4180 CSV, JSON + Photos, RTM Re-Link & skipDuplicates)', async () => {
  const mem = createMemorySupabase();

  try {
    const samplePhotoPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    const makeAuctionWithTeams = async (title) => {
      const cr = createRes();
      await auctionHandler(
        createReq({
          method: 'POST',
          url: '/api/auction',
          body: { action: 'create-auction', title, managementPassword: 'PoolExport#9', useCplPreset: true }
        }),
        cr
      );
      assert.equal(cr.statusCode, 201);
      const aucId = cr.body.auction.id;
      const cookie = extractCookiesHeader(cr);

      const addT = async (name, tag) => {
        const tr = createRes();
        await auctionHandler(
          createReq({
            method: 'POST',
            url: '/api/auction',
            headers: { cookie },
            body: { action: 'upsert-team', auctionId: aucId, name, tag, ownerPassword: `${tag.toLowerCase()}-pass` }
          }),
          tr
        );
        assert.equal(tr.statusCode, 200);
        return tr.body.auction.teams.find((t) => t.tag === tag);
      };
      const tDhu = await addT('Team Dhurandhar', 'DHU');
      const tApx = await addT('Apex Royals', 'APX');
      return { aucId, cookie, tDhu, tApx };
    };

    // 1. Source Auction A & Target Auction B + C (each with distinct fresh team IDs)
    const aucA = await makeAuctionWithTeams('Source Pool Auction');
    const aucB = await makeAuctionWithTeams('CSV Target Auction');
    const aucC = await makeAuctionWithTeams('JSON Target Auction');
    assert.notEqual(aucA.tDhu.id, aucB.tDhu.id);
    assert.notEqual(aucA.tDhu.id, aucC.tDhu.id);

    // Non-management caller blocked with 403 on add-players
    const unauthAdd = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: { action: 'add-players', auctionId: aucA.aucId, bulkText: 'Guest,1,Flex' }
      }),
      unauthAdd
    );
    assert.equal(unauthAdd.statusCode, 403);

    // 2. Test RFC-4180 CSV with UTF-8 BOM, reordered headers, quoted commas, escaped quotes, Excel numbers, 0 vs null custom base
    const csvImport =
      '\uFEFFPrevPrice,Name,PrevTeam,Role,ActiveSkill,CustomBasePrice,Loadout,UID\r\n' +
      '"8,000","Ace ""Pro"" Striker",Team Dhurandhar,Rusher,"Alok, Kelly","5,000","Bonfire, Armor",1001\r\n' +
      '3500,ZeroBase_Flex,APX,CustomCaptain,Tatsuya,0,Scanner,2002\r\n' +
      '0,DefaultBase_NoUid,,Sniper,Moco,,Falco,\r\n';

    const csvRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: aucB.cookie },
        body: { action: 'add-players', auctionId: aucB.aucId, bulkText: csvImport }
      }),
      csvRes
    );
    assert.equal(csvRes.statusCode, 200);
    assert.equal(csvRes.body.addedCount, 3);
    assert.equal(csvRes.body.skippedCount, 0);

    const bPlayers = csvRes.body.auction.players;
    assert.equal(bPlayers.length, 3);
    assert.equal(bPlayers[0].name, 'Ace "Pro" Striker');
    assert.equal(bPlayers[0].uid, '1001');
    assert.equal(bPlayers[0].activeSkill, 'Alok, Kelly');
    assert.equal(bPlayers[0].loadout, 'Bonfire, Armor');
    assert.equal(bPlayers[0].customBasePrice, 5000);
    assert.equal(bPlayers[0].previousTeamId, aucB.tDhu.id);
    assert.equal(bPlayers[0].previousTeamName, 'Team Dhurandhar');
    assert.equal(bPlayers[0].previousPrice, 8000);

    assert.equal(bPlayers[1].name, 'ZeroBase_Flex');
    assert.equal(bPlayers[1].role, 'CustomCaptain');
    assert.equal(bPlayers[1].customBasePrice, 0);
    assert.equal(bPlayers[1].previousTeamId, aucB.tApx.id);
    assert.equal(bPlayers[1].previousTeamName, 'Apex Royals');
    assert.equal(bPlayers[1].previousPrice, 3500);

    assert.equal(bPlayers[2].name, 'DefaultBase_NoUid');
    assert.equal(bPlayers[2].uid, '');
    assert.equal(bPlayers[2].customBasePrice, null);
    assert.equal(bPlayers[2].previousTeamId, null);
    assert.equal(bPlayers[2].previousPrice, 0);

    // 3. Pasted JSON via bulkText + stale source previousTeamId fallback to Name/Tag + photoUrl + skipDuplicates
    const jsonBulkPayload = JSON.stringify({
      format: 'vortex-auction-players',
      version: 1,
      players: [
        {
          name: 'Ace "Pro" Striker',
          uid: '1001',
          role: 'Rusher',
          activeSkill: 'Alok, Kelly',
          loadout: 'Bonfire, Armor',
          customBasePrice: 5000,
          previousTeamId: aucA.tDhu.id,
          previousTeamName: 'Team Dhurandhar',
          previousTeamTag: 'DHU',
          previousPrice: 8000,
          photoUrl: samplePhotoPng
        },
        {
          name: 'DuplicateUidPlayer',
          uid: '1001',
          role: 'Flex'
        },
        {
          name: 'ZeroBase_Flex',
          uid: '2002',
          role: 'CustomCaptain',
          customBasePrice: 0,
          previousTeamTag: 'APX',
          previousPrice: 3500
        },
        {
          name: 'DefaultBase_NoUid',
          uid: '',
          role: 'Sniper',
          customBasePrice: null
        },
        {
          name: 'DefaultBase_NoUid',
          uid: '',
          role: 'Sniper'
        },
        {
          name: 'DefaultBase_NoUid',
          uid: '9999',
          role: 'Sniper'
        }
      ]
    });

    const jsonRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: aucC.cookie },
        body: {
          action: 'add-players',
          auctionId: aucC.aucId,
          bulkText: jsonBulkPayload,
          skipDuplicates: true
        }
      }),
      jsonRes
    );
    assert.equal(jsonRes.statusCode, 200);
    assert.equal(jsonRes.body.addedCount, 4);
    assert.equal(jsonRes.body.skippedCount, 2);

    const cPlayers = jsonRes.body.auction.players;
    assert.equal(cPlayers.length, 4);
    assert.equal(cPlayers[0].photoUrl, samplePhotoPng);
    assert.equal(cPlayers[0].previousTeamId, aucC.tDhu.id);
    assert.equal(cPlayers[0].previousTeamName, 'Team Dhurandhar');
    assert.equal(cPlayers[1].customBasePrice, 0);
    assert.equal(cPlayers[1].previousTeamId, aucC.tApx.id);
    assert.equal(cPlayers[2].customBasePrice, null);
    assert.equal(cPlayers[3].uid, '9999');

    // 4. Re-importing same structured 6-item list with skipDuplicates skips all 6 cleanly
    const reimportRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: aucC.cookie },
        body: {
          action: 'add-players',
          auctionId: aucC.aucId,
          players: JSON.parse(jsonBulkPayload).players,
          skipDuplicates: true
        }
      }),
      reimportRes
    );
    assert.equal(reimportRes.statusCode, 200);
    assert.equal(reimportRes.body.addedCount, 0);
    assert.equal(reimportRes.body.skippedCount, 6);
    assert.equal(reimportRes.body.auction.players.length, 4);
  } finally {
    mem.restore();
  }
});

test('Mega Auction: Team Edit Manual Pre-Added Players, Manual Auction Start & Player Presentation, and Final Squads Completion', async () => {
  const mem = createMemorySupabase();

  try {
    // 1. Setup auction (squadSize = 3, purse = 30000)
    const cr = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: {
          action: 'create-auction',
          title: 'Manual Control & PreAdd Arena',
          managementPassword: 'ManualPass#2026',
          config: { purseCap: 30000, squadSize: 3, stdBasePrice: 2000, reservePerSlot: 2000, lotDurationSec: 60 }
        }
      }),
      cr
    );
    assert.equal(cr.statusCode, 201);
    const aucId = cr.body.auction.id;
    const mgmtCookie = extractCookiesHeader(cr);

    // 2. Create Team Alpha with 1 manual pre-added player directly via upsert-team (not in pool)
    const createAlphaRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'upsert-team',
          auctionId: aucId,
          name: 'Team Alpha',
          tag: 'ALP',
          ownerPassword: 'alpha-owner-pass',
          preAddedPlayers: [{ name: 'Alpha_PreCaptain', role: 'IGL', activeSkill: 'Alok', uid: '501', price: 6000 }]
        }
      }),
      createAlphaRes
    );
    assert.equal(createAlphaRes.statusCode, 200);
    assert.equal(createAlphaRes.body.auction.players.length, 0);
    const tAlpha = createAlphaRes.body.auction.teams.find((t) => t.tag === 'ALP');
    assert.equal(tAlpha.preAddedCount, 1);
    assert.equal(tAlpha.filledSlots, 1);
    assert.equal(tAlpha.openSlots, 2);
    assert.equal(tAlpha.purseRemaining, 24000);
    assert.equal(tAlpha.roster[0].name, 'Alpha_PreCaptain');
    assert.equal(tAlpha.roster[0].status, 'PRE_ADDED');

    // Create Team Bravo cleanly (empty preAdded, allowedBuys = 2 to test combined allowedBuys + preAdd non-double-count)
    const createBravoRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'upsert-team', auctionId: aucId, name: 'Team Bravo', tag: 'BRV', ownerPassword: 'bravo-owner-pass', allowedBuys: 2 }
      }),
      createBravoRes
    );
    assert.equal(createBravoRes.statusCode, 200);
    const tBravo = createBravoRes.body.auction.teams.find((t) => t.tag === 'BRV');
    assert.equal(tBravo.filledSlots, 1);
    assert.equal(tBravo.openSlots, 2);

    // Non-management callers blocked (403) from add-team-pre-player & remove-team-pre-player
    const unauthPre = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: { action: 'add-team-pre-player', auctionId: aucId, teamId: tBravo.id, name: 'Unauthorized' }
      }),
      unauthPre
    );
    assert.equal(unauthPre.statusCode, 403);

    // 3. Edit Team Bravo: add manual pre-player via add-team-pre-player (replaces anonymous slot cleanly!)
    const preAddBrv1 = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'add-team-pre-player',
          auctionId: aucId,
          teamId: tBravo.id,
          name: 'Bravo_PreSniper',
          role: 'Sniper',
          activeSkill: 'Moco',
          uid: '601',
          price: 5000
        }
      }),
      preAddBrv1
    );
    assert.equal(preAddBrv1.statusCode, 200);
    assert.equal(preAddBrv1.body.auction.players.length, 0);
    const brvAfterPre1 = preAddBrv1.body.auction.teams.find((t) => t.id === tBravo.id);
    assert.equal(brvAfterPre1.preAddedCount, 1);
    assert.equal(brvAfterPre1.preFilledSlots, 0);
    assert.equal(brvAfterPre1.filledSlots, 1);
    assert.equal(brvAfterPre1.openSlots, 2);
    assert.equal(brvAfterPre1.purseRemaining, 25000);

    // Price > remaining purse -> 400
    const tooExpensivePre = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'add-team-pre-player', auctionId: aucId, teamId: tBravo.id, name: 'OverBudget', price: 26000 }
      }),
      tooExpensivePre
    );
    assert.equal(tooExpensivePre.statusCode, 400);

    // Fill Bravo completely (2 more) -> 4th must fail with 400 Squad Full -> remove 1 and refund purse
    const add2 = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'add-team-pre-player', auctionId: aucId, teamId: tBravo.id, name: 'Temp_Slot_Fill', price: 4000 }
      }),
      add2
    );
    assert.equal(add2.statusCode, 200);
    const tempId = add2.body.player.id;

    const add3 = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'add-team-pre-player', auctionId: aucId, teamId: tBravo.id, name: 'Temp_Slot_3', price: 1000 }
      }),
      add3
    );
    assert.equal(add3.statusCode, 200);
    assert.equal(add3.body.auction.teams.find((t) => t.id === tBravo.id).openSlots, 0);

    const add4 = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'add-team-pre-player', auctionId: aucId, teamId: tBravo.id, name: 'Fourth_Overflow', price: 0 }
      }),
      add4
    );
    assert.equal(add4.statusCode, 400);

    // Remove Temp_Slot_Fill & Temp_Slot_3 -> purse refunds 4000 + 1000 = back to 25000, leaving Bravo_PreSniper
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'remove-team-pre-player', auctionId: aucId, teamId: tBravo.id, playerId: tempId } }),
      createRes()
    );
    const rm3 = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'remove-team-pre-player', auctionId: aucId, teamId: tBravo.id, playerId: add3.body.player.id } }),
      rm3
    );
    assert.equal(rm3.statusCode, 200);
    const brvCleaned = rm3.body.auction.teams.find((t) => t.id === tBravo.id);
    assert.equal(brvCleaned.purseRemaining, 25000);
    assert.equal(brvCleaned.preAddedCount, 1);

    // 4. Add 2 pool players (First_In_Queue & Second_Chosen_Manually)
    const addPoolRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'add-players',
          auctionId: aucId,
          players: [
            { name: 'First_In_Queue', uid: '701', role: 'Rusher', activeSkill: 'Tatsuya' },
            { name: 'Second_Chosen_Manually', uid: '702', role: 'Supporter', activeSkill: 'Dimitri' }
          ]
        }
      }),
      addPoolRes
    );
    assert.equal(addPoolRes.statusCode, 200);
    const pFirst = addPoolRes.body.auction.players.find((p) => p.name === 'First_In_Queue');
    const pSecond = addPoolRes.body.auction.players.find((p) => p.name === 'Second_Chosen_Manually');

    // 5. Start Auction Manually -> status becomes LIVE, phase stays IDLE, currentPlayer is null, manualPresentation = true
    const startManualRes = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'START_MANUAL' } }),
      startManualRes
    );
    assert.equal(startManualRes.statusCode, 200);
    assert.equal(startManualRes.body.auction.status, 'LIVE');
    assert.equal(startManualRes.body.auction.liveState.phase, 'IDLE');
    assert.equal(startManualRes.body.auction.currentPlayer, null);
    assert.equal(startManualRes.body.auction.config.manualPresentation, true);

    // Claim owners to bid
    const unlockOwner = async (teamId, pw) => {
      const r = createRes();
      await auctionHandler(createReq({ method: 'POST', url: '/api/auction', body: { action: 'unlock-owner', auctionId: aucId, portal: 'owner', teamId, password: pw } }), r);
      assert.equal(r.statusCode, 200);
      return extractCookiesHeader(r);
    };
    const alphaCk = await unlockOwner(tAlpha.id, 'alpha-owner-pass');
    const bravoCk = await unlockOwner(tBravo.id, 'bravo-owner-pass');

    // 6. Manually present Second_Chosen_Manually before First_In_Queue via JUMP_PLAYER
    const present2Res = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'JUMP_PLAYER', playerId: pSecond.id } }),
      present2Res
    );
    assert.equal(present2Res.statusCode, 200);
    assert.equal(present2Res.body.auction.liveState.phase, 'BIDDING');
    assert.equal(present2Res.body.auction.currentPlayer.id, pSecond.id);

    // Suspense check: while pFirst is still POOL and pSecond is ON_BLOCK, Audience GET redacts pFirst identity
    const audMidGet = createRes();
    await auctionHandler(createReq({ method: 'GET', url: `/api/auction?id=${aucId}&portal=audience`, query: { id: aucId, portal: 'audience' } }), audMidGet);
    assert.equal(audMidGet.statusCode, 200);
    assert.equal(audMidGet.body.auction.players.length, 2);
    const audFirst = audMidGet.body.auction.players.find((p) => p.id === pFirst.id);
    const audSecond = audMidGet.body.auction.players.find((p) => p.id === pSecond.id);
    assert.equal(audFirst.status, 'POOL');
    assert.equal(audFirst.name, '');
    assert.equal(audFirst.uid, '');
    assert.equal(audFirst.role, '');
    assert.equal(audFirst.activeSkill, '');
    assert.equal(audFirst.photoUrl, '');
    assert.equal(audSecond.name, 'Second_Chosen_Manually');

    // Claimed Owner GET still sees full upcoming pFirst identity
    const ownerMidGet = createRes();
    await auctionHandler(
      createReq({ method: 'GET', url: `/api/auction?id=${aucId}&portal=owner`, query: { id: aucId, portal: 'owner' }, headers: { cookie: alphaCk } }),
      ownerMidGet
    );
    assert.equal(ownerMidGet.statusCode, 200);
    assert.equal(ownerMidGet.body.auction.players.find((p) => p.id === pFirst.id).name, 'First_In_Queue');

    // Alpha bids 2000 & Management hammers SOLD -> in manual mode, holds at IDLE without auto-presenting First_In_Queue!
    await auctionHandler(createReq({ method: 'POST', url: '/api/auction', headers: { cookie: alphaCk }, body: { action: 'place-bid', auctionId: aucId, portal: 'owner' } }), createRes());
    const sold2Res = createRes();
    await auctionHandler(createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'FORCE_SOLD' } }), sold2Res);
    assert.equal(sold2Res.statusCode, 200);
    assert.equal(sold2Res.body.auction.status, 'LIVE');
    assert.equal(sold2Res.body.auction.liveState.phase, 'IDLE');
    assert.equal(sold2Res.body.auction.currentPlayer, null);
    assert.equal(sold2Res.body.auction.players.find((p) => p.id === pFirst.id).status, 'POOL');

    // 7. Manually present First_In_Queue -> Bravo bids -> Hammer SOLD -> pool is exhausted -> status becomes COMPLETED!
    const present1Res = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'JUMP_PLAYER', playerId: pFirst.id } }),
      present1Res
    );
    assert.equal(present1Res.statusCode, 200);
    assert.equal(present1Res.body.auction.currentPlayer.id, pFirst.id);

    await auctionHandler(createReq({ method: 'POST', url: '/api/auction', headers: { cookie: bravoCk }, body: { action: 'place-bid', auctionId: aucId, portal: 'owner' } }), createRes());
    const sold1Res = createRes();
    await auctionHandler(createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'FORCE_SOLD' } }), sold1Res);
    assert.equal(sold1Res.statusCode, 200);
    assert.equal(sold1Res.body.auction.status, 'COMPLETED');
    assert.equal(sold1Res.body.auction.liveState.phase, 'COMPLETED');

    // Audience GET sees finalized teams containing BOTH manual pre-added & auction-sold players
    const audFinalGet = createRes();
    await auctionHandler(createReq({ method: 'GET', url: `/api/auction?id=${aucId}&portal=audience`, query: { id: aucId, portal: 'audience' } }), audFinalGet);
    assert.equal(audFinalGet.statusCode, 200);
    assert.equal(audFinalGet.body.auction.status, 'COMPLETED');
    const finalAlpha = audFinalGet.body.auction.teams.find((t) => t.id === tAlpha.id);
    const finalBravo = audFinalGet.body.auction.teams.find((t) => t.id === tBravo.id);
    assert.deepEqual(finalAlpha.roster.map((p) => p.name), ['Alpha_PreCaptain', 'Second_Chosen_Manually']);
    assert.deepEqual(finalBravo.roster.map((p) => p.name), ['Bravo_PreSniper', 'First_In_Queue']);

    // 8. RESET_AUCTION returns pool players to POOL while preserving manual pre-added team players & deducting their cost cleanly
    const resetRes = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'RESET_AUCTION' } }),
      resetRes
    );
    assert.equal(resetRes.statusCode, 200);
    const resetAlpha = resetRes.body.auction.teams.find((t) => t.id === tAlpha.id);
    assert.equal(resetAlpha.preAddedCount, 1);
    assert.equal(resetAlpha.purseRemaining, 24000);
    assert.deepEqual(resetAlpha.roster.map((p) => p.name), ['Alpha_PreCaptain']);
    assert.equal(resetRes.body.auction.players.every((p) => p.status === 'POOL'), true);
  } finally {
    mem.restore();
  }
});

test('Mega Auction: Strict Manual-Only Presentation, Millisecond Sync Delta/Media Endpoints & Realtime Broadcast Sanitization', async () => {
  const mem = createMemorySupabase();

  try {
    const samplePng1 =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const samplePng2 =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

    const createResObj = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        body: {
          action: 'create-auction',
          title: 'Realtime Delta Sync Test',
          managementPassword: 'SyncPassword#9',
          useCplPreset: true
        }
      }),
      createResObj
    );
    assert.equal(createResObj.statusCode, 201);
    const aucId = createResObj.body.auction.id;
    const mgmtCookie = extractCookiesHeader(createResObj);
    assert.equal(createResObj.body.auction.config.manualPresentation, true);

    // SET_MANUAL_MODE false is ignored — manualPresentation remains strictly true
    const forceAutoAttempt = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'control-auction', auctionId: aucId, command: 'SET_MANUAL_MODE', manualPresentation: false }
      }),
      forceAutoAttempt
    );
    assert.equal(forceAutoAttempt.statusCode, 200);
    assert.equal(forceAutoAttempt.body.auction.config.manualPresentation, true);

    // Add 2 teams with logos & branding CPL logo
    const t1Res = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'upsert-team', auctionId: aucId, name: 'Sync Sharks', tag: 'SHK', ownerPassword: 'shk-pass', logoUrl: samplePng1 }
      }),
      t1Res
    );
    assert.equal(t1Res.statusCode, 200);
    const tSharks = t1Res.body.auction.teams.find((t) => t.tag === 'SHK');

    const t2Res = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'upsert-team', auctionId: aucId, name: 'Pulse Eagles', tag: 'EGL', ownerPassword: 'egl-pass', logoUrl: samplePng2 }
      }),
      t2Res
    );
    assert.equal(t2Res.statusCode, 200);
    const tEagles = t2Res.body.auction.teams.find((t) => t.tag === 'EGL');

    const brandRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'update-branding', auctionId: aucId, cplLogoUrl: samplePng1, themePrimary: '#f59e0b' }
      }),
      brandRes
    );
    assert.equal(brandRes.statusCode, 200);

    // Add two players with photos
    const addPlayersRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: {
          action: 'add-players',
          auctionId: aucId,
          players: [
            { name: 'Visible_Presented_Star', uid: '801', role: 'Rusher', photoUrl: samplePng1 },
            { name: 'Hidden_Pool_Star', uid: '802', role: 'Sniper', photoUrl: samplePng2 }
          ]
        }
      }),
      addPlayersRes
    );
    assert.equal(addPlayersRes.statusCode, 200);
    const pPresented = addPlayersRes.body.auction.players.find((p) => p.name === 'Visible_Presented_Star');
    const pHidden = addPlayersRes.body.auction.players.find((p) => p.name === 'Hidden_Pool_Star');

    // START opens floor in IDLE with no auto-presented player
    const startFloorRes = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'START' } }),
      startFloorRes
    );
    assert.equal(startFloorRes.statusCode, 200);
    assert.equal(startFloorRes.body.auction.status, 'LIVE');
    assert.equal(startFloorRes.body.auction.liveState.phase, 'IDLE');
    assert.equal(startFloorRes.body.auction.currentPlayer, null);

    // NEXT_PLAYER when IDLE rejects with 400 (no automatic queue pop!)
    const idleNextRes = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'NEXT_PLAYER' } }),
      idleNextRes
    );
    assert.equal(idleNextRes.statusCode, 400);

    // Audience cannot fetch unpresented POOL player photo (403)
    const hiddenPhotoRes = createRes();
    await auctionHandler(
      createReq({
        method: 'GET',
        url: `/api/auction?id=${aucId}&photoFor=${pHidden.id}&portal=audience`,
        query: { id: aucId, photoFor: pHidden.id, portal: 'audience' }
      }),
      hiddenPhotoRes
    );
    assert.equal(hiddenPhotoRes.statusCode, 403);

    // Management manually presents Visible_Presented_Star -> broadcast emitted without base64 or POOL names
    const jumpRes = createRes();
    await auctionHandler(
      createReq({
        method: 'POST',
        url: '/api/auction',
        headers: { cookie: mgmtCookie },
        body: { action: 'control-auction', auctionId: aucId, command: 'JUMP_PLAYER', playerId: pPresented.id, liteResponse: true }
      }),
      jumpRes
    );
    assert.equal(jumpRes.statusCode, 200);
    assert.equal(jumpRes.body.auction.mediaStripped, true);
    assert.equal(jumpRes.body.auction.currentPlayer.name, 'Visible_Presented_Star');
    assert.equal(jumpRes.body.auction.currentPlayer.hasPhoto, true);
    assert.ok(jumpRes.body.auction.currentPlayer.photoUrl.startsWith('data:image/'), 'new currentPlayer photo included inline when curPhotoHash not matched');
    const curHash = jumpRes.body.auction.currentPlayer.photoHash;

    // Inspect Realtime broadcast payload from JUMP_PLAYER
    const lastBroadcast = mem.broadcasts.at(-1);
    assert.equal(lastBroadcast.topic, `auction:${aucId}`);
    assert.equal(lastBroadcast.event, 'auction_sync');
    const broadcastText = JSON.stringify(lastBroadcast.payload);
    assert.equal(broadcastText.includes('data:image/'), false, 'Realtime broadcast must never contain base64 images');
    assert.equal(broadcastText.includes('Hidden_Pool_Star'), false, 'Realtime broadcast must never expose unpresented POOL player names');
    assert.equal(broadcastText.includes('ownerPassHash'), false, 'Realtime broadcast must never contain password hashes');

    // since + lite=1 short-circuits with { unchanged: true }
    const latestTs = jumpRes.body.auction.updatedAt;
    const unchangedGet = createRes();
    await auctionHandler(
      createReq({
        method: 'GET',
        url: `/api/auction?id=${aucId}&portal=audience&lite=1&since=${encodeURIComponent(latestTs)}`,
        query: { id: aucId, portal: 'audience', lite: '1', since: latestTs }
      }),
      unchangedGet
    );
    assert.equal(unchangedGet.statusCode, 200);
    assert.equal(unchangedGet.body.unchanged, true);
    assert.equal(unchangedGet.body.auction, undefined);

    // lite=1&media=0&curPhotoHash=<curHash> strips ALL base64 media cleanly while preserving metadata hashes
    const liteMediaZeroGet = createRes();
    await auctionHandler(
      createReq({
        method: 'GET',
        url: `/api/auction?id=${aucId}&portal=audience&lite=1&media=0&curPhotoHash=${curHash}`,
        query: { id: aucId, portal: 'audience', lite: '1', media: '0', curPhotoHash: curHash }
      }),
      liteMediaZeroGet
    );
    assert.equal(liteMediaZeroGet.statusCode, 200);
    assert.equal(liteMediaZeroGet.body.auction.mediaStripped, true);
    assert.equal(liteMediaZeroGet.body.auction.currentPlayer.photoUrl, '', 'curPhotoHash match omits inline base64');
    assert.equal(liteMediaZeroGet.body.auction.currentPlayer.hasPhoto, true);
    assert.equal(liteMediaZeroGet.body.auction.config.branding.cplLogoUrl, '');
    assert.equal(liteMediaZeroGet.body.auction.config.branding.hasCplLogo, true);
    assert.equal(liteMediaZeroGet.body.auction.teams.every((t) => t.logoUrl === '' && t.hasLogo === true), true);

    // Single photo endpoint returns 200 for presented ON_BLOCK player
    const photoForRes = createRes();
    await auctionHandler(
      createReq({
        method: 'GET',
        url: `/api/auction?id=${aucId}&photoFor=${pPresented.id}&portal=audience`,
        query: { id: aucId, photoFor: pPresented.id, portal: 'audience' }
      }),
      photoForRes
    );
    assert.equal(photoForRes.statusCode, 200);
    assert.equal(photoForRes.body.photoUrl, samplePng1);
    assert.equal(photoForRes.body.photoHash, curHash);

    // Bid + Sell Visible_Presented_Star -> stays IDLE with Hidden_Pool_Star still in POOL; roster strips photoUrl on media=0
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'place-bid', auctionId: aucId, teamId: tSharks.id } }),
      createRes()
    );
    const sellPresented = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'FORCE_SOLD' } }),
      sellPresented
    );
    assert.equal(sellPresented.statusCode, 200);
    assert.equal(sellPresented.body.auction.liveState.phase, 'IDLE');
    assert.equal(sellPresented.body.auction.currentPlayer, null);

    const rosterStripCheck = createRes();
    await auctionHandler(
      createReq({
        method: 'GET',
        url: `/api/auction?id=${aucId}&portal=audience&lite=1&media=0`,
        query: { id: aucId, portal: 'audience', lite: '1', media: '0' }
      }),
      rosterStripCheck
    );
    assert.equal(rosterStripCheck.statusCode, 200);
    const sharkRoster = rosterStripCheck.body.auction.teams.find((t) => t.id === tSharks.id).roster;
    assert.equal(sharkRoster.length, 1);
    assert.equal(sharkRoster[0].photoUrl, '');
    assert.equal(sharkRoster[0].hasPhoto, true);

    // Even REBUILD_UNSOLD keeps phase IDLE and never auto-presents
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'JUMP_PLAYER', playerId: pHidden.id } }),
      createRes()
    );
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'FORCE_UNSOLD' } }),
      createRes()
    );
    const rebuildRes = createRes();
    await auctionHandler(
      createReq({ method: 'POST', url: '/api/auction', headers: { cookie: mgmtCookie }, body: { action: 'control-auction', auctionId: aucId, command: 'REBUILD_UNSOLD' } }),
      rebuildRes
    );
    assert.equal(rebuildRes.statusCode, 200);
    assert.equal(rebuildRes.body.auction.liveState.phase, 'IDLE');
    assert.equal(rebuildRes.body.auction.currentPlayer, null);
    assert.equal(rebuildRes.body.auction.players.find((p) => p.id === pHidden.id).status, 'UNSOLD_QUEUE');
  } finally {
    mem.restore();
  }
});




