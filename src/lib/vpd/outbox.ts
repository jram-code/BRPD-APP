'use client';

// =============================================================================
// Offline-first outbox for messages to Virtual PD.
//
// Sign-off and on-site closes are written to IndexedDB first, so they survive
// no signal, a closed tab or a flat battery. flushOutbox() (run by syncAll
// every 30s and on reconnect) sends them, oldest first, through this app's
// /api/vpd/relay route, which holds the HMAC secret and signs them. The browser
// never sees the secret.
//
// Each message keeps its event_id across retries, so Virtual PD treats a retry
// as the same message. A retryable failure stops the run (order is kept: a
// push always lands before the patches that follow it).
// =============================================================================
import { v4 as uuidv4 } from 'uuid';
import { db, saveCheckItem, saveInspection } from '@/lib/db';
import { authFetch, currentUserName } from '@/lib/auth-client';
import { isOnline } from '@/lib/sync-online';
import type { CheckItem, Inspection, OutboxItem, Project } from '@/types';
import type { QueryPushResponse, StatusPatchResponse } from './contract';
import { actionIdOf, planManualPatch, planSignOff } from './bridge';

const BACKOFF_SECONDS = [30, 120, 600, 1800, 3600, 7200, 21600];
const MAX_ATTEMPTS = 12;

function backoff(attempts: number): string {
  const s = BACKOFF_SECONDS[Math.min(attempts - 1, BACKOFF_SECONDS.length - 1)];
  return new Date(Date.now() + s * 1000).toISOString();
}

async function enqueue(item: Omit<OutboxItem, 'id' | 'status' | 'attempts' | 'nextAttemptAt' | 'createdAt'>): Promise<void> {
  const now = new Date().toISOString();
  await db.outbox.add({ ...item, status: 'pending', attempts: 0, nextAttemptAt: now, createdAt: now });
}

/** Keep every visit's copy of an action on the same revision counter. */
async function stampAction(actionId: string, patch: Partial<CheckItem>): Promise<void> {
  const rows = await db.checkItems.where('actionId').equals(actionId).toArray();
  for (const r of rows) await saveCheckItem({ ...r, ...patch });
}

// ---------------------------------------------------------------------------
// Sign-off
// ---------------------------------------------------------------------------
export async function signOffInspection(args: {
  project: Project;
  inspection: Inspection;
  items: CheckItem[];
  photoCounts: Record<string, number>;
  signedOffBy?: string;
}): Promise<{ queuedActions: number; queuedPatches: number; linked: boolean }> {
  const { project, inspection, items, photoCounts } = args;
  const signedOffAt = new Date().toISOString();
  const signedOffBy = args.signedOffBy || (await currentUserName()) || inspection.inspectorName || 'Inspector';

  const signed: Inspection = { ...inspection, signedOffAt, signedOffBy };
  await saveInspection(signed);

  const link = project.config.vpd;
  if (!link) return { queuedActions: 0, queuedPatches: 0, linked: false };

  const plan = planSignOff({ project, inspection: signed, items, photoCounts, signedOffAt, signedOffBy, linkId: link.linkId, newId: uuidv4 });

  for (const u of plan.itemUpdates) {
    await saveCheckItem(u);
    await stampAction(actionIdOf(u), { bridgeRevision: u.bridgeRevision });
  }
  if (plan.push) {
    await enqueue({
      kind: 'push', eventId: plan.push.event_id, projectId: project.id, inspectionId: inspection.id,
      itemIds: plan.pushItemIds, message: plan.push as unknown as Record<string, unknown>,
    });
  }
  for (const p of plan.patches) {
    await enqueue({
      kind: 'patch', eventId: p.message.event_id, projectId: project.id, inspectionId: inspection.id,
      itemIds: { [p.message.external_id]: p.itemIds }, message: p.message as unknown as Record<string, unknown>,
    });
  }
  flushOutbox().catch(() => undefined);
  return { queuedActions: plan.push?.actions.length || 0, queuedPatches: plan.patches.length, linked: true };
}

// ---------------------------------------------------------------------------
// Inspector closes / re-opens one action by hand
// ---------------------------------------------------------------------------
export async function inspectorPatch(args: {
  project: Project;
  item: CheckItem;
  action: 'inspector_closed' | 'reopened';
  note: string;
}): Promise<CheckItem> {
  const link = args.project.config.vpd;
  if (!link) throw new Error('This project is not linked to Virtual PD.');
  const changedBy = (await currentUserName()) || 'Inspector';
  const { message, update } = planManualPatch({
    item: args.item, action: args.action, note: args.note, changedAt: new Date().toISOString(),
    changedBy, linkId: link.linkId, eventId: uuidv4(),
  });
  await saveCheckItem(update);
  await stampAction(actionIdOf(update), {
    bridgeRevision: update.bridgeRevision, vpdStatus: update.vpdStatus, closureSource: update.closureSource,
    closedAt: update.closedAt, closedBy: update.closedBy, decisionNote: update.decisionNote,
  });
  await enqueue({
    kind: 'patch', eventId: message.event_id, projectId: args.project.id, inspectionId: args.item.inspectionId,
    itemIds: { [message.external_id]: [args.item.id] }, message: message as unknown as Record<string, unknown>,
  });
  flushOutbox().catch(() => undefined);
  return update;
}

// ---------------------------------------------------------------------------
// Flush
// ---------------------------------------------------------------------------
let flushing = false;

export async function flushOutbox(): Promise<{ sent: number; pending: number }> {
  if (flushing || !isOnline()) return { sent: 0, pending: await pendingCount() };
  flushing = true;
  let sent = 0;
  try {
    const now = new Date().toISOString();
    const due = (await db.outbox.where('status').equals('pending').toArray())
      .filter((o) => o.nextAttemptAt <= now)
      .sort((a, b) => (a.id || 0) - (b.id || 0));

    for (const o of due) {
      let res: Response | null = null;
      let json: { ok?: boolean; error?: string; retryable?: boolean; vpd?: unknown } = {};
      try {
        res = await authFetch('/api/vpd/relay', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: o.kind, project_id: o.projectId, item_ids: o.itemIds, message: o.message }),
        });
        json = await res.json().catch(() => ({}));
      } catch (e) {
        json = { error: String(e), retryable: true };
      }

      if (res?.ok && json.ok) {
        await applyResult(o, json.vpd);
        await db.outbox.delete(o.id!);
        sent++;
        continue;
      }

      const attempts = o.attempts + 1;
      // 401 = session expired; it refreshes on its own, so keep the message.
      const retryable = json.retryable !== false || res?.status === 401;
      if (retryable && attempts < MAX_ATTEMPTS) {
        await db.outbox.update(o.id!, { attempts, nextAttemptAt: backoff(attempts), lastError: json.error || `HTTP ${res?.status ?? 0}` });
        break; // keep order: nothing after this goes before it
      }
      await db.outbox.update(o.id!, { attempts, status: 'dead', lastError: json.error || `HTTP ${res?.status ?? 0}` });
    }
  } finally {
    flushing = false;
  }
  return { sent, pending: await pendingCount() };
}

export async function pendingCount(): Promise<number> {
  return db.outbox.where('status').equals('pending').count();
}

export async function deadItems(): Promise<OutboxItem[]> {
  return db.outbox.where('status').equals('dead').toArray();
}

export async function retryDead(): Promise<void> {
  const dead = await deadItems();
  const now = new Date().toISOString();
  for (const d of dead) await db.outbox.update(d.id!, { status: 'pending', attempts: 0, nextAttemptAt: now });
  await flushOutbox();
}

/** Write Virtual PD's answer onto the local rows (server-owned fields only). */
async function applyResult(o: OutboxItem, vpd: unknown): Promise<void> {
  if (o.kind === 'push') {
    const r = vpd as QueryPushResponse;
    for (const res of r?.results || []) {
      const ids = o.itemIds[res.external_id] || [];
      for (const id of ids) {
        const row = await db.checkItems.get(id);
        if (!row) continue;
        const newer = res.vpd_revision > (row.vpdRevision || 0);
        await db.checkItems.update(id, {
          actionId: res.external_id,
          externalQueryId: res.query_id,
          vpdPermalink: res.permalink,
          ...(newer ? { vpdRevision: res.vpd_revision, vpdStatus: res.status } : {}),
        });
      }
    }
    return;
  }
  const r = vpd as StatusPatchResponse;
  const actionId = String(o.message.external_id || '');
  if (!r || !actionId) return;
  const rows = await db.checkItems.where('actionId').equals(actionId).toArray();
  for (const row of rows) {
    if (r.vpd_revision > (row.vpdRevision || 0)) {
      await db.checkItems.update(row.id, { vpdRevision: r.vpd_revision, vpdStatus: r.status, externalQueryId: r.query_id });
    }
  }
}
