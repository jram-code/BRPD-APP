// =============================================================================
// Virtual PD bridge: pure logic shared by the browser and the API routes.
// No Dexie, no fetch, so it is unit-tested (src/lib/vpd/bridge.test.ts).
// =============================================================================
import {
  CONTRACT_VERSION, TERMINAL_STATUSES, closureLabel,
  type PatchAction, type QueryPush, type QueryPushAction, type QueryStatus, type QueryWebhook, type Regime, type StatusPatch,
} from './contract';
import type { CheckItem, EvidenceFile, Inspection, Project, VpdQueryStatus } from '@/types';

export const actionIdOf = (item: CheckItem): string => item.actionId || item.id;

/** The visit recorded it as failing or not yet checked: an action for the contractor. */
export const isActionRequired = (item: CheckItem): boolean => item.status === 'fail' || item.status === 'outstanding';

export const isTerminal = (s: VpdQueryStatus | undefined): boolean => !!s && TERMINAL_STATUSES.has(s as QueryStatus);

/** Sent to Virtual PD, or queued to be (the push may still be in the outbox). */
export const isRaised = (item: CheckItem): boolean => !!item.externalQueryId || (item.bridgeRevision || 0) > 0;

const FIXED_SECTIONS: Record<string, string> = {
  commissioning: 'Commissioning Certificates — Status',
  declarations: 'Statutory Declarations',
  general: 'General Site Observations',
};

export function sectionTitleFor(project: Project, key: string): string {
  return project.config.sections.find((s) => s.key === key)?.title || FIXED_SECTIONS[key] || key;
}

// ---------------------------------------------------------------------------
// Sign-off -> one QueryPush (+ patches for actions the visit now resolves).
// ---------------------------------------------------------------------------
export interface SignOffPlan {
  push: QueryPush | null;
  /** Check item ids covered, keyed by action id (external_id). */
  pushItemIds: Record<string, string[]>;
  patches: Array<{ message: StatusPatch; itemIds: string[] }>;
  /** Items to save locally with their new actionId / bridgeRevision. */
  itemUpdates: CheckItem[];
}

export function planSignOff(args: {
  project: Project;
  inspection: Inspection;
  items: CheckItem[];
  photoCounts: Record<string, number>;
  signedOffAt: string;
  signedOffBy: string;
  linkId: string;
  newId: () => string;
}): SignOffPlan {
  const { project, inspection, items, photoCounts, signedOffAt, signedOffBy, linkId, newId } = args;
  const actions: QueryPushAction[] = [];
  const pushItemIds: Record<string, string[]> = {};
  const patches: SignOffPlan['patches'] = [];
  const itemUpdates: CheckItem[] = [];

  for (const item of items) {
    const actionId = actionIdOf(item);
    const nextRev = (item.bridgeRevision || 0) + 1;

    if (isActionRequired(item)) {
      // Already closed by the inspector on site: nothing to raise.
      if (item.closureSource === 'inspector' && item.vpdStatus === 'closed') continue;
      actions.push({
        external_id: actionId,
        revision: nextRev,
        ref: item.ref,
        section_key: item.section,
        section_title: sectionTitleFor(project, item.section),
        observed_status: item.status as 'fail' | 'outstanding',
        priority: item.priority,
        text: item.text,
        inspector_notes: item.notes || '',
        required_verification: item.requiredVerification || '',
        due_date: item.dueDate || null,
        photo_count: photoCounts[item.id] || 0,
      });
      pushItemIds[actionId] = [item.id];
      itemUpdates.push({ ...item, actionId, bridgeRevision: nextRev });
      continue;
    }

    // Now PASS or N/A, but it was raised in Virtual PD (or is queued to be) and
    // is still open there. The outbox keeps order, so this patch lands after
    // any push still waiting to go.
    if (isRaised(item) && !isTerminal(item.vpdStatus)) {
      const carried = actionId !== item.id; // raised on an earlier visit
      const action: PatchAction = carried && item.status === 'pass' ? 'inspector_closed' : 'withdrawn';
      const visit = inspection.title || `visit ${inspection.visitNumber}`;
      const note = action === 'inspector_closed'
        ? `Verified on site at ${visit}: marked PASS by the inspector.`
        : `Marked ${item.status === 'na' ? 'N/A' : 'PASS'} at sign-off of ${visit}; no longer an action.`;
      patches.push({
        itemIds: [item.id],
        message: {
          contract: CONTRACT_VERSION,
          event_id: newId(),
          sent_at: signedOffAt,
          link_id: linkId,
          external_id: actionId,
          revision: nextRev,
          action,
          changed_at: signedOffAt,
          changed_by: signedOffBy,
          note,
          verified_on_inspection_id: action === 'inspector_closed' ? inspection.id : null,
        },
      });
      itemUpdates.push({
        ...item,
        bridgeRevision: nextRev,
        ...(action === 'inspector_closed'
          ? { vpdStatus: 'closed' as const, closureSource: 'inspector' as const, closedAt: signedOffAt, closedBy: signedOffBy, decisionNote: note }
          : { vpdStatus: 'withdrawn' as const }),
      });
    }
  }

  const push: QueryPush | null = actions.length
    ? {
        contract: CONTRACT_VERSION,
        event_id: newId(),
        sent_at: signedOffAt,
        link_id: linkId,
        inspection: {
          id: inspection.id,
          project_id: project.id,
          project_name: project.config.metadata.name || 'Untitled project',
          visit_number: inspection.visitNumber,
          title: inspection.title || `Visit ${inspection.visitNumber}`,
          date: inspection.date || signedOffAt.slice(0, 10),
          inspector_name: inspection.inspectorName || project.config.metadata.inspector || signedOffBy,
          signed_off_at: signedOffAt,
          signed_off_by: signedOffBy,
          regime: (project.config.regime || 'building-regs') as Regime,
        },
        actions,
      }
    : null;

  return { push, pushItemIds, patches, itemUpdates };
}

/** Inspector closes (or re-opens) one pushed action by hand, between visits. */
export function planManualPatch(args: {
  item: CheckItem;
  action: 'inspector_closed' | 'reopened';
  note: string;
  changedAt: string;
  changedBy: string;
  linkId: string;
  eventId: string;
}): { message: StatusPatch; update: CheckItem } {
  const { item, action, note, changedAt, changedBy, linkId, eventId } = args;
  const nextRev = (item.bridgeRevision || 0) + 1;
  const message: StatusPatch = {
    contract: CONTRACT_VERSION,
    event_id: eventId,
    sent_at: changedAt,
    link_id: linkId,
    external_id: actionIdOf(item),
    revision: nextRev,
    action,
    changed_at: changedAt,
    changed_by: changedBy,
    note,
    verified_on_inspection_id: null,
  };
  const update: CheckItem = action === 'inspector_closed'
    ? { ...item, bridgeRevision: nextRev, vpdStatus: 'closed', closureSource: 'inspector', closedAt: changedAt, closedBy: changedBy, decisionNote: note }
    : { ...item, bridgeRevision: nextRev, vpdStatus: 'open', closureSource: undefined, closedAt: undefined, closedBy: undefined, decisionNote: undefined };
  return { message, update };
}

// ---------------------------------------------------------------------------
// Carry-forward into a new visit: keep the action id while it is still open in
// Virtual PD, so the same finding stays one query across visits.
// ---------------------------------------------------------------------------
export function carryForwardBridge(prev: CheckItem | undefined): Partial<CheckItem> {
  if (!prev || !prev.externalQueryId || isTerminal(prev.vpdStatus)) return {};
  return {
    actionId: actionIdOf(prev),
    bridgeRevision: prev.bridgeRevision,
    dueDate: prev.dueDate,
    requiredVerification: prev.requiredVerification,
    ...serverFields(prev),
  };
}

// ---------------------------------------------------------------------------
// Server-owned fields: written by the webhook / relay, never by the device.
// ---------------------------------------------------------------------------
const SERVER_KEYS = [
  'externalQueryId', 'vpdRevision', 'vpdStatus', 'vpdPermalink', 'evidenceUrls', 'evidenceFiles',
  'closeOutNote', 'closeOutBy', 'decisionNote', 'closedAt', 'closedBy', 'closureSource',
] as const;

export function serverFields(item: Partial<CheckItem>): Partial<CheckItem> {
  const out: Record<string, unknown> = {};
  for (const k of SERVER_KEYS) out[k] = item[k];
  return out as Partial<CheckItem>;
}

/**
 * Merge a row pulled from Supabase into the local copy. Inspector-owned fields
 * follow updated_at (as before); close-out fields follow vpd_revision, so a
 * webhook result is never lost to a device that edited the notes meanwhile,
 * and an unsynced on-site close is never undone by an older server copy.
 * Returns null when nothing changes.
 */
export function mergeRemoteItem(local: CheckItem | undefined, remote: CheckItem): CheckItem | null {
  if (!local) return remote;
  const remoteNewer = new Date(remote.updatedAt) > new Date(local.updatedAt);
  const serverNewer = (remote.vpdRevision || 0) > (local.vpdRevision || 0);
  if (!remoteNewer && !serverNewer) return null;
  const base = remoteNewer ? { ...remote, ...serverFields(local) } : { ...local };
  return serverNewer ? { ...base, ...serverFields(remote) } : base;
}

/** Webhook -> the check_items columns it sets (snake_case, for Supabase). */
export function rowPatchFromWebhook(w: QueryWebhook): Record<string, unknown> {
  const decided = w.status === 'closed' || w.status === 'wont_close';
  const files: EvidenceFile[] = w.evidence.map((e) => ({ name: e.filename, url: e.url, uploadedAt: e.uploaded_at }));
  return {
    action_id: w.external_id,
    external_query_id: w.query_id,
    vpd_revision: w.revision,
    vpd_status: w.status,
    vpd_permalink: w.permalink,
    evidence_files: files,
    evidence_urls: files.map((f) => f.url),
    close_out_note: w.close_out_note || null,
    close_out_by: w.uploader ? `${w.uploader.name}${w.uploader.company ? ` (${w.uploader.company})` : ''}` : null,
    decision_note: w.decision_note || null,
    closed_at: decided ? w.decided_at : null,
    closed_by: decided ? (w.decided_by?.name ?? null) : null,
    closure_source: w.status === 'closed' ? (w.decided_by?.role === 'brpd_inspector' ? 'inspector' : 'vpd') : null,
  };
}

// ---------------------------------------------------------------------------
// What the report shows in the action cell.
// ---------------------------------------------------------------------------
export interface ActionCell {
  text: string;
  tone: 'red' | 'green' | 'blue' | 'amber' | 'grey';
  /** Where a click on the cell goes: the evidence, else the Virtual PD query. */
  link: string | null;
}

export function actionCell(item: CheckItem): ActionCell {
  const s = (item.vpdStatus || 'open') as QueryStatus;
  const files = item.evidenceFiles || [];
  const link = files[0]?.url || item.vpdPermalink || null;
  switch (s) {
    case 'closed': {
      const by = item.closureSource === 'inspector' ? 'verified on site' : files.length ? `evidence: ${files.map((f) => f.name).join(', ')}` : 'closed in Virtual PD';
      return { text: `${closureLabel('closed', item.closedAt || null)} — ${by}`, tone: 'green', link };
    }
    case 'wont_close':
      return { text: `${closureLabel('wont_close', item.closedAt || null)}${item.decisionNote ? ` — ${item.decisionNote}` : ''}`, tone: 'grey', link };
    case 'evidence_submitted':
      return { text: `Evidence submitted, awaiting PD review${files.length ? ` (${files.length} file${files.length === 1 ? '' : 's'})` : ''}`, tone: 'blue', link };
    case 'needs_rework':
      return { text: `Evidence sent back${item.decisionNote ? `: ${item.decisionNote}` : ''}`, tone: 'amber', link };
    case 'withdrawn':
      return { text: 'Withdrawn', tone: 'grey', link: null };
    default:
      return { text: 'Action required', tone: 'red', link: item.vpdPermalink || null };
  }
}
