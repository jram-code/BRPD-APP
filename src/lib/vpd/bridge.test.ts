import { describe, expect, it } from 'vitest';
import { actionCell, carryForwardBridge, mergeRemoteItem, planManualPatch, planSignOff, rowPatchFromWebhook } from './bridge';
import { CONTRACT_VERSION, validateQueryPush, validateStatusPatch, type QueryWebhook } from './contract';
import { signBody, verifySignature } from './signature';
import type { CheckItem, Inspection, Project } from '@/types';

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let seq = 100;
const newId = () => U(seq++);

const project: Project = {
  id: U(1),
  config: {
    metadata: { name: 'ZZ Test', address: '', reference: '', description: '', bcBody: '', bcContact: '', company: 'Isles Safety Ltd', inspector: 'J Ram' },
    regime: 'cdm',
    vpd: { linkId: U(2), baseUrl: 'https://www.virtualpd.co.uk', linkedAt: '2026-11-07T00:00:00Z' },
    sections: [{ key: 'wahr', title: 'Work at Height Regulations 2005', items: [] }],
    commissioningItems: [], statutoryDeclarations: [], generalObservations: [],
  },
  createdAt: '', updatedAt: '', synced: true,
};

const inspection: Inspection = {
  id: U(3), projectId: U(1), visitNumber: 2, date: '2026-11-07', inspectorName: 'J Ram', siteContact: '', weather: '',
  notes: '', nextVisitDate: '', createdAt: '', updatedAt: '', synced: true,
};

const item = (over: Partial<CheckItem> = {}): CheckItem => ({
  id: U(10), inspectionId: U(3), ref: 'WAHR.1', section: 'wahr', text: 'Roof edge protection missing', status: 'fail',
  notes: 'No toe board', priority: true, updatedAt: '2026-11-07T10:00:00Z', synced: true, ...over,
});

const signOff = (items: CheckItem[]) =>
  planSignOff({ project, inspection, items, photoCounts: { [U(10)]: 2 }, signedOffAt: '2026-11-07T12:00:00.000Z', signedOffBy: 'J Ram', linkId: U(2), newId });

describe('sign-off push', () => {
  it('pushes FAIL and OUTSTANDING rows only, with section attribution, and the push validates', () => {
    const plan = signOff([
      item({ dueDate: '2026-11-21', requiredVerification: 'Photo of guard-rail' }),
      item({ id: U(11), ref: 'WAHR.2', status: 'outstanding' }),
      item({ id: U(12), ref: 'WAHR.3', status: 'pass' }),
      item({ id: U(13), ref: 'WAHR.4', status: 'na' }),
    ]);
    expect(plan.push).not.toBeNull();
    expect(plan.push!.actions.map((a) => a.ref)).toEqual(['WAHR.1', 'WAHR.2']);
    const a = plan.push!.actions[0];
    expect(a).toMatchObject({ external_id: U(10), revision: 1, section_title: 'Work at Height Regulations 2005', due_date: '2026-11-21', photo_count: 2, observed_status: 'fail' });
    expect(validateQueryPush(plan.push)).toBeNull();
    expect(plan.patches).toHaveLength(0);
  });

  it('no actions, nothing to push', () => {
    expect(signOff([item({ status: 'pass' })]).push).toBeNull();
  });

  it('re-sign-off bumps the revision; a carried action keeps its original id', () => {
    const plan = signOff([item({ id: U(20), actionId: U(10), bridgeRevision: 3, externalQueryId: U(50), vpdStatus: 'open' })]);
    expect(plan.push!.actions[0]).toMatchObject({ external_id: U(10), revision: 4 });
    expect(plan.pushItemIds).toEqual({ [U(10)]: [U(20)] });
  });

  it('a carried action now PASS is closed as verified on site; same-visit PASS is withdrawn', () => {
    const carried = signOff([item({ id: U(20), actionId: U(10), status: 'pass', bridgeRevision: 1, externalQueryId: U(50), vpdStatus: 'open' })]);
    expect(carried.push).toBeNull();
    expect(carried.patches[0].message).toMatchObject({ action: 'inspector_closed', external_id: U(10), revision: 2, verified_on_inspection_id: U(3) });
    expect(validateStatusPatch(carried.patches[0].message)).toBeNull();
    expect(carried.itemUpdates[0]).toMatchObject({ vpdStatus: 'closed', closureSource: 'inspector', status: 'pass' });

    const same = signOff([item({ status: 'pass', bridgeRevision: 1, externalQueryId: U(50), vpdStatus: 'open' })]);
    expect(same.patches[0].message.action).toBe('withdrawn');
  });

  it('an action queued but not yet sent, then marked PASS, is withdrawn (no orphan query)', () => {
    const plan = signOff([item({ status: 'pass', actionId: U(10), bridgeRevision: 1 })]);
    expect(plan.patches[0].message).toMatchObject({ action: 'withdrawn', external_id: U(10), revision: 2 });
  });

  it('never touches an action already decided in Virtual PD', () => {
    const plan = signOff([item({ status: 'pass', externalQueryId: U(50), vpdStatus: 'closed', bridgeRevision: 2 })]);
    expect(plan.patches).toHaveLength(0);
  });
});

describe('inspector close by hand', () => {
  it('builds a valid patch and closes locally without changing the observed status', () => {
    const { message, update } = planManualPatch({
      item: item({ bridgeRevision: 2, externalQueryId: U(50), vpdStatus: 'evidence_submitted' }),
      action: 'inspector_closed', note: 'Verified on site: rail fitted', changedAt: '2026-11-08T09:00:00Z', changedBy: 'J Ram', linkId: U(2), eventId: U(60),
    });
    expect(validateStatusPatch(message)).toBeNull();
    expect(message.revision).toBe(3);
    expect(update).toMatchObject({ status: 'fail', vpdStatus: 'closed', closureSource: 'inspector' });
  });
});

describe('carry-forward', () => {
  it('keeps the action while open in Virtual PD, starts fresh once decided', () => {
    expect(carryForwardBridge(item({ externalQueryId: U(50), vpdStatus: 'needs_rework', bridgeRevision: 2 }))).toMatchObject({ actionId: U(10), bridgeRevision: 2, vpdStatus: 'needs_rework' });
    expect(carryForwardBridge(item({ externalQueryId: U(50), vpdStatus: 'closed' }))).toEqual({});
    expect(carryForwardBridge(item())).toEqual({});
  });
});

describe('merging pulled rows', () => {
  it('a newer webhook result wins even if the device edited notes later', () => {
    const local = item({ notes: 'edited on device', updatedAt: '2026-11-07T12:00:00Z', vpdRevision: 1, vpdStatus: 'open' });
    const remote = item({ notes: 'old', updatedAt: '2026-11-07T10:00:00Z', vpdRevision: 3, vpdStatus: 'closed', closedAt: '2026-11-07T11:00:00Z' });
    const merged = mergeRemoteItem(local, remote)!;
    expect(merged.notes).toBe('edited on device');
    expect(merged.vpdStatus).toBe('closed');
  });

  it('an older server copy never undoes a newer local close-out', () => {
    const local = item({ updatedAt: '2026-11-07T10:00:00Z', vpdRevision: 4, vpdStatus: 'closed', closureSource: 'inspector' });
    const remote = item({ notes: 'from another device', updatedAt: '2026-11-07T12:00:00Z', vpdRevision: 2, vpdStatus: 'open' });
    const merged = mergeRemoteItem(local, remote)!;
    expect(merged.notes).toBe('from another device');
    expect(merged).toMatchObject({ vpdStatus: 'closed', closureSource: 'inspector', vpdRevision: 4 });
  });

  it('nothing newer, no write', () => {
    expect(mergeRemoteItem(item({ vpdRevision: 2 }), item({ vpdRevision: 2 }))).toBeNull();
  });
});

describe('webhook -> row and report cell', () => {
  const w: QueryWebhook = {
    contract: CONTRACT_VERSION, event_id: U(70), event: 'query.decided', sent_at: '2026-11-12T10:00:00Z', link_id: U(2),
    external_id: U(10), query_id: U(50), revision: 4, status: 'closed', outcome: 'closed',
    uploader: { name: 'A Contractor', role: 'principal_contractor', company: 'AC Ltd' }, submitted_at: '2026-11-11T10:00:00Z',
    close_out_note: 'Rail fitted', decided_by: { name: 'J Ram', role: 'principal_designer', company: null }, decided_at: '2026-11-12T10:00:00Z',
    decision_note: '', evidence: [{ evidence_id: U(80), filename: 'rail.jpg', uploaded_at: '2026-11-11T10:00:00Z', url: 'https://www.virtualpd.co.uk/api/integrations/brpd/evidence/' + U(80) }],
    permalink: 'https://www.virtualpd.co.uk/projects/x/evidence?brpd_query=' + U(50),
  };

  it('maps the close-out onto server-owned columns and never the observed status', () => {
    const patch = rowPatchFromWebhook(w);
    expect(patch).toMatchObject({ vpd_status: 'closed', vpd_revision: 4, closed_by: 'J Ram', closure_source: 'vpd', close_out_by: 'A Contractor (AC Ltd)' });
    expect(patch.evidence_urls).toEqual([w.evidence[0].url]);
    expect('status' in patch).toBe(false);
    expect('notes' in patch).toBe(false);
  });

  it('report cell: red until closed, then green with the date, evidence name and link', () => {
    expect(actionCell(item())).toMatchObject({ text: 'Action required', tone: 'red' });
    const closed = actionCell(item({ vpdStatus: 'closed', closedAt: '2026-11-12T10:00:00Z', evidenceFiles: [{ name: 'rail.jpg', url: w.evidence[0].url, uploadedAt: '' }] }));
    expect(closed).toEqual({ text: 'Closed on 12/11/2026 — evidence: rail.jpg', tone: 'green', link: w.evidence[0].url });
  });
});

describe('signature round trip with Virtual PD', () => {
  it('a body signed here verifies with the same secret', () => {
    const raw = JSON.stringify({ a: 1 });
    expect(verifySignature(raw, signBody(raw, ['brpdsec_test']), ['brpdsec_test']).ok).toBe(true);
  });
});
