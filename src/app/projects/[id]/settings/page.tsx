'use client';

// Project settings > Virtual PD link. The Link ID and secret come from the
// project's Evidence tab in Virtual PD ("Connect BRPD"). The secret is sent to
// this app's server once and never shown again.

import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { Header } from '@/components/Header';
import { db, saveProject } from '@/lib/db';
import { authFetch } from '@/lib/auth-client';
import { deadItems, pendingCount, retryDead } from '@/lib/vpd/outbox';
import type { OutboxItem, Project } from '@/types';

interface LinkView {
  linked: boolean;
  link_id?: string;
  vpd_base_url?: string;
  secret_hint?: string;
  previous_valid_until?: string | null;
  updated_at?: string;
  updated_by?: string;
}

const DEFAULT_VPD = 'https://www.virtualpd.co.uk';

export default function ProjectSettingsPage() {
  const params = useParams();
  const projectId = params.id as string;
  const [project, setProject] = useState<Project | null>(null);
  const [link, setLink] = useState<LinkView | null>(null);
  const [baseUrl, setBaseUrl] = useState(DEFAULT_VPD);
  const [linkId, setLinkId] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, setPending] = useState(0);
  const [dead, setDead] = useState<OutboxItem[]>([]);

  const load = useCallback(async () => {
    const p = await db.projects.get(projectId);
    if (p) setProject(p);
    setPending(await pendingCount());
    setDead((await deadItems()).filter((d) => d.projectId === projectId));
    try {
      const res = await authFetch(`/api/vpd/link?project_id=${projectId}`);
      if (res.ok) {
        const v = (await res.json()) as LinkView;
        setLink(v);
        if (v.linked) { setBaseUrl(v.vpd_base_url || DEFAULT_VPD); setLinkId(v.link_id || ''); }
      }
    } catch { setMsg('Offline: link details will load when you have signal.'); }
  }, [projectId]);
  useEffect(() => { load(); }, [load]);

  async function save() {
    if (!project) return;
    setBusy(true); setMsg(null);
    try {
      const res = await authFetch('/api/vpd/link', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: projectId, vpd_base_url: baseUrl, link_id: linkId, secret: secret || undefined }),
      });
      const json = await res.json();
      if (!res.ok) { setMsg(json.error || 'Could not save.'); return; }
      setLink(json); setSecret('');
      const updated: Project = { ...project, config: { ...project.config, vpd: { linkId: json.link_id, baseUrl: json.vpd_base_url, linkedAt: new Date().toISOString() } } };
      await saveProject(updated); setProject(updated);
      setMsg('Saved. Use "Test connection" to check it.');
    } finally { setBusy(false); }
  }

  async function test() {
    setBusy(true); setMsg(null);
    try {
      const res = await authFetch('/api/vpd/link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project_id: projectId }) });
      const json = await res.json();
      setMsg(json.ok ? `Connected to Virtual PD project "${json.vpd_project_name || 'unnamed'}".` : json.error || 'Connection failed.');
    } finally { setBusy(false); }
  }

  async function unlink() {
    if (!project || !confirm('Remove the Virtual PD link? Signed-off actions already in Virtual PD stay there; nothing new is sent.')) return;
    setBusy(true);
    try {
      await authFetch(`/api/vpd/link?project_id=${projectId}`, { method: 'DELETE' });
      const { vpd: _drop, ...rest } = project.config;
      void _drop;
      const updated: Project = { ...project, config: rest };
      await saveProject(updated); setProject(updated);
      setLink({ linked: false }); setLinkId(''); setMsg('Link removed.');
    } finally { setBusy(false); }
  }

  return (
    <div className="min-h-screen">
      <Header title="Project settings" backHref={`/projects/${projectId}`} />
      <main className="p-4 max-w-2xl mx-auto space-y-4">
        <section className="bg-white rounded-lg shadow-sm border border-gray-200 p-4 space-y-3">
          <div>
            <h2 className="font-semibold text-dark-grey">Virtual PD</h2>
            <p className="text-xs text-gray-500">
              When a visit is signed off, its actions go to the project&apos;s Evidence tab in Virtual PD. Contractors upload close-out
              evidence there, and the Principal Designer&apos;s decision comes back to this report. Get the Link ID and secret from
              Virtual PD: project, Evidence tab, &quot;Connect BRPD&quot;.
            </p>
          </div>
          <p className="text-xs">
            Status:{' '}
            {link?.linked
              ? <span className="text-green-700">linked (secret {link.secret_hint}{link.updated_by ? `, saved by ${link.updated_by}` : ''})</span>
              : <span className="text-gray-500">not linked</span>}
          </p>
          <label className="block">
            <span className="text-xs text-gray-500">Virtual PD address</span>
            <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} className="w-full px-2 py-1.5 border rounded text-sm" />
          </label>
          <label className="block">
            <span className="text-xs text-gray-500">Link ID</span>
            <input value={linkId} onChange={(e) => setLinkId(e.target.value)} placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" className="w-full px-2 py-1.5 border rounded text-sm font-mono" />
          </label>
          <label className="block">
            <span className="text-xs text-gray-500">{link?.linked ? 'New secret (leave blank to keep the current one)' : 'Secret'}</span>
            <input type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="brpdsec_…" className="w-full px-2 py-1.5 border rounded text-sm font-mono" />
          </label>
          <div className="flex gap-2">
            <button disabled={busy} onClick={save} className="tap-target bg-orange text-white px-4 py-2 rounded text-sm font-medium disabled:opacity-50">Save</button>
            {link?.linked && <button disabled={busy} onClick={test} className="tap-target border border-navy text-navy px-4 py-2 rounded text-sm">Test connection</button>}
            {link?.linked && <button disabled={busy} onClick={unlink} className="tap-target text-red-600 px-2 py-2 text-sm ml-auto">Remove link</button>}
          </div>
          {msg && <p className="text-xs text-gray-700 bg-gray-50 border rounded px-2 py-1.5">{msg}</p>}
        </section>

        <section className="bg-white rounded-lg shadow-sm border border-gray-200 p-4 space-y-2 text-xs">
          <h2 className="font-semibold text-dark-grey text-sm">Waiting to send</h2>
          <p>{pending} message{pending === 1 ? '' : 's'} queued on this device for Virtual PD{pending ? ' (sent automatically when there is signal)' : ''}.</p>
          {dead.length > 0 && (
            <>
              <p className="text-red-700">{dead.length} could not be delivered:</p>
              <ul className="list-disc pl-5 text-gray-600">
                {dead.slice(0, 10).map((d) => <li key={d.id}>{d.kind} — {d.lastError}</li>)}
              </ul>
              <button onClick={async () => { await retryDead(); await load(); }} className="underline text-navy">Try again</button>
            </>
          )}
        </section>
      </main>
    </div>
  );
}
