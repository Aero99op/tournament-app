import test from 'node:test';
import assert from 'node:assert/strict';

import googleAuthHandler from '../api/auth/google.js';
import callbackHandler from '../api/auth/callback.js';
import verifySmsHandler from '../api/verify-sms.js';
import autoVerifyHandler from '../api/auto-verify-squad.js';
import scanGmailHandler from '../api/scan-gmail-payments.js';
import registerSquadHandler from '../api/register-squad.js';
import tournamentsHandler, { redactTournamentForViewer } from '../api/tournaments.js';
import { processPaymentText, createWorkerServer } from '../cloud-worker/worker.js';

function createMockRes() {
  const headers = {};
  return {
    statusCode: 200,
    headers,
    body: null,
    redirectLocation: null,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    getHeader(k) { return headers[k.toLowerCase()]; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
    end() { return this; },
    redirect(code, url) { this.statusCode = code; this.redirectLocation = url; return this; }
  };
}

function makeSampleTournament(overrides = {}) {
  return {
    id: 101,
    title: "Vortex Championship",
    slots: 12,
    user_id: "11111111-1111-1111-1111-111111111111",
    placement_points: {
      "1": 12,
      _meta: {
        entryType: "PAID",
        entryFee: 50,
        upiId: "org@upi",
        upiName: "Org",
        userId: "11111111-1111-1111-1111-111111111111",
        verifiedAlerts: []
      }
    },
    teams: [
      {
        slot: 1,
        name: "Alpha Squad",
        tag: "ALP",
        captain: "Cap (Cap_IGN / 12345)",
        whatsapp: "9999988888",
        email: "cap@example.com",
        players: [{ name: "Cap_IGN", uid: "12345", role: "IGL" }],
        paymentStatus: "PENDING",
        paymentAmount: 50,
        utr: "123456789012",
        trCode: "VTX654321",
        paymentProof: "data:image/jpeg;base64,AAAA",
        registeredByUserId: "22222222-2222-2222-2222-222222222222",
        editToken: "secret-edit-token-1"
      }
    ],
    matches: [
      { id: 1, title: "Match 1", map: "Bermuda", roomId: "7778889", roomPass: "PASS99", status: "SCHEDULED", scores: [] }
    ],
    ...overrides
  };
}

test('Google OAuth start & callback use consistent client_id and HttpOnly cookies', async () => {
  const resStart = createMockRes();
  await googleAuthHandler({ method: 'GET', headers: { host: 'vortex.test' }, query: { format: 'json' } }, resStart);
  assert.equal(resStart.statusCode, 200);
  const startClientId = new URL(resStart.body.authUrl).searchParams.get('client_id');
  assert.ok(startClientId);

  const prevSecret = process.env.GOOGLE_CLIENT_SECRET;
  delete process.env.GOOGLE_CLIENT_SECRET;
  const resMissingSecret = createMockRes();
  await callbackHandler({ headers: { host: 'vortex.test' }, query: { code: 'abc' } }, resMissingSecret);
  assert.equal(resMissingSecret.statusCode, 302);
  assert.match(resMissingSecret.redirectLocation, /action=gmail_error/);

  process.env.GOOGLE_CLIENT_SECRET = 'test_secret';
  const origFetch = globalThis.fetch;
  let capturedTokenBody = '';
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('oauth2.googleapis.com/token')) {
      capturedTokenBody = String(opts.body);
      return new Response(JSON.stringify({ access_token: 'g_acc', refresh_token: 'g_ref', expires_in: 3600 }), { status: 200 });
    }
    if (String(url).includes('userinfo')) {
      return new Response(JSON.stringify({ email: 'org@gmail.com' }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };
  try {
    const resCb = createMockRes();
    await callbackHandler({ headers: { host: 'vortex.test' }, query: { code: 'auth_code', state: 'org_1' } }, resCb);
    assert.equal(resCb.statusCode, 302);
    assert.match(resCb.redirectLocation, /action=gmail_connected/);
    assert.ok(capturedTokenBody.includes(encodeURIComponent(startClientId)));
    const cookies = resCb.getHeader('set-cookie');
    assert.ok(Array.isArray(cookies));
    assert.ok(cookies.some(c => c.includes('vtx_gmail_token=g_acc') && c.includes('HttpOnly')));
    assert.ok(cookies.some(c => c.includes('vtx_gmail_refresh=g_ref') && c.includes('HttpOnly')));
  } finally {
    globalThis.fetch = origFetch;
    if (prevSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = prevSecret;
  }
});

test('verify-sms rejects missing/invalid secrets and enforces fee matching', async () => {
  const prevSecret = process.env.VTX_SMS_SECRET;
  delete process.env.VTX_SMS_SECRET;
  const res503 = createMockRes();
  await verifySmsHandler({ method: 'POST', headers: {}, body: { sms: 'Received Rs 50 UTR 123456789012' } }, res503);
  assert.equal(res503.statusCode, 503);

  process.env.VTX_SMS_SECRET = 'super_secret_123';
  const res401 = createMockRes();
  await verifySmsHandler({ method: 'POST', headers: {}, body: { sms: 'Received Rs 50 UTR 123456789012' } }, res401);
  assert.equal(res401.statusCode, 401);

  const origFetch = globalThis.fetch;
  const tourney = makeSampleTournament();
  let patchedBody = null;
  globalThis.fetch = async (url, opts) => {
    if (opts?.method === 'PATCH') {
      patchedBody = JSON.parse(opts.body);
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify([tourney]), { status: 200 });
  };
  try {
    // Underpayment (Rs 10 vs entryFee 50) should NOT approve squad
    const resUnder = createMockRes();
    await verifySmsHandler(
      { method: 'POST', headers: { 'x-secret-key': 'super_secret_123' }, body: { sms: 'Received Rs 10.00 UTR 123456789012' } },
      resUnder
    );
    assert.equal(resUnder.statusCode, 200);
    assert.equal(resUnder.body.matched, false);

    // Full payment (Rs 50) approves squad and stores alert in placement_points._meta
    const resMatch = createMockRes();
    await verifySmsHandler(
      { method: 'POST', headers: { 'x-secret-key': 'super_secret_123' }, body: { sms: 'Received Rs 50.00 Ref 123456789012' } },
      resMatch
    );
    assert.equal(resMatch.statusCode, 200);
    assert.equal(resMatch.body.matched, true);
    assert.equal(patchedBody.teams[0].paymentStatus, 'APPROVED');
    assert.equal(patchedBody.placement_points._meta.verifiedAlerts[0].utr, '123456789012');
  } finally {
    globalThis.fetch = origFetch;
    if (prevSecret === undefined) delete process.env.VTX_SMS_SECRET;
    else process.env.VTX_SMS_SECRET = prevSecret;
  }
});

test('auto-verify-squad validates inputs and approves only on real verified alert', async () => {
  const resBadId = createMockRes();
  await autoVerifyHandler({ method: 'POST', headers: {}, body: { tourneyId: '1&select=*', utr: '123456789012' } }, resBadId);
  assert.equal(resBadId.statusCode, 400);

  const resBadUtr = createMockRes();
  await autoVerifyHandler({ method: 'POST', headers: {}, body: { tourneyId: '101', utr: '1234' } }, resBadUtr);
  assert.equal(resBadUtr.statusCode, 400);

  const origFetch = globalThis.fetch;
  const tourney = makeSampleTournament();
  globalThis.fetch = async () => new Response(JSON.stringify([tourney]), { status: 200 });
  try {
    const resPending = createMockRes();
    await autoVerifyHandler({ method: 'POST', headers: {}, body: { tourneyId: '101', utr: '123456789012' } }, resPending);
    assert.equal(resPending.statusCode, 200);
    assert.equal(resPending.body.approved, false);

    tourney.placement_points._meta.verifiedAlerts.push({ utr: '123456789012' });
    const resOk = createMockRes();
    await autoVerifyHandler({ method: 'POST', headers: {}, body: { tourneyId: '101', utr: '123456789012' } }, resOk);
    assert.equal(resOk.statusCode, 200);
    assert.equal(resOk.body.approved, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('scan-gmail-payments requires Gmail auth cookie and decodes message body', async () => {
  const resNoAuth = createMockRes();
  await scanGmailHandler({ method: 'POST', headers: {}, body: {} }, resNoAuth);
  assert.equal(resNoAuth.statusCode, 401);
  assert.equal(resNoAuth.body.needsAuth, true);

  const origFetch = globalThis.fetch;
  const tourney = makeSampleTournament();
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes('gmail/v1/users/me/messages?')) {
      return new Response(JSON.stringify({ messages: [{ id: 'm1' }] }), { status: 200 });
    }
    if (u.includes('gmail/v1/users/me/messages/m1')) {
      const encodedBody = Buffer.from('Payment received Rs 50 Ref No 123456789012').toString('base64');
      return new Response(JSON.stringify({ snippet: '', payload: { mimeType: 'text/plain', body: { data: encodedBody } } }), { status: 200 });
    }
    if (opts?.method === 'PATCH') {
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify([tourney]), { status: 200 });
  };
  try {
    const resOk = createMockRes();
    await scanGmailHandler({ method: 'POST', headers: { cookie: 'vtx_gmail_token=fake_tok' }, body: {} }, resOk);
    assert.equal(resOk.statusCode, 200);
    assert.equal(resOk.body.approvedSquadsCount, 1);
    assert.equal(resOk.body.approvedSquads[0].utr, '123456789012');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('register-squad enforces auth, duplicate UTR, editToken, and redacts response', async () => {
  const resUnauth = createMockRes();
  await registerSquadHandler({ method: 'POST', headers: {}, body: { tourneyId: '101' } }, resUnauth);
  assert.equal(resUnauth.statusCode, 401);

  const origFetch = globalThis.fetch;
  const tourney = makeSampleTournament();
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: '33333333-3333-3333-3333-333333333333' }), { status: 200 });
    }
    if (opts?.method === 'PATCH') {
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify([tourney]), { status: 200 });
  };
  try {
    // Duplicate UTR blocked
    const resDup = createMockRes();
    await registerSquadHandler({
      method: 'POST',
      headers: { authorization: 'Bearer user_jwt' },
      body: {
        tourneyId: '101', squadName: 'Beta', leaderName: 'Bob', leaderIGN: 'BobIGN', leaderUID: '999',
        whatsapp: '9876543210', p2IGN: 'P2', p2UID: '888', utr: '123456789012'
      }
    }, resDup);
    assert.equal(resDup.statusCode, 409);

    // Fresh registration succeeds and returns editToken
    const resReg = createMockRes();
    await registerSquadHandler({
      method: 'POST',
      headers: { authorization: 'Bearer user_jwt' },
      body: {
        tourneyId: '101', squadName: 'Beta', leaderName: 'Bob', leaderIGN: 'BobIGN', leaderUID: '999',
        whatsapp: '9876543210', p2IGN: 'P2', p2UID: '888', utr: '999999999999'
      }
    }, resReg);
    assert.equal(resReg.statusCode, 200);
    assert.equal(resReg.body.slot, 2);
    assert.ok(resReg.body.editToken);
    assert.equal(resReg.body.squad.editToken, undefined);

    // Unauthorized edit of Squad 0 fails
    const resForbidden = createMockRes();
    await registerSquadHandler({
      method: 'POST',
      headers: { authorization: 'Bearer user_jwt' },
      body: {
        tourneyId: '101', mode: 'edit', teamIdx: 0, editToken: 'wrong',
        squadName: 'Hack', leaderName: 'Bob', leaderIGN: 'BobIGN', leaderUID: '999',
        whatsapp: '9876543210', p2IGN: 'P2', p2UID: '888'
      }
    }, resForbidden);
    assert.equal(resForbidden.statusCode, 403);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('tournaments redaction hides roomPass, proofs, and editTokens from non-owners', async () => {
  const t = makeSampleTournament();
  const anonView = redactTournamentForViewer(t, null, {});
  assert.equal(anonView.matches[0].roomPass, '');
  assert.equal(anonView.matches[0].roomId, '');
  assert.equal(anonView.teams[0].paymentProof, undefined);
  assert.equal(anonView.teams[0].utr, undefined);
  assert.equal(anonView.teams[0].editToken, undefined);
  assert.equal(anonView.placement_points._meta.verifiedAlerts, undefined);

  // Approved player with editToken gets roomPass and their own UTR, while editToken stays hidden
  t.teams[0].paymentStatus = 'APPROVED';
  const playerView = redactTournamentForViewer(t, null, { '101': 'secret-edit-token-1' });
  assert.equal(playerView.matches[0].roomPass, 'PASS99');
  assert.equal(playerView.teams[0].utr, '123456789012');
  assert.equal(playerView.teams[0].editToken, undefined);

  // Owner sees everything except internal editToken
  const ownerView = redactTournamentForViewer(t, '11111111-1111-1111-1111-111111111111', {});
  assert.equal(ownerView.matches[0].roomPass, 'PASS99');
  assert.equal(ownerView.teams[0].paymentProof, 'data:image/jpeg;base64,AAAA');
  assert.ok(Array.isArray(ownerView.placement_points._meta.verifiedAlerts));

  // Handler check
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify([t]), { status: 200 });
  try {
    const resGet = createMockRes();
    await tournamentsHandler({ method: 'GET', headers: {}, query: {} }, resGet);
    assert.equal(resGet.statusCode, 200);
    assert.equal(resGet.body.tournaments[0].matches[0].roomPass, '');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('cloud-worker processPaymentText and HTTP server enforce auth & strict matching', async () => {
  const prevKey = process.env.SUPABASE_ANON_KEY;
  const prevSecret = process.env.VTX_SMS_SECRET;
  process.env.SUPABASE_ANON_KEY = 'test_anon';
  process.env.VTX_SMS_SECRET = 'worker_secret';

  const origFetch = globalThis.fetch;
  const tourney = makeSampleTournament();
  globalThis.fetch = async (url, opts) => {
    if (opts?.method === 'PATCH') return new Response(null, { status: 204 });
    return new Response(JSON.stringify([tourney]), { status: 200 });
  };
  try {
    const res = await processPaymentText('Received Rs 50.00 VTX-TR-654321 UTR 123456789012');
    assert.equal(res.success, true);
    assert.equal(res.matched, true);
    assert.equal(res.squadName, 'Alpha Squad');
  } finally {
    globalThis.fetch = origFetch;
  }

  const server = createWorkerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  try {
    const healthRes = await fetch(`http://127.0.0.1:${addr.port}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.status, 'online');

    const unauthRes = await fetch(`http://127.0.0.1:${addr.port}/webhook/payment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sms: 'Received Rs 50 UTR 123456789012' })
    });
    assert.equal(unauthRes.status, 401);
  } finally {
    await new Promise(resolve => server.close(resolve));
    if (prevKey === undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = prevKey;
    if (prevSecret === undefined) delete process.env.VTX_SMS_SECRET;
    else process.env.VTX_SMS_SECRET = prevSecret;
  }
});
