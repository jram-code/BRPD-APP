// =============================================================================
// BRPD Inspector <-> Virtual PD bridge — data contract, version 1.
//
// THIS FILE IS SHARED. A copy (same code; only these two lines differ) lives in Virtual PD at
// lib/integrations/brpd/contract.ts. Change both together and bump CONTRACT_VERSION on
// any breaking change. No imports, so it compiles in both repos as-is.
//
// Record of truth:
//   * Virtual PD owns the close-out: the query, its evidence files, and the
//     Principal Designer's decision. Files never leave Virtual PD storage.
//   * BRPD owns the inspection snapshot: what the inspector saw on the visit.
//     Closing an action never rewrites the visit's observed status; it adds
//     closure fields alongside it.
//
// Three messages:
//   1. QueryPush      BRPD -> VPD  POST  /api/integrations/brpd/queries
//   2. StatusPatch    BRPD -> VPD  PATCH /api/integrations/brpd/queries
//   3. QueryWebhook   VPD -> BRPD  POST  /api/webhooks/virtual-pd
//
// Every message is signed (see signature.ts) and carries:
//   event_id  unique per message; the receiver stores it and treats a repeat
//             as a replay of the first result (idempotent retries)
//   revision  per-record counter owned by the SENDER; the receiver applies a
//             message only if its revision is higher than the one it holds
// =============================================================================

export const CONTRACT_VERSION = 'brpd-vpd/1' as const;

export const HEADER_SIGNATURE = 'x-bridge-signature';
export const HEADER_LINK_ID = 'x-bridge-link-id';
export const HEADER_EVENT_ID = 'x-bridge-event-id';

// ---------------------------------------------------------------------------
// Shared enums
// ---------------------------------------------------------------------------

/** What the inspector recorded on the visit. Only these two become queries. */
export type ObservedStatus = 'fail' | 'outstanding';

/** BRPD checklist regime. */
export type Regime = 'cdm' | 'building-regs';

/**
 * Lifecycle of a query in Virtual PD.
 *   open                pushed, waiting for contractor evidence
 *   evidence_submitted  contractor uploaded evidence + note; PD to review
 *   needs_rework        PD sent it back; contractor to upload again
 *   closed              PD accepted the evidence, or inspector verified on site
 *   wont_close          PD decided it will not be closed (with a reason)
 *   withdrawn           BRPD withdrew it (raised in error)
 */
export type QueryStatus =
  | 'open'
  | 'evidence_submitted'
  | 'needs_rework'
  | 'closed'
  | 'wont_close'
  | 'withdrawn';

/** The PD's decision on submitted evidence. */
export type Outcome = 'closed' | 'needs_rework' | 'wont_close';

export const TERMINAL_STATUSES: ReadonlySet<QueryStatus> = new Set<QueryStatus>(['closed', 'wont_close', 'withdrawn']);

// ---------------------------------------------------------------------------
// 1. QueryPush — BRPD -> VPD, sent when an inspection is signed off.
//    One message per sign-off, carrying every action-required row
//    (status 'fail' or 'outstanding'). Re-sending after an edit is safe: each
//    action carries a higher revision and VPD updates the query in place.
// ---------------------------------------------------------------------------

export interface QueryPushAction {
  /** BRPD check item id. The join key between the systems. */
  external_id: string;
  /** BRPD revision of this item; starts at 1. */
  revision: number;
  /** Checklist ref, e.g. "REG12.1", "WAHR.1", "TW.1". */
  ref: string;
  /** BRPD section key, e.g. "reg12", "wahr". */
  section_key: string;
  /** Statute attribution as shown on the checklist, e.g. "Regulation 12 — Construction Phase Plan". */
  section_title: string;
  observed_status: ObservedStatus;
  /** Inspector flagged it as a priority. */
  priority: boolean;
  /** The check item text. */
  text: string;
  /** Inspector's notes from the visit. */
  inspector_notes: string;
  /** What evidence closes it, e.g. "Photo of double guard-rail and toe board at roof edge". */
  required_verification: string;
  /** Due date from the action schedule, YYYY-MM-DD, or null. */
  due_date: string | null;
  /** Number of photos the inspector took against this item (photos stay in BRPD). */
  photo_count: number;
}

export interface QueryPushInspection {
  id: string;
  /** BRPD project id. The first push pins the link to it; pushes from another BRPD project are refused. */
  project_id: string;
  project_name: string;
  visit_number: number;
  title: string;
  /** Visit date, YYYY-MM-DD. */
  date: string;
  inspector_name: string;
  signed_off_at: string;
  signed_off_by: string;
  regime: Regime;
}

export interface QueryPush {
  contract: typeof CONTRACT_VERSION;
  event_id: string;
  sent_at: string;
  link_id: string;
  inspection: QueryPushInspection;
  actions: QueryPushAction[];
}

export type PushResultState = 'created' | 'updated' | 'unchanged' | 'stale';

export interface QueryPushResult {
  external_id: string;
  query_id: string;
  state: PushResultState;
  status: QueryStatus;
  vpd_revision: number;
  /** Virtual PD page for this query (sign-in required). */
  permalink: string;
}

export interface QueryPushResponse {
  ok: true;
  results: QueryPushResult[];
}

// ---------------------------------------------------------------------------
// 2. StatusPatch — BRPD -> VPD, when the inspector changes an action in the
//    app (verified closed on a later visit, re-opened, or withdrawn).
// ---------------------------------------------------------------------------

export type PatchAction = 'inspector_closed' | 'reopened' | 'withdrawn';

export interface StatusPatch {
  contract: typeof CONTRACT_VERSION;
  event_id: string;
  sent_at: string;
  link_id: string;
  external_id: string;
  /** BRPD revision of this item after the change. */
  revision: number;
  action: PatchAction;
  /** When the inspector made the change. */
  changed_at: string;
  changed_by: string;
  /** Why, e.g. "Verified on site, visit 4 — guard-rail installed." */
  note: string;
  /** The visit on which the inspector verified it, if any. */
  verified_on_inspection_id: string | null;
}

export interface StatusPatchResponse {
  ok: true;
  query_id: string;
  state: 'updated' | 'unchanged' | 'stale';
  status: QueryStatus;
  vpd_revision: number;
}

// ---------------------------------------------------------------------------
// 3. QueryWebhook — VPD -> BRPD, when a query changes in Virtual PD.
//    Fired on: evidence submitted, PD decision, PD re-opening a decision.
//    NOT fired for changes that BRPD itself caused (no echo).
// ---------------------------------------------------------------------------

export type WebhookEvent = 'query.evidence_submitted' | 'query.decided' | 'query.reopened';

export interface WebhookEvidence {
  evidence_id: string;
  filename: string;
  uploaded_at: string;
  /** Virtual PD permalink. Needs sign-in; mints a short-lived signed URL per click. */
  url: string;
}

export interface WebhookPerson {
  name: string;
  /** Project role in Virtual PD, e.g. "principal_contractor". */
  role: string | null;
  company: string | null;
}

export interface QueryWebhook {
  contract: typeof CONTRACT_VERSION;
  event_id: string;
  event: WebhookEvent;
  sent_at: string;
  link_id: string;
  external_id: string;
  query_id: string;
  /** VPD revision of the query; BRPD ignores anything not higher than it holds. */
  revision: number;
  status: QueryStatus;
  /** Set once the PD has decided; null while evidence awaits review. */
  outcome: Outcome | null;
  /** Who uploaded the evidence (name and company only — no email). */
  uploader: WebhookPerson | null;
  submitted_at: string | null;
  /** The uploader's close-out note. */
  close_out_note: string;
  decided_by: WebhookPerson | null;
  decided_at: string | null;
  /** The PD's reason, required for needs_rework and wont_close. */
  decision_note: string;
  evidence: WebhookEvidence[];
  permalink: string;
}

export interface WebhookResponse {
  ok: true;
  state: 'applied' | 'unchanged' | 'stale';
}

export interface ErrorResponse {
  ok: false;
  error: string;
  /** retryable=false tells the sender to stop retrying (bad payload, unknown link). */
  retryable: boolean;
}

// ---------------------------------------------------------------------------
// Validation. Hand-written so the file has no dependencies. Each returns the
// first problem found, or null when the message is valid.
// ---------------------------------------------------------------------------

const LIMITS = { text: 4000, note: 4000, short: 300, actions: 500, evidence: 50 } as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);
const isIso = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v));
const isDate = (v: unknown): v is string => typeof v === 'string' && DATE_RE.test(v) && !Number.isNaN(Date.parse(v));
const isRev = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v < 2 ** 31;

function checkEnvelope(m: Obj): string | null {
  if (m.contract !== CONTRACT_VERSION) return `contract must be "${CONTRACT_VERSION}"`;
  if (!isUuid(m.event_id)) return 'event_id must be a UUID';
  if (!isIso(m.sent_at)) return 'sent_at must be an ISO timestamp';
  if (!isUuid(m.link_id)) return 'link_id must be a UUID';
  return null;
}

export function validateQueryPush(m: unknown): string | null {
  if (!isObj(m)) return 'body must be a JSON object';
  const env = checkEnvelope(m);
  if (env) return env;
  const i = m.inspection;
  if (!isObj(i)) return 'inspection required';
  if (!isUuid(i.id)) return 'inspection.id must be a UUID';
  if (!isUuid(i.project_id)) return 'inspection.project_id must be a UUID';
  if (!isStr(i.project_name, LIMITS.short)) return 'inspection.project_name must be a string';
  if (!isRev(i.visit_number)) return 'inspection.visit_number must be a positive integer';
  if (!isStr(i.title, LIMITS.short)) return 'inspection.title must be a string';
  if (!isDate(i.date)) return 'inspection.date must be YYYY-MM-DD';
  if (!isStr(i.inspector_name, LIMITS.short)) return 'inspection.inspector_name must be a string';
  if (!isIso(i.signed_off_at)) return 'inspection.signed_off_at must be an ISO timestamp';
  if (!isStr(i.signed_off_by, LIMITS.short) || !i.signed_off_by) return 'inspection.signed_off_by required';
  if (i.regime !== 'cdm' && i.regime !== 'building-regs') return 'inspection.regime must be cdm or building-regs';
  if (!Array.isArray(m.actions)) return 'actions must be an array';
  if (m.actions.length > LIMITS.actions) return `at most ${LIMITS.actions} actions per push`;
  const seen = new Set<string>();
  for (let n = 0; n < m.actions.length; n++) {
    const a = m.actions[n];
    const at = `actions[${n}]`;
    if (!isObj(a)) return `${at} must be an object`;
    if (!isUuid(a.external_id)) return `${at}.external_id must be a UUID`;
    if (seen.has(a.external_id)) return `${at}.external_id is repeated`;
    seen.add(a.external_id);
    if (!isRev(a.revision)) return `${at}.revision must be a positive integer`;
    if (!isStr(a.ref, 40) || !a.ref) return `${at}.ref required`;
    if (!isStr(a.section_key, 80)) return `${at}.section_key must be a string`;
    if (!isStr(a.section_title, LIMITS.short)) return `${at}.section_title must be a string`;
    if (a.observed_status !== 'fail' && a.observed_status !== 'outstanding') return `${at}.observed_status must be fail or outstanding`;
    if (typeof a.priority !== 'boolean') return `${at}.priority must be a boolean`;
    if (!isStr(a.text, LIMITS.text) || !a.text) return `${at}.text required`;
    if (!isStr(a.inspector_notes, LIMITS.note)) return `${at}.inspector_notes must be a string`;
    if (!isStr(a.required_verification, LIMITS.note)) return `${at}.required_verification must be a string`;
    if (a.due_date !== null && !isDate(a.due_date)) return `${at}.due_date must be YYYY-MM-DD or null`;
    if (typeof a.photo_count !== 'number' || !Number.isInteger(a.photo_count) || a.photo_count < 0) return `${at}.photo_count must be a whole number`;
  }
  return null;
}

export function validateStatusPatch(m: unknown): string | null {
  if (!isObj(m)) return 'body must be a JSON object';
  const env = checkEnvelope(m);
  if (env) return env;
  if (!isUuid(m.external_id)) return 'external_id must be a UUID';
  if (!isRev(m.revision)) return 'revision must be a positive integer';
  if (m.action !== 'inspector_closed' && m.action !== 'reopened' && m.action !== 'withdrawn') {
    return 'action must be inspector_closed, reopened or withdrawn';
  }
  if (!isIso(m.changed_at)) return 'changed_at must be an ISO timestamp';
  if (!isStr(m.changed_by, LIMITS.short) || !m.changed_by) return 'changed_by required';
  if (!isStr(m.note, LIMITS.note)) return 'note must be a string';
  if (m.action !== 'reopened' && !String(m.note).trim()) return 'note is required to close or withdraw';
  if (m.verified_on_inspection_id !== null && !isUuid(m.verified_on_inspection_id)) return 'verified_on_inspection_id must be a UUID or null';
  return null;
}

const STATUSES: ReadonlySet<string> = new Set(['open', 'evidence_submitted', 'needs_rework', 'closed', 'wont_close', 'withdrawn']);
const EVENTS: ReadonlySet<string> = new Set(['query.evidence_submitted', 'query.decided', 'query.reopened']);

function checkPerson(p: unknown, at: string): string | null {
  if (p === null) return null;
  if (!isObj(p)) return `${at} must be an object or null`;
  if (!isStr(p.name, LIMITS.short)) return `${at}.name must be a string`;
  if (p.role !== null && !isStr(p.role, 80)) return `${at}.role must be a string or null`;
  if (p.company !== null && !isStr(p.company, LIMITS.short)) return `${at}.company must be a string or null`;
  return null;
}

export function validateQueryWebhook(m: unknown): string | null {
  if (!isObj(m)) return 'body must be a JSON object';
  const env = checkEnvelope(m);
  if (env) return env;
  if (typeof m.event !== 'string' || !EVENTS.has(m.event)) return 'unknown event';
  if (!isUuid(m.external_id)) return 'external_id must be a UUID';
  if (!isUuid(m.query_id)) return 'query_id must be a UUID';
  if (!isRev(m.revision)) return 'revision must be a positive integer';
  if (typeof m.status !== 'string' || !STATUSES.has(m.status)) return 'unknown status';
  if (m.outcome !== null && m.outcome !== 'closed' && m.outcome !== 'needs_rework' && m.outcome !== 'wont_close') return 'unknown outcome';
  if (m.event === 'query.decided' && m.outcome === null) return 'query.decided needs an outcome';
  const up = checkPerson(m.uploader, 'uploader');
  if (up) return up;
  const dec = checkPerson(m.decided_by, 'decided_by');
  if (dec) return dec;
  if (m.submitted_at !== null && !isIso(m.submitted_at)) return 'submitted_at must be an ISO timestamp or null';
  if (m.decided_at !== null && !isIso(m.decided_at)) return 'decided_at must be an ISO timestamp or null';
  if (!isStr(m.close_out_note, LIMITS.note)) return 'close_out_note must be a string';
  if (!isStr(m.decision_note, LIMITS.note)) return 'decision_note must be a string';
  if (!Array.isArray(m.evidence) || m.evidence.length > LIMITS.evidence) return `evidence must be an array of at most ${LIMITS.evidence}`;
  for (let n = 0; n < m.evidence.length; n++) {
    const e = m.evidence[n];
    if (!isObj(e) || !isUuid(e.evidence_id) || !isStr(e.filename, LIMITS.short) || !isIso(e.uploaded_at) || !isHttpsUrl(e.url)) {
      return `evidence[${n}] needs evidence_id, filename, uploaded_at and an https url`;
    }
  }
  if (!isHttpsUrl(m.permalink)) return 'permalink must be an https URL';
  return null;
}

export function isHttpsUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 1000) return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'));
  } catch {
    return false;
  }
}

/** Derived label for the BRPD report cell, e.g. "Closed on 12/11/2026". */
export function closureLabel(status: QueryStatus, at: string | null): string {
  const d = at ? new Date(at).toLocaleDateString('en-GB', { timeZone: 'Europe/London' }) : '';
  switch (status) {
    case 'closed': return d ? `Closed on ${d}` : 'Closed';
    case 'wont_close': return d ? `Will not close (decided ${d})` : 'Will not close';
    case 'evidence_submitted': return d ? `Evidence submitted ${d}, awaiting PD review` : 'Evidence submitted, awaiting PD review';
    case 'needs_rework': return d ? `Evidence sent back ${d}, rework needed` : 'Evidence sent back, rework needed';
    case 'withdrawn': return 'Withdrawn';
    default: return 'Action required';
  }
}
