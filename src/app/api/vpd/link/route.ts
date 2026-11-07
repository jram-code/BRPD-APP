import { NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { requireUser } from '@/lib/server/require-user';
import { createAdminClient } from '@/lib/server/supabase-admin';
import { secretHint, signBody } from '@/lib/vpd/signature';
import { CONTRACT_VERSION, HEADER_EVENT_ID, HEADER_LINK_ID, HEADER_SIGNATURE } from '@/lib/vpd/contract';

export const dynamic = 'force-dynamic';

// =============================================================================
// Project settings > Virtual PD. Signed-in users only.
//   GET    ?project_id=   link status (never the secret; only its last 4)
//   PUT    { project_id, vpd_base_url, link_id, secret? }   save; a new secret
//          keeps the old one valid for 7 days (inbound webhooks during rotation)
//   DELETE ?project_id=   remove the link
//   POST   { project_id }  test: signed ping to Virtual PD
// The secret is write-only from the browser's point of view.
// =============================================================================

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GRACE_DAYS = 7;

/** Virtual PD hosts this server may call (no SSRF to anything else). */
function baseUrlProblem(url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return 'Not a valid URL.'; }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (local && process.env.NODE_ENV === 'production') return 'localhost is not allowed on the live app.';
  if (u.protocol !== 'https:' && !local) return 'The Virtual PD URL must use https.';
  const allowed = (process.env.VPD_ALLOWED_HOSTS || 'www.virtualpd.co.uk,virtualpd.co.uk').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!local && !allowed.includes(u.hostname.toLowerCase())) return `${u.hostname} is not an allowed Virtual PD host.`;
  if (u.pathname !== '/' && u.pathname !== '') return 'Use the site address only, e.g. https://www.virtualpd.co.uk';
  return null;
}

function view(link: Record<string, unknown> | null) {
  if (!link) return { linked: false };
  return {
    linked: true,
    link_id: link.link_id,
    vpd_base_url: link.vpd_base_url,
    secret_hint: secretHint(link.secret as string),
    previous_valid_until: link.previous_secret_expires_at,
    updated_at: link.updated_at,
    updated_by: link.updated_by,
  };
}

export async function GET(request: Request) {
  const caller = await requireUser(request);
  if (!caller.ok) return caller.response;
  const projectId = new URL(request.url).searchParams.get('project_id') || '';
  if (!UUID_RE.test(projectId)) return NextResponse.json({ error: 'project_id required' }, { status: 400 });
  const { data } = await createAdminClient().from('vpd_links').select('*').eq('brpd_project_id', projectId).maybeSingle();
  return NextResponse.json(view(data));
}

export async function PUT(request: Request) {
  const caller = await requireUser(request);
  if (!caller.ok) return caller.response;
  const body = (await request.json().catch(() => ({}))) as { project_id?: string; vpd_base_url?: string; link_id?: string; secret?: string };
  const projectId = body.project_id || '';
  const linkId = (body.link_id || '').trim();
  const baseUrl = (body.vpd_base_url || '').trim().replace(/\/+$/, '');
  const secret = (body.secret || '').trim();
  if (!UUID_RE.test(projectId)) return NextResponse.json({ error: 'project_id required' }, { status: 400 });
  if (!UUID_RE.test(linkId)) return NextResponse.json({ error: 'Link ID must be the UUID shown in Virtual PD.' }, { status: 400 });
  const problem = baseUrlProblem(baseUrl);
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });
  if (secret && !/^brpdsec_[A-Za-z0-9_-]{40,}$/.test(secret)) return NextResponse.json({ error: 'That does not look like a Virtual PD bridge secret (it starts brpdsec_).' }, { status: 400 });

  const admin = createAdminClient();
  const { data: existing } = await admin.from('vpd_links').select('*').eq('brpd_project_id', projectId).maybeSingle();
  if (!existing && !secret) return NextResponse.json({ error: 'Paste the secret from Virtual PD.' }, { status: 400 });

  const row: Record<string, unknown> = {
    brpd_project_id: projectId,
    vpd_base_url: baseUrl,
    link_id: linkId,
    updated_by: caller.email,
    updated_at: new Date().toISOString(),
  };
  if (secret && secret !== existing?.secret) {
    row.secret = secret;
    if (existing?.secret) {
      row.previous_secret = existing.secret;
      row.previous_secret_expires_at = new Date(Date.now() + GRACE_DAYS * 86400_000).toISOString();
    }
  }
  const { data, error } = await admin.from('vpd_links').upsert(row, { onConflict: 'brpd_project_id' }).select('*').single();
  if (error) {
    const msg = /foreign key/i.test(error.message) ? 'This project has not synced to the server yet. Sync, then save again.' : error.message;
    return NextResponse.json({ error: msg }, { status: 400 });
  }
  await admin.from('audit_log').insert({
    project_id: projectId, event: secret ? 'vpd_link_saved_with_secret' : 'vpd_link_saved', source: 'brpd', actor: caller.email,
    detail: { link_id: linkId, vpd_base_url: baseUrl },
  }).then(() => undefined, () => undefined);
  return NextResponse.json(view(data));
}

export async function DELETE(request: Request) {
  const caller = await requireUser(request);
  if (!caller.ok) return caller.response;
  const projectId = new URL(request.url).searchParams.get('project_id') || '';
  if (!UUID_RE.test(projectId)) return NextResponse.json({ error: 'project_id required' }, { status: 400 });
  const admin = createAdminClient();
  await admin.from('vpd_links').delete().eq('brpd_project_id', projectId);
  await admin.from('audit_log').insert({ project_id: projectId, event: 'vpd_link_removed', source: 'brpd', actor: caller.email }).then(() => undefined, () => undefined);
  return NextResponse.json({ linked: false });
}

export async function POST(request: Request) {
  const caller = await requireUser(request);
  if (!caller.ok) return caller.response;
  const body = (await request.json().catch(() => ({}))) as { project_id?: string };
  const { data: link } = await createAdminClient().from('vpd_links').select('*').eq('brpd_project_id', body.project_id || '').maybeSingle();
  if (!link) return NextResponse.json({ ok: false, error: 'Not linked yet.' }, { status: 400 });
  const ping = { contract: CONTRACT_VERSION, event_id: randomUUID(), sent_at: new Date().toISOString(), link_id: link.link_id };
  const raw = JSON.stringify(ping);
  try {
    const res = await fetch(`${link.vpd_base_url}/api/integrations/brpd/ping`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: {
        'content-type': 'application/json',
        [HEADER_LINK_ID]: link.link_id,
        [HEADER_EVENT_ID]: ping.event_id,
        [HEADER_SIGNATURE]: signBody(raw, [link.secret]),
      },
      body: raw,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) return NextResponse.json({ ok: false, error: json.error || `Virtual PD said HTTP ${res.status}` }, { status: 502 });
    return NextResponse.json({ ok: true, vpd_project_name: json.project_name, brpd_project_id: json.brpd_project_id });
  } catch (e) {
    return NextResponse.json({ ok: false, error: 'Could not reach Virtual PD: ' + String(e) }, { status: 502 });
  }
}
