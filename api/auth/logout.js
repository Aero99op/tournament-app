// Session Logout Endpoint — Clears signed HttpOnly session and onboarding cookies

import {
  applySecurityHeaders,
  applyCors,
  isHttpsRequest,
  buildCookie,
  appendCookie,
  verifyCsrfOrigin
} from '../_lib/security.js';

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

  const isSecure = isHttpsRequest(req);
  appendCookie(res, buildCookie('vtx_session', '', 0, isSecure, '/'));
  appendCookie(res, buildCookie('vtx_onboarding', '', 0, isSecure, '/'));

  return res.status(200).json({ success: true, authenticated: false });
}
