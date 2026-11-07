'use client';

// Sign-in gate for the whole app. Accounts are created by an admin in the
// Supabase dashboard (sign-ups are switched off); there is no register form.
//
// Offline-first: a device that has signed in before keeps working with no
// signal (the session is stored on the device and the data is in IndexedDB).
// A device that has never signed in sees the sign-in form when online, and an
// "offline" note when not.

import { useEffect, useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import { supabase, isSupabaseConfigured } from '@/lib/supabase';

export function AuthGate({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [online, setOnline] = useState(true);

  useEffect(() => {
    setOnline(navigator.onLine);
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data: sub } = supabase.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
      sub.subscription.unsubscribe();
    };
  }, []);

  if (!isSupabaseConfigured()) return <>{children}</>; // local build with no backend
  if (session === undefined) return null;
  if (session) return <>{children}</>;
  if (!online) {
    return (
      <Centered>
        <p className="text-sm text-gray-600">You are offline. Sign in once with signal; after that the app works on site without it.</p>
      </Centered>
    );
  }
  return <SignInForm />;
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen flex items-center justify-center p-6">
      <div className="w-full max-w-sm bg-white rounded-lg shadow-sm border border-gray-200 p-6 space-y-4">
        <div>
          <h1 className="text-lg font-semibold text-navy">BRPD Inspector</h1>
          <p className="text-xs text-gray-500">Isles Safety Ltd</p>
        </div>
        {children}
      </div>
    </div>
  );
}

function SignInForm() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function signIn(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setMsg(null);
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    setBusy(false);
    if (error) setMsg('Email or password not recognised.');
  }

  async function emailLink() {
    if (!email.trim()) { setMsg('Enter your email first.'); return; }
    setBusy(true); setMsg(null);
    const { error } = await supabase.auth.signInWithOtp({
      email: email.trim(),
      options: { shouldCreateUser: false, emailRedirectTo: window.location.origin },
    });
    setBusy(false);
    setMsg(error ? 'Could not send a link to that address.' : 'Check your email for a sign-in link.');
  }

  return (
    <Centered>
      <form onSubmit={signIn} className="space-y-3">
        <input
          type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)}
          placeholder="Email" className="w-full px-3 py-2 border rounded text-sm"
        />
        <input
          type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)}
          placeholder="Password" className="w-full px-3 py-2 border rounded text-sm"
        />
        <button type="submit" disabled={busy || !password} className="w-full tap-target bg-orange text-white py-2 rounded font-medium disabled:opacity-50">
          Sign in
        </button>
        <button type="button" disabled={busy} onClick={emailLink} className="w-full text-sm text-navy underline">
          Email me a sign-in link instead
        </button>
        {msg && <p className="text-xs text-gray-600">{msg}</p>}
      </form>
    </Centered>
  );
}

export async function signOut(): Promise<void> {
  await supabase.auth.signOut();
}
