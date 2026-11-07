import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/server/supabase-admin';
import { verifySignature } from '@/lib/vpd/signature';
import {
  HEADER_EVENT_ID, HEADER_LINK_ID, HEADER_SIGNATURE, validateQueryWebhook,
  type ErrorResponse, type QueryWebhook, type WebhookResponse,
} from '@/lib/vpd/contract';
import { rowPatchFromWebhook } from '@/lib/vpd/bridge';

export const dynamic = 'force-dynamic';

// =============================================================================
// Virtual PD -> BRPD. Called by Virtual PD's servers when evidence is submitted
// against an action, when the Principal Designer decides, or when a decision
// is re-opened. No user session: the HMAC signature (per-link secret held in
// vpd_links, server-side only) is the authentication.
//
// Applies the close-out to every visit's copy of the action (same action_id),
// never touching the observed status, and stamps the audit log. Idempotent on
// event_id; ignores anything not newer than the vpd_revision already held.
// =============================================================================

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(status: number, error: string, retryable: boolean) {
  const body: ErrorResponse = { ok: false, error, retryable };
  return NextResponse.json(body, { status });
}

export async function POST(request: Request) {
  try {
    const raw = await request.text();
    if (raw.length > 1_000_000) return fail(413, 'Body too large', false);

    const linkId = request.headers.get(HEADER_LINK_ID) || '';
    if (!UUID_RE.test(linkId)) return fail(401, `Missing ${HEADER_LINK_ID}`, false);

    const admin = createAdminClient();
    const { data: link } = await admin.from('vpd_links').select('*').eq('link_id', linkId).maybeSingle();
    if (!link) return fail(401, 'Unknown link', false);

    const secrets = [link.secret];
    if (link.previous_secret && link.previous_secret_expires_at && Date.parse(link.previous_secret_expires_at) > Date.now()) {
      secrets.push(link.previous_secret);
    }
    const v = verifySignature(raw, request.headers.get(HEADER_SIGNATURE), secrets);
    if (!v.ok) return fail(401, `Signature rejected: ${v.reason}`, v.reason === 'timestamp outside tolerance');

    let body: unknown;
    try { body = JSON.parse(raw); } catch { return fail(400, 'Body is not valid JSON', false); }
    const problem = validateQueryWebhook(body);
    if (problem) return fail(422, problem, false);
    const w = body as QueryWebhook;
    if (w.link_id !== linkId) return fail(400, 'link_id does not match the header', false);
    const headerEvent = request.headers.get(HEADER_EVENT_ID);
    if (headerEvent && headerEvent !== w.event_id) return fail(400, 'event_id does not match the header', false);

    // Replay: answer exactly as the first time.
    const { data: seen } = await admin.from('vpd_inbound_events').select('status_code, response').eq('event_id', w.event_id).maybeSingle();
    if (seen) return NextResponse.json(seen.response, { status: seen.status_code, headers: { 'x-bridge-replay': '1' } });

    // Every row for this action in THIS linked project (all visits it was carried into).
    const { data: inspections } = await admin.from('inspections').select('id').eq('project_id', link.brpd_project_id);
    const inspectionIds = (inspections || []).map((i) => i.id as string);
    if (!inspectionIds.length) return fail(404, 'The linked BRPD project has no inspections yet', true);

    const { data: byAction } = await admin
      .from('check_items')
      .select('id, inspection_id, vpd_revision')
      .eq('action_id', w.external_id)
      .in('inspection_id', inspectionIds);
    let rows = byAction || [];
    if (!rows.length) {
      // The device may not have synced action_id yet; the origin row's id IS the action id.
      const { data: byId } = await admin.from('check_items').select('id, inspection_id, vpd_revision').eq('id', w.external_id).in('inspection_id', inspectionIds);
      rows = byId || [];
    }
    // Not there yet (device still offline with the rows): ask Virtual PD to retry later.
    if (!rows.length) return fail(404, 'No check item for this action yet', true);

    const held = Math.max(...rows.map((r) => r.vpd_revision || 0));
    let result: WebhookResponse;
    if (w.revision <= held) {
      result = { ok: true, state: w.revision === held ? 'unchanged' : 'stale' };
    } else {
      const { error } = await admin
        .from('check_items')
        .update(rowPatchFromWebhook(w))
        .in('id', rows.map((r) => r.id))
        .lt('vpd_revision', w.revision);
      if (error) return fail(500, 'Could not update the check item: ' + error.message, true);

      // Stamp the audit log against the visit the action was raised on.
      const origin = rows.find((r) => r.id === w.external_id) || rows[0];
      await admin.from('audit_log').insert({
        project_id: link.brpd_project_id,
        inspection_id: origin.inspection_id,
        action_id: w.external_id,
        event: w.event,
        source: 'vpd',
        actor: w.decided_by?.name || w.uploader?.name || null,
        detail: {
          status: w.status, outcome: w.outcome, revision: w.revision, query_id: w.query_id, event_id: w.event_id,
          evidence: w.evidence.map((e) => e.filename), close_out_note: w.close_out_note, decision_note: w.decision_note,
        },
      }).then(() => undefined, () => undefined);
      result = { ok: true, state: 'applied' };
    }

    await admin.from('vpd_inbound_events')
      .insert({ event_id: w.event_id, link_id: linkId, status_code: 200, response: result })
      .then(() => undefined, () => undefined);
    return NextResponse.json(result);
  } catch (e) {
    return fail(500, 'Internal error: ' + String(e), true);
  }
}
