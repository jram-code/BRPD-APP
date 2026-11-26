import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';

// Use a placeholder during build/SSG when env vars aren't available
export const supabase: SupabaseClient = createClient(
  supabaseUrl || 'https://placeholder.supabase.co',
  supabaseAnonKey || 'placeholder-key'
);

export function isSupabaseConfigured(): boolean {
  return Boolean(supabaseUrl && supabaseAnonKey && supabaseUrl !== 'https://placeholder.supabase.co');
}

// Keep a single in-flight promise so concurrent callers share one sign-in.
let authPromise: Promise<boolean> | null = null;

/**
 * Ensures the Supabase client has an authenticated session.
 * RLS policies on this project allow all operations to the `authenticated`
 * role but not to `anon`, so the PWA signs in anonymously once and upgrades
 * every subsequent request. Safe to call on every sync; it's idempotent.
 */
export async function ensureAuth(): Promise<boolean> {
  if (!isSupabaseConfigured()) return false;
  if (authPromise) return authPromise;
  authPromise = (async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (session) return true;
      const { error } = await supabase.auth.signInAnonymously();
      if (error) {
        console.warn('Supabase anonymous sign-in failed:', error.message);
        authPromise = null;
        return false;
      }
      return true;
    } catch (err) {
      console.warn('Supabase auth init error:', err);
      authPromise = null;
      return false;
    }
  })();
  return authPromise;
}
