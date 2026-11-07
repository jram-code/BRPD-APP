import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/server/require-user';
import { createAdminClient } from '@/lib/server/supabase-admin';
import { signBody } from '@/lib/vpd/signature';
import {
  HEADER_EVENT_ID, HEADER_LINK_ID, HEADER_SIGNATURE, validateQueryPush, validateStatusPatch,
  type QueryPush, type QueryPushResponse, type StatusPatch, type StatusPatchResponse,
} from '@/lib/vpd/contract';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// =============================================================================
// Device -> this server -> Virtual PD. The device's outbox posts the unsigned
// contract message here; this route (signed-in users only) looks up the
// project's link and secret, signs, forwards, and writes Virtual PD's answer
// onto the check_items rows (server-owned columns) and the audit log.
//
// Response: { ok: true, vpd } or { ok: false, error, retryable }.
// =============================================================================

type Body = {
  kind?: 'push' | 'patch';
  project_id?: string;
  item_ids?: Record<string, string[]>;
  message?: Record<string, unknown>;
};

const out = (status: number, error: string, retryable: boolean) => NextResponse.json({ ok: false, error, retryable }, { status });

export async function POST(request: Request) {
  const caller = await requireUser(request);
  if (!caller.ok) return caller.response;
  try {
    const body = (await request.json().catch(() => ({}))) as Body;
    if (body.kind !== 'push' && body.kind !== 'patch') return out(400, 'kind must be push or patch', false);
    if (!body.project_id || !body.message) return out(400, 'project_id and message required', false);

    const admin = createAdminClient();
    const { data: link } = await admin.from('vpd_links').select('*').eq('brpd_project_id', body.project_id).maybeSingle();
    if (!link) return out(400, 'This project is not linked to Virtual PD. Add the link in Project settings.', false);

    // The link id comes from the server record, never from the device.
    const message: Record<string, unknown> = { ...body.message, link_id: link.link_id };
    const problem = body.kind === 'push' ? validateQueryPush(message) : validateStatusPatch(message);
    if (problem) return out(422, problem, false);
    if (body.kind === 'push' && (message as unknown as QueryPush).inspection.project_id !== body.project_id) {
      return out(422, 'inspection.project_id does not match project_id', false);
    }

    const raw = JSON.stringify(message);
    let res: Response;
    try {
      res = await fetch(`${String(link.vpd_base_url).replace(/\/+$/, '')}/api/integrations/brpd/queries`, {
        method: body.kind === 'push' ? 'POST' : 'PATCH',
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
        headers: {
          'content-type': 'application/json',
          'user-agent': 'BRPD-Inspector-Bridge/1',
          [HEADER_LINK_ID]: link.link_id,
          [HEADER_EVENT_ID]: String(message.event_id),
          [HEADER_SIGNATURE]: signBody(raw, [link.secret]),
        },
        body: raw,
      });
    } catch (e) {
      return out(502, 'Could not reach Virtual PD: ' + String(e), true);
    }
    const vpd = await res.json().catch(() => ({}));
    if (!res.ok || !vpd.ok) {
      const retryable = typeof vpd.retryable === 'boolean' ? vpd.retryable : res.status >= 500 || res.status === 429;
      return out(retryable ? 502 : 422, `Virtual PD said ${res.status}: ${vpd.error || 'error'}`, retryable);
    }

    const itemIds = body.item_ids || {};
    if (body.kind === 'push') {
      const push = message as unknown as QueryPush;
      for (const r of (vpd as QueryPushResponse).results) {
        const ids = itemIds[r.external_id]?.length ? itemIds[r.external_id] : [r.external_id];
        await admin.from('check_items').update({ action_id: r.external_id, external_query_id: r.query_id, vpd_permalink: r.permalink }).in('id', ids);
        await admin.from('check_items').update({ vpd_revision: r.vpd_revision, vpd_status: r.status }).in('id', ids).lt('vpd_revision', r.vpd_revision);
      }
      await admin.from('audit_log').insert({
        project_id: body.project_id,
        inspection_id: push.inspection.id,
        event: 'signed_off_pushed',
        source: 'brpd',
        actor: push.inspection.signed_off_by,
        detail: { event_id: push.event_id, actions: (vpd as QueryPushResponse).results.map((r) => ({ external_id: r.external_id, state: r.state })) },
      }).then(() => undefined, () => undefined);
    } else {
      const patch = message as unknown as StatusPatch;
      const r = vpd as StatusPatchResponse;
      const closure = patch.action === 'inspector_closed'
        ? { closed_at: patch.changed_at, closed_by: patch.changed_by, closure_source: 'inspector', decision_note: patch.note }
        : patch.action === 'reopened'
          ? { closed_at: null, closed_by: null, closure_source: null, decision_note: null }
          : {};
      await admin.from('check_items')
        .update({ vpd_revision: r.vpd_revision, vpd_status: r.status, external_query_id: r.query_id, ...(r.state === 'updated' ? closure : {}) })
        .eq('action_id', patch.external_id)
        .lt('vpd_revision', r.vpd_revision);
      const { data: origin } = await admin.from('check_items').select('inspection_id').eq('id', patch.external_id).maybeSingle();
      await admin.from('audit_log').insert({
        project_id: body.project_id,
        inspection_id: origin?.inspection_id ?? null,
        action_id: patch.external_id,
        event: patch.action,
        source: 'brpd',
        actor: patch.changed_by,
        detail: { event_id: patch.event_id, note: patch.note, state: r.state, status: r.status, revision: patch.revision },
      }).then(() => undefined, () => undefined);
    }

    return NextResponse.json({ ok: true, vpd });
  } catch (e) {
    return out(500, 'Internal error: ' + String(e), true);
  }
}
