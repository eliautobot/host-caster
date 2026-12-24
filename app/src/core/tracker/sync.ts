// Keeps Your list up to date from what the radio already reads (after each break is prepared, in the background):
// events, mail, Notion pages and the research desk's dossiers (extract.ts), later mail that suggests an item is done,
// and the listener's Google Tasks (two-way: done there = done here; writes follow the listener’s service permissions).
import { connected, PROVIDERS, SERVICES, type TaskSnapshot } from '../api/connected'
import type { TaskProvider } from '../types'
import { api } from '../api/client'
import { db } from '../db/db'
import { similarity } from '../memory/text'
import { kvGet, kvSet } from '../db/kv'
import { getSettings } from '../db'
import { latestDossiers } from '../agent/research'
import { notionSnapshot } from '../context/notion'
import type { NotionTaskSource } from '../api/notion'
import { caution, speakable } from './safety'
import { trackerApi, type GoogleTask } from './api'
import type { ContextPacket, TrackedItem } from '../types'
import { doneEvidence, extractItems } from './extract'
import { addItem, allItems, openItems, updateItem } from './store'
import { subscribedPrepIds } from './owned'

const KNOWN_KEY = 'tracker:known-senders'
const KNOWN_TTL = 7 * 24 * 3600_000
const TASKS_KEY = 'tracker:gtasks-at'
const TASKS_EVERY_MS = 10 * 60_000

function tz(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone
  } catch {
    return 'UTC'
  }
}

/** sender -> the listener emailed them before (Gmail sent mail), cached a week. Unknown = treated as new. */
export async function knownSenders(addresses: string[], now = Date.now()): Promise<Record<string, boolean>> {
  const cache = (await kvGet<Record<string, { known: boolean; at: number }>>(KNOWN_KEY))?.value ?? {}
  const want = [...new Set(addresses.map((a) => a.toLowerCase()).filter(Boolean))]
  const missing = want.filter((a) => !cache[a] || now - cache[a].at > KNOWN_TTL)
  if (missing.length && api.available && api.signedIn) {
    try {
      const { known } = await trackerApi.knownSenders(missing.slice(0, 40))
      for (const [a, k] of Object.entries(known)) cache[a] = { known: k, at: now }
      const trimmed = Object.fromEntries(Object.entries(cache).sort((a, b) => b[1].at - a[1].at).slice(0, 500))
      await kvSet(KNOWN_KEY, trimmed)
    } catch {
      /* unknown stays unknown: flagged as new, the safe side */
    }
  }
  return Object.fromEntries(want.filter((a) => cache[a]).map((a) => [a, cache[a].known]))
}

let running: Promise<unknown> | undefined

/** Items from this break's packet (events, mail), Notion and dossiers; done suggestions; Google Tasks. */
export function trackFromPacket(packet: Pick<ContextPacket, 'calendar' | 'email'>, now = Date.now()): Promise<{ added: number; merged: number }> {
  const run = (running ?? Promise.resolve()).then(() => track(packet, now)).catch(() => ({ added: 0, merged: 0 }))
  running = run
  return run
}

async function track(packet: Pick<ContextPacket, 'calendar' | 'email'>, now: number): Promise<{ added: number; merged: number }> {
  const settings = await getSettings()
  const t = settings.connections.tracker
  if (t?.enabled === false) return { added: 0, merged: 0 }
  const calendar = packet.calendar ?? []
  const email = packet.email ?? []
  const dossiers = await latestDossiers([...calendar.map((e) => `calendar:${e.id}`), ...email.map((m) => `email:${m.id}`)]).catch(() => new Map())
  const snapshot = t?.fromNotion !== false && settings.connections.notion?.connected ? await notionSnapshot(now).catch(() => undefined) : undefined
  // Only old servers have to fall back to extracting text. A sentence is never a writable task.
  const notion = snapshot?.taskSources ? [] : snapshot?.notes ?? []
  if (snapshot?.taskSources) await applyNotionTasks(snapshot.taskSources, now)
  const known = await knownSenders(email.map((m) => m.address ?? '').filter(Boolean), now)
  const drafts = extractItems({
    calendar,
    email,
    notion,
    dossiers,
    known,
    now,
    tz: tz(),
    from: { mail: t?.fromMail !== false, events: t?.fromEvents !== false, notion: t?.fromNotion !== false },
  })
  let added = 0
  let merged = 0
  for (const d of drafts) {
    const r = await addItem(d, now).catch(() => undefined)
    if (r?.op === 'added') added++
    if (r?.op === 'merged') merged++
  }
  for (const ev of doneEvidence(email, await openItems(now))) await updateItem(ev.itemId, { suggestDone: { why: ev.why, at: now } }, now)
  for (const id of subscribedPrepIds(await openItems(now), calendar)) await updateItem(id, { status: 'dismissed' }, now)
  await linkPlans(now).catch(() => undefined)
  await Promise.allSettled([syncGoogleTasks(now), syncConnectedTasks(now)])
  return { added, merged }
}

/** Memory Plans cards link to the items they are about (read only on the memory side). */
export async function linkPlans(now = Date.now()): Promise<number> {
  const plans = (await db.memories.toArray()).filter((c) => c.kind === 'plans' && (!c.expiresAt || c.expiresAt > now))
  if (!plans.length) return 0
  let linked = 0
  for (const i of await openItems(now)) {
    if (i.memoryId || i.flags?.careful) continue
    const best = plans.map((c) => ({ c, sim: similarity(c.text, i.what) })).sort((a, b) => b.sim - a.sim)[0]
    if (best && best.sim >= 0.35) {
      await updateItem(i.id, { memoryId: best.c.id }, now)
      linked++
    }
  }
  return linked
}

/** Reads the listener's open Google tasks into Your list (the chosen lists; none chosen = all). */
export async function syncGoogleTasks(now = Date.now(), force = false): Promise<{ added: number; closed: number } | undefined> {
  const settings = await getSettings()
  if (!settings.connections.actions?.tasks || !api.available || !api.signedIn) return undefined
  const last = (await kvGet<number>(TASKS_KEY))?.value ?? 0
  if (!force && now - last < TASKS_EVERY_MS) return undefined
  const st = await trackerApi.status().catch(() => undefined)
  if (st && !st.tasks) return undefined
  const { lists, tasks, partialLists } = await trackerApi.tasks()
  // Older servers did not declare truncation. Never infer removals from those snapshots.
  const result = await applyGoogleTasks(tasks, lists, settings.connections.actions.taskLists, now, partialLists ?? lists.map((l) => l.id))
  await kvSet(TASKS_KEY, now)
  return result
}

// Only apply real records, never close on a failed or partial fetch. Preserve
// explicit local dismissals and snoozes. An open task at source overrides an
// old local-only completion. A verified remote change wins over in-flight reads.
async function reconcile(item: TrackedItem, done: boolean, patch: Partial<TrackedItem>, now: number) {
  if (item.updatedAt > now || (item.status === 'dismissed' && !item.removedAtSource)) return
  if (done && item.status !== 'done') Object.assign(patch, { status: 'done', doneAt: now, doneBy: item.connectedTask?.provider ?? (item.gtask ? 'google' : 'notion'), suggestDone: undefined, snoozedUntil: undefined, removedAtSource: undefined })
  if (!done && (item.status === 'done' || item.removedAtSource)) Object.assign(patch, { status: 'open', doneAt: undefined, doneBy: undefined, removedAtSource: undefined })
  if (Object.entries(patch).some(([key, value]) => JSON.stringify(item[key as keyof TrackedItem]) !== JSON.stringify(value))) await updateItem(item.id, patch, now)
}

async function gone(item: TrackedItem, now: number) {
  if (item.updatedAt <= now && item.status !== 'dismissed' && item.status !== 'done') {
    await updateItem(item.id, { status: 'dismissed', removedAtSource: true }, now)
  }
}

export async function applyNotionTasks(sources: NotionTaskSource[], now = Date.now()) {
  const items = await allItems()
  for (const s of sources) {
    const linked = items.filter((i) => i.notionTask?.parentId === s.parentId)
    const seen = new Set(s.tasks.map((t) => t.taskId))
    for (const t of s.tasks) {
      const what = speakable(t.title, 160)
      const c = caution(t.title)
      if (!what || c.instructs) continue
      const notionTask = { taskId: t.taskId, parentId: s.parentId, title: t.title, canDate: t.canDate }
      const source = { type: 'notion' as const, id: s.parentId, label: `Notion: ${speakable(s.title, 50)}` }
      const fields = { what, source, notionTask, due: t.due, dueAllDay: t.due ? true : undefined, flags: c.careful ? { careful: true, why: c.why } : undefined }
      const mine = linked.find((i) => i.notionTask?.taskId === t.taskId)
      // Migrate an old summary only on a unique exact match within its original page.
      const legacy = !mine && s.complete && s.tasks.filter((x) => x.title === t.title).length === 1
        ? items.find((i) => i.source.type === 'notion' && !i.notionTask && !i.gtask && i.source.id === s.parentId && i.what === t.title) : undefined
      if (mine || legacy) await reconcile((mine ?? legacy)!, t.done, fields, now)
      else if (!t.done) await addItem({ ...fields, kind: t.due ? 'deadline' : 'todo' }, now)
    }
    if (s.complete) for (const i of linked) if (!seen.has(i.notionTask!.taskId)) await gone(i, now)
  }
}

export async function syncNotionTasks(now = Date.now()) {
  const c = (await getSettings()).connections
  if (!c.notion?.connected || c.tracker?.enabled === false || c.tracker?.fromNotion === false || !api.available || !api.signedIn) return
  const { taskSources } = await notionSnapshot(now, { fresh: true })
  if (taskSources) await applyNotionTasks(taskSources, now)
}

export async function applyGoogleTasks(
  tasks: GoogleTask[],
  lists: { id: string; title: string }[],
  chosen: string[] | undefined,
  now = Date.now(),
  partialLists: string[] = [],
): Promise<{ added: number; closed: number }> {
  const use = new Set(chosen?.length ? chosen : lists.map((l) => l.id))
  const titleOf = new Map(lists.map((l) => [l.id, l.title]))
  const items = await allItems()
  const key = (listId: string, id: string) => JSON.stringify([listId, id])
  const byTask = new Map(items.filter((i) => i.gtask).map((i) => [key(i.gtask!.listId, i.gtask!.taskId), i]))
  let added = 0
  let closed = 0
  for (const t of tasks) {
    if (!use.has(t.listId)) continue
    const mine = byTask.get(key(t.listId, t.id))
    const due = t.due?.slice(0, 10)
    const complete = t.status === 'completed'
    const gtask = { listId: t.listId, taskId: t.id, title: t.title }
    const source = { type: 'gtask' as const, id: t.id, link: t.link, label: `Google Tasks: ${titleOf.get(t.listId) ?? t.listTitle ?? 'My Tasks'}` }
    const fields = { what: speakable(t.title, 160), due, dueAllDay: due ? true : undefined, gtask }
    if (!mine && !complete) {
      const r = await addItem({ ...fields, kind: due ? 'deadline' : 'todo', source }, now)
      if (r.op === 'added') added++
    } else if (mine) {
      if (complete && mine.status !== 'done' && mine.status !== 'dismissed') closed++
      await reconcile(mine, complete, { ...fields, ...(mine.source.type === 'gtask' ? { source } : {}) }, now)
    }
  }
  const seen = new Set(tasks.map((t) => key(t.listId, t.id)))
  const whole = new Set(lists.map((l) => l.id).filter((id) => use.has(id) && !partialLists.includes(id)))
  for (const i of items) if (i.gtask && whole.has(i.gtask.listId) && !seen.has(key(i.gtask.listId, i.gtask.taskId))) await gone(i, now)
  return { added, closed }
}


export async function applyConnectedTasks(provider: TaskProvider, snapshot: TaskSnapshot, now = Date.now()) {
  const { accountId, lists, tasks, partialLists } = snapshot
  const rows = (await allItems()).filter((i) => i.connectedTask?.provider === provider && i.connectedTask.accountId === accountId)
  const key = (list: string, id: string) => JSON.stringify([list, id])
  const byId = new Map(rows.map((i) => [key(i.connectedTask!.listId, i.connectedTask!.taskId), i]))
  const titles = new Map(lists.map((l) => [l.id, l.title]))
  const readOnly = new Set(lists.filter((l) => l.editable === false).map((l) => l.id))
  const present = new Set<string>()
  for (const t of tasks) {
    const id = key(t.listId, t.id)
    if (!titles.has(t.listId) || present.has(id)) continue
    present.add(id)
    const what = speakable(t.title, 160)
    const c = caution(t.title)
    if (!what || c.instructs) continue
    const existing = byId.get(id)
    const fields = {
      what, due: t.due, dueAllDay: t.due ? true : undefined,
      flags: c.careful ? { careful: true, why: c.why } : undefined,
      connectedTask: { provider, accountId, listId: t.listId, taskId: t.id, title: t.title, recurring: t.recurring, canDate: t.canDate,
        partial: !!snapshot.partial || !!partialLists?.length, readOnly: readOnly.has(t.listId) },
      source: { type: provider, id: t.id, label: `${SERVICES[provider]}: ${speakable(titles.get(t.listId)!, 50)}`, link: t.link },
    }
    if (existing) await reconcile(existing, t.status === 'completed', fields, now)
    else if (t.status === 'needsAction') await addItem({ ...fields, kind: t.due ? 'deadline' : 'todo' }, now)
  }
  for (const [id, row] of byId) {
    const listId = row.connectedTask!.listId
    if (!snapshot.partial && titles.has(listId) && Array.isArray(partialLists) && !partialLists.includes(listId) && !present.has(id)) await gone(row, now)
  }
}

export async function syncConnectedTasks(now = Date.now(), force = false, only?: TaskProvider) {
  if (!api.signedIn || !api.available) return
  const c = (await getSettings()).connections
  if (c.tracker?.enabled === false) return
  const account = api.session?.user?.id
  const read = async (p: TaskProvider) => {
    const expected = c.connectedTasks?.[p]
    if (!expected) return
    const k = `tracker:${p}:${expected}`
    if (!force && now - ((await kvGet<number>(k))?.value ?? 0) < TASKS_EVERY_MS) return
    const snapshot = await connected.tasks(p)
    const current = (await getSettings()).connections
    if (api.session?.user?.id !== account || snapshot.accountId !== expected || current.connectedTasks?.[p] !== expected || current.tracker?.enabled === false) return
    await applyConnectedTasks(p, snapshot, now)
    await kvSet(k, now)
  }
  if (only) return read(only)
  await Promise.allSettled(PROVIDERS.map(read))
}
