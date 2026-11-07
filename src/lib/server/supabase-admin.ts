import { createClient, type SupabaseClient } from '@supabase/supabase-js';

// Service-role client: bypasses RLS. Server routes only (the webhook, the
// Virtual PD relay and the link settings). Never import from a client file.
export function createAdminClient(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Server is missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
  return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
}
