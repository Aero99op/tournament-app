// Consolidated Auth Serverless Router (keeps total Vercel Hobby functions within <= 12 limit)
// Routes: /api/auth/otp-send, /api/auth/otp-verify, /api/auth/complete-profile, /api/auth/me, /api/auth/logout

import { applySecurityHeaders } from '../_lib/security.js';
import otpSendHandler from '../_lib/auth/otp-send.js';
import otpVerifyHandler from '../_lib/auth/otp-verify.js';
import completeProfileHandler from '../_lib/auth/complete-profile.js';
import meHandler from '../_lib/auth/me.js';
import logoutHandler from '../_lib/auth/logout.js';

const ACTION_MAP = {
  'otp-send': otpSendHandler,
  'otp-verify': otpVerifyHandler,
  'complete-profile': completeProfileHandler,
  me: meHandler,
  logout: logoutHandler
};

export default async function handler(req, res) {
  const queryAction = String(
    Array.isArray(req.query?.action) ? req.query.action[0] : req.query?.action || ''
  )
    .trim()
    .toLowerCase();

  const urlPath = String(req.url || '')
    .split('?')[0]
    .replace(/\/+$/, '');
  const pathAction = (urlPath.split('/').pop() || '').trim().toLowerCase();
  const action = queryAction || pathAction;

  const targetHandler = ACTION_MAP[action];
  if (!targetHandler) {
    applySecurityHeaders(res);
    return res.status(404).json({ error: 'Unknown authentication route.' });
  }

  return targetHandler(req, res);
}
