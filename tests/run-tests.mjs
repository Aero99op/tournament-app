import test from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
process.env.SESSION_SECRET = 'test-super-secret-signing-key-32bytes';

import authActionHandler from '../api/auth/[action].js';
import googleAuthHandler from '../api/auth/google.js';
import tournamentsHandler from '../api/tournaments.js';
import registerSquadHandler from '../api/register-squad.js';
import scanGmailHandler from '../api/scan-gmail-payments.js';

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
    sms_alerts: []
  };
  let nextTourneyId = 100;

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
