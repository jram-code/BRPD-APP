import { createClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';

// API routes are called from the browser with `Authorization: Bearer <access
// token>` (see src/lib/auth-client.ts authFetch). The token is verified with
// Supabase Auth on every call; nothing on the request is trusted otherwise.
//
// Optional BRPD_ALLOWED_EMAIL_DOMAINS (comma-separated, e.g. "islessafety.com")
// narrows it further, in case an account is ever created outside the team.

export type CallerResult =
  | { ok: true; userId: string; email: string; name: string }
  | { ok: false; response: NextResponse };

export async function requireUser(request: Request): Promise<CallerResult> {
  const header = request.headers.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return { ok: false, response: NextResponse.json({ error: 'Sign in required' }, { status: 401 }) };

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anon) return { ok: false, response: NextResponse.json({ error: 'Server auth is not configured' }, { status: 500 }) };

  const client = createClient(url, anon, { auth: { autoRefreshToken: false, persistSession: false } });
  const { data, error } = await client.auth.getUser(token);
  if (error || !data.user) return { ok: false, response: NextResponse.json({ error: 'Sign in required' }, { status: 401 }) };

  const email = (data.user.email || '').toLowerCase();
  const domains = (process.env.BRPD_ALLOWED_EMAIL_DOMAINS || '').split(',').map((d) => d.trim().toLowerCase()).filter(Boolean);
  if (domains.length && !domains.some((d) => email.endsWith(`@${d}`))) {
    return { ok: false, response: NextResponse.json({ error: 'This account is not allowed to use BRPD Inspector' }, { status: 403 }) };
  }

  const meta = (data.user.user_metadata || {}) as { full_name?: string; name?: string };
  return { ok: true, userId: data.user.id, email, name: meta.full_name || meta.name || email };
}
