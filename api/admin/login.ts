import { createSessionCookie, hasAdminPassword, verifyPassword } from './_auth.js';
import { getClientIp, isRateLimited } from '../_ratelimit.js';

const LOGIN_ATTEMPT_LIMIT = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

export default async function handler(request: any, response: any) {
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    return response.status(405).json({ error: 'Method not allowed' });
  }

  if (!hasAdminPassword()) {
    return response.status(500).json({ error: 'ADMIN_PASSWORD is not configured.' });
  }

  const clientIp = getClientIp(request);
  if (isRateLimited(`admin-login:${clientIp}`, LOGIN_ATTEMPT_LIMIT, LOGIN_WINDOW_MS)) {
    return response.status(429).json({ error: 'Too many login attempts. Please wait 15 minutes and try again.' });
  }

  const password = String(request.body?.password || '');

  if (!verifyPassword(password)) {
    return response.status(401).json({ error: 'Incorrect admin password.' });
  }

  response.setHeader('Set-Cookie', createSessionCookie());
  return response.status(200).json({ ok: true });
}
