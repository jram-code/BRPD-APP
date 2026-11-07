'use client';

// Sign off a visit: set the action schedule (due date + what evidence closes
// each action) for every FAIL / OUTSTANDING row, then queue the push to
// Virtual PD. Works offline; the outbox sends it when there is signal.

import { useMemo, useState } from 'react';
import type { CheckItem, Inspection, Photo, Project } from '@/types';
import { saveCheckItem } from '@/lib/db';
import { signOffInspection } from '@/lib/vpd/outbox';
import { actionIdOf, isActionRequired, isRaised, isTerminal } from '@/lib/vpd/bridge';

interface Props {
  project: Project;
  inspection: Inspection;
  items: CheckItem[];
  photos: Photo[];
  onClose: () => void;
  onDone: (message: string) => void;
}

function addDays(iso: string, days: number): string {
  const d = new Date(iso || new Date().toISOString().slice(0, 10));
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

export function SignOffSheet({ project, inspection, items, photos, onClose, onDone }: Props) {
  const actions = useMemo(
    () => items.filter((i) => isActionRequired(i) && !(i.closureSource === 'inspector' && i.vpdStatus === 'closed')),
    [items],
  );
  const resolving = useMemo(() => items.filter((i) => !isActionRequired(i) && isRaised(i) && !isTerminal(i.vpdStatus)), [items]);
  const defaultDue = inspection.nextVisitDate || addDays(inspection.date, 14);

  const [due, setDue] = useState<Record<string, string>>(() => Object.fromEntries(actions.map((a) => [a.id, a.dueDate || defaultDue])));
  const [verify, setVerify] = useState<Record<string, string>>(() => Object.fromEntries(actions.map((a) => [a.id, a.requiredVerification || ''])));
  const [by, setBy] = useState(inspection.inspectorName || project.config.metadata.inspector || '');
  const [busy, setBusy] = useState(false);

  const linked = !!project.config.vpd;

  async function confirm() {
    if (!by.trim()) return;
    setBusy(true);
    try {
      const updated: CheckItem[] = [];
      for (const item of items) {
        if (due[item.id] !== undefined) {
          const next = { ...item, dueDate: due[item.id] || undefined, requiredVerification: verify[item.id] || '' };
          await saveCheckItem(next);
          updated.push(next);
        } else {
          updated.push(item);
        }
      }
      const photoCounts: Record<string, number> = {};
      for (const p of photos) photoCounts[p.checkItemId] = (photoCounts[p.checkItemId] || 0) + 1;
      const r = await signOffInspection({ project, inspection, items: updated, photoCounts, signedOffBy: by.trim() });
      onDone(
        !r.linked
          ? 'Signed off. This project is not linked to Virtual PD, so nothing was sent.'
          : `Signed off. ${r.queuedActions} action${r.queuedActions === 1 ? '' : 's'}${r.queuedPatches ? ` and ${r.queuedPatches} update${r.queuedPatches === 1 ? '' : 's'}` : ''} queued for Virtual PD${navigator.onLine ? '' : ' (will send when there is signal)'}.`,
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[60] bg-black/50 flex items-end sm:items-center justify-center" onClick={onClose}>
      <div className="bg-white w-full sm:max-w-2xl max-h-[90vh] overflow-y-auto rounded-t-xl sm:rounded-xl p-4 space-y-3" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between">
          <h2 className="font-semibold text-navy">Sign off {inspection.title || `Visit ${inspection.visitNumber}`}</h2>
          <button onClick={onClose} className="tap-target text-gray-500">✕</button>
        </div>
        <p className="text-xs text-gray-600">
          {actions.length
            ? `${actions.length} action${actions.length === 1 ? '' : 's'} required (FAIL or not yet checked). ${linked ? 'Each goes to Virtual PD for the contractor to close out with evidence.' : 'This project is not linked to Virtual PD (Project settings), so they stay in this report only.'}`
            : 'No actions required on this visit.'}
        </p>

        {actions.length > 0 && (
          <div className="flex items-center gap-2 text-xs">
            <span className="text-gray-500">Due date for all:</span>
            <input type="date" defaultValue={defaultDue} onChange={(e) => setDue(Object.fromEntries(actions.map((a) => [a.id, e.target.value])))} className="border rounded px-2 py-1" />
          </div>
        )}

        <ul className="divide-y border rounded">
          {actions.map((a) => (
            <li key={a.id} className="p-2 space-y-1 text-xs">
              <div className="flex gap-2">
                <span className="font-mono text-gray-500">{a.ref}</span>
                <span className={a.status === 'fail' ? 'text-red-600 font-medium' : 'text-orange font-medium'}>{a.status === 'fail' ? 'FAIL' : 'OUTSTANDING'}</span>
                {actionIdOf(a) !== a.id && <span className="text-gray-400">carried from an earlier visit, same action</span>}
              </div>
              <p className="text-sm text-dark-grey">{a.text}</p>
              <div className="flex flex-wrap gap-2">
                <label className="flex items-center gap-1">
                  <span className="text-gray-500">Due</span>
                  <input type="date" value={due[a.id] || ''} onChange={(e) => setDue((d) => ({ ...d, [a.id]: e.target.value }))} className="border rounded px-2 py-1" />
                </label>
                <input
                  value={verify[a.id] || ''} onChange={(e) => setVerify((v) => ({ ...v, [a.id]: e.target.value }))}
                  placeholder="Evidence that closes it, e.g. photo of guard-rail and toe board"
                  className="flex-1 min-w-[12rem] border rounded px-2 py-1"
                />
              </div>
            </li>
          ))}
        </ul>

        {linked && resolving.length > 0 && (
          <div className="text-xs bg-green-50 border border-green-200 rounded p-2">
            <p className="font-medium text-green-800">Also updates Virtual PD:</p>
            <ul className="list-disc pl-5 text-green-900">
              {resolving.map((r) => (
                <li key={r.id}>
                  {r.ref}: {actionIdOf(r) !== r.id && r.status === 'pass' ? 'closed, verified on site this visit' : `withdrawn (now ${r.status === 'na' ? 'N/A' : 'PASS'})`}
                </li>
              ))}
            </ul>
          </div>
        )}

        <label className="block text-xs">
          <span className="text-gray-500">Signed off by</span>
          <input value={by} onChange={(e) => setBy(e.target.value)} className="w-full border rounded px-2 py-1.5 text-sm" />
        </label>
        {inspection.signedOffAt && (
          <p className="text-xs text-gray-500">
            Already signed off {new Date(inspection.signedOffAt).toLocaleString('en-GB')}. Signing off again re-sends any changes; Virtual PD updates the same actions.
          </p>
        )}
        <div className="flex gap-2 justify-end">
          <button onClick={onClose} className="tap-target px-4 py-2 text-sm text-gray-600">Cancel</button>
          <button disabled={busy || !by.trim()} onClick={confirm} className="tap-target bg-orange text-white px-4 py-2 rounded text-sm font-medium disabled:opacity-50">
            {busy ? 'Signing off…' : 'Sign off'}
          </button>
        </div>
      </div>
    </div>
  );
}
