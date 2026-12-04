// Serverless Endpoint to Initiate 1-Click Google OAuth for Multi-Organizer Gmail Auto-Verification
// Restricted to authenticated Organizer accounts

import {
  applySecurityHeaders,
  applyCors,
  getSessionUser
} from '../_lib/security.js';

const DEFAULT_GOOGLE_CLIENT_ID = "1030679144152-9o499o7dpfoo5u7o9eir9hn4hplq6k61.apps.googleusercontent.com";

export default async function handler(req, res) {
  applySecurityHeaders(res);
  applyCors(req, res, 'GET,OPTIONS', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed. Use GET.' });
  }

  const sessionUser = getSessionUser(req);
  if (!sessionUser) {
    return res.status(401).json({ error: 'Organizer sign-in required.' });
  }
  if (sessionUser.role !== 'organizer') {
    return res.status(403).json({ error: 'Access denied: only Organizer accounts can connect payment Gmail.' });
  }

  const CLIENT_ID = process.env.GOOGLE_CLIENT_ID || DEFAULT_GOOGLE_CLIENT_ID;

  // Intelligent Redirect URI resolver
  let REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI;
  if (!REDIRECT_URI) {
    let origin = req.headers?.origin || null;
    if (!origin && req.headers?.referer) {
      try {
        origin = new URL(req.headers.referer).origin;
      } catch (e) {
        origin = null;
      }
    }
    if (origin && /^https?:\/\//i.test(origin)) {
      REDIRECT_URI = `${origin}/api/auth/callback`;
    } else {
      const host = req.headers?.['x-forwarded-host'] || req.headers?.host || "tournament-app-bay-seven.vercel.app";
      const proto = req.headers?.['x-forwarded-proto'] || (host.includes('localhost') || host.includes('127.0.0.1') ? 'http' : 'https');
      REDIRECT_URI = `${proto}://${host}/api/auth/callback`;
    }
  }

  const SCOPES = encodeURIComponent(
    "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile"
  );
  const organizerId = String(sessionUser.id).slice(0, 128);

  const googleAuthUrl =
    `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(CLIENT_ID)}` +
    `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
    `&response_type=code&scope=${SCOPES}&access_type=offline&prompt=consent` +
    `&state=${encodeURIComponent(organizerId)}`;

  if (req.query?.format === 'json') {
    return res.status(200).json({
      success: true,
      authUrl: googleAuthUrl,
      clientIdConfigured: Boolean(CLIENT_ID),
      redirectUri: REDIRECT_URI
    });
  }

  return res.redirect(302, googleAuthUrl);
}
