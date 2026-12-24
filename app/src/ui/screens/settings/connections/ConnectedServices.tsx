import { useEffect, useState } from 'react';
import { ListChecks, CalendarDays, SlidersHorizontal } from 'lucide-react';
import { connected, connectionError, PROVIDERS, SERVICES, serviceEvents, startConnection, type ConnectionStatus, type Permissions } from '@/core/api/connected';
import { api } from '@/core/api/client';
import { forgetServerStatus } from '@/core/agent/tools';
import { getSettings, kvDelete, saveSettings } from '@/core/db';
import { platform } from '@/core/native';
import type { TaskProvider, ServiceDefaults } from '@/core/types';
import { useSession } from '@/state/session';
import { useSettings } from '@/state/settings';
import { useRoute, navigate } from '@/state/router';
import { Button, Select, Toggle, toast } from '../../../components';
import { runAction } from '../../../actions';
import { Actions, ConfirmSheet, Hint, SectionCard, useLoad, errorText } from '../account/parts';

const title = (p: TaskProvider) => p === 'microsoft' ? 'Microsoft To Do & Outlook' : SERVICES[p];

// Serialize settings merges (two independently loading OAuth cards on a cold start).
let merging = Promise.resolve();
function reflect(p: TaskProvider, s: ConnectionStatus, uid: string) {
  const work = merging.then(async () => {
    if (api.session?.user.id !== uid) return;
    const { connections: c } = await getSettings();
    const tasks = s.connected && s.tasks ? s.accountId : undefined;
    const outlook = p === 'microsoft' ? s.connected && s.calendar ? s.accountId : undefined : c.calendar?.outlook;
    if (tasks === c.connectedTasks?.[p] && outlook === c.calendar?.outlook) return;
    if (api.session?.user.id !== uid) return;
    const next = { ...c, connectedTasks: { ...c.connectedTasks, [p]: tasks } };
    if (p === 'microsoft') {
      next.calendar = { google: false, icsUrls: [], ...c.calendar, outlook };
      if (c.calendar?.outlook) await kvDelete(`calendar:outlook:${c.calendar.outlook}`);
    }
    await saveSettings({ connections: next });
    if (api.session?.user.id !== uid) return;
    const { allItems, removeItems } = await import('@/core/tracker/store');
    const old = (await allItems()).filter((i) => i.connectedTask?.provider === p && i.connectedTask.accountId !== tasks);
    if (old.length) await removeItems(old.map((i) => i.id));
    if (tasks) void import('@/core/tracker/sync').then((m) => m.syncConnectedTasks(Date.now(), true, p))
      .catch(() => toast.error('Connected, but tasks did not load', 'Open Your list to retry.'));
  });
  merging = work.catch(() => undefined);
  return work;
}

function Service({ p, uid }: { p: TaskProvider; uid: string }) {
  const state = useLoad(() => connected.status(p), [uid, p]);
  const s = state.data;
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const result = useRoute((r) => r.query[p]);
  const name = title(p);
  const change = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try { await runAction(fn); } finally { setBusy(false); }
  };
  useEffect(() => serviceEvents.on('change', (who) => { if (who === p) state.reload(); }), [p, state.reload]);
  useEffect(() => {
    if (!result) return;
    forgetServerStatus();
    serviceEvents.emit('change', p);
    if (result !== 'connected') toast.error(`${name} connection not updated`, connectionError(p, result));
    navigate(`/settings/connections?show=${p}`);
  }, [result, p, name]);
  useEffect(() => {
    if (s && !state.loading) void reflect(p, s, uid).catch(() => toast.error('Could not refresh your connected data'));
  }, [s, p, uid, state.loading]);
  const toggle = (key: keyof Permissions, enabled: boolean) => void change(async () => {
    if (!s) return;
    if (enabled && !s.grants?.[key]) {
      const { tasks, calendar, writeTasks, writeCalendar } = s;
      await startConnection(p, { tasks, calendar, writeTasks, writeCalendar, [key]: true });
      return;
    }
    const updated = await connected.settings(p, { [key]: enabled });
    forgetServerStatus();
    serviceEvents.emit('change', p);
    await reflect(p, updated, uid);
  });
  const disabled = busy || state.loading;
  const taskLabel = SERVICES[p];
  return (
    <SectionCard id={p} icon={p === 'microsoft' ? CalendarDays : ListChecks} title={name}
      status={state.error ? 'Connection status unavailable' : !s ? 'Checking…' : s.connected ? 'Connected' : s.configured ? 'Not connected' : 'Not set up on this server'}>
      {state.error ? <><Hint>{errorText(state.error)}</Hint><Button size="sm" onClick={state.reload}>Retry</Button></> : s?.configured && (
        <>
          <p className="aw-acct-desc">{p === 'microsoft'
            ? 'Turn on Read to sign in with your own Microsoft account. To Do and Outlook use the same account. Your hosts cannot read Outlook mail through this connection.'
            : 'Turn on Read to sign in with your own Todoist account.'} Turn on Manage separately to allow changes. Your hosts ask first by default.</p>
          {p === 'microsoft' && !s.connected && <Hint>Work or school accounts may need administrator approval.</Hint>}
          <Toggle label={`Read ${taskLabel} tasks`} description="Bring tasks into Your list. Turning this off removes the linked copies here, not the originals." checked={!!s.tasks} disabled={disabled} onChange={(v) => toggle('tasks', v)} />
          {s.tasks && <Toggle label={`Manage ${taskLabel} tasks`} description="Create, complete, reopen, rename, reschedule and delete personal tasks. Deleting always asks." checked={!!s.writeTasks} disabled={disabled} onChange={(v) => toggle('writeTasks', v)} />}
          {p === 'microsoft' && <>
            <Toggle label="Read Outlook Calendar" description="Let hosts see upcoming appointments, including their locations." checked={!!s.calendar} disabled={disabled} onChange={(v) => toggle('calendar', v)} />
            {s.calendar && <Toggle label="Manage Outlook appointments" description="Create, move, rename or delete timed personal appointments. No invitations or recurring meetings." checked={!!s.writeCalendar} disabled={disabled} onChange={(v) => toggle('writeCalendar', v)} />}
          </>}
          {s.connected && <>
            <Actions><Button size="sm" disabled={disabled} onClick={() => setConfirm(true)}>Disconnect {name}</Button></Actions>
            <ConfirmSheet open={confirm} onClose={() => setConfirm(false)} title={`Disconnect ${name}?`} description="Host-Caster will forget its access. Your original tasks and appointments will stay where they are." confirmLabel="Disconnect" danger onConfirm={() => change(async () => {
              await connected.disconnect(p);
              forgetServerStatus();
              serviceEvents.emit('change', p);
              setConfirm(false);
            })} />
          </>}
        </>
      )}
    </SectionCard>
  );
}

function Defaults() {
  const c = useSettings((s) => s.settings.connections);
  const choose = (key: keyof ServiceDefaults, value: string) => void runAction(async () => {
    const { connections } = await getSettings();
    await saveSettings({ connections: { ...connections, defaults: { ...connections.defaults, [key]: value || undefined } } });
  });
  return (
    <SectionCard icon={SlidersHorizontal} title="Default services" status="For new tasks, appointments and directions">
      <Hint>Naming a service overrides the default. Existing tasks always stay with their original service. Choosing a default does not grant access.</Hint>
      <label className="aw-acct-row"><span className="aw-acct-row__text">New tasks</span>
        <Select aria-label="Default task service" value={c.defaults?.tasks ?? ''} onChange={(v) => choose('tasks', v)}
          options={[{ value: '', label: 'No preference' }, { value: 'local', label: 'Host-Caster only' }, { value: 'google', label: 'Google Tasks' },
            { value: 'todoist', label: 'Todoist' }, { value: 'microsoft', label: 'Microsoft To Do' }, { value: 'notion', label: 'Notion' }]} />
      </label>
      <label className="aw-acct-row"><span className="aw-acct-row__text">Appointments</span>
        <Select aria-label="Default calendar" value={c.defaults?.calendar ?? 'google'} onChange={(v) => choose('calendar', v)}
          options={[{ value: 'google', label: 'Google Calendar' }, { value: 'outlook', label: 'Outlook' }]} />
      </label>
      {platform === 'android' && <label className="aw-acct-row"><span className="aw-acct-row__text">Directions</span>
        <Select aria-label="Default navigation" value={c.defaults?.navigation ?? 'maps'} onChange={(v) => choose('navigation', v)}
          options={[{ value: 'maps', label: 'Google Maps' }, { value: 'waze', label: 'Waze' }]} />
      </label>}
    </SectionCard>
  );
}

export function ConnectedServices() {
  const uid = useSession((s) => s.session?.user.id);
  return <>{(uid || platform === 'android') && <Defaults />}{uid && PROVIDERS.map((p) => <Service key={`${uid}:${p}`} p={p} uid={uid} />)}</>;
}
