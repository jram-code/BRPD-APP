'use client';

import { supabase } from './supabase';

export async function getAccessToken(): Promise<string | null> {
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
}

/** fetch() to this app's own API routes, carrying the signed-in user's token. */
export async function authFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const token = await getAccessToken();
  const headers = new Headers(init.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  return fetch(input, { ...init, headers });
}

export async function currentUserName(): Promise<string> {
  const { data } = await supabase.auth.getSession();
  const u = data.session?.user;
  const meta = (u?.user_metadata || {}) as { full_name?: string; name?: string };
  return meta.full_name || meta.name || u?.email || '';
}
