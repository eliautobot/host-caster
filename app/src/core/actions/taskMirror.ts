// An action can be approved on another device. Re-find its mirror by provider
// identity, not by title or an action->item mapping local to one device.
import { kvDelete } from '../db/kv'
import { NOTION_CONTEXT_KEY } from '../context/notion'
import { forgetGoogleTasks } from '../agent/kit/sources/gtasks'
import { allItems, markDone, reopen, updateItem } from '../tracker/store'
import { clearListAsk, lastListAsk } from '../tracker/brief'
import type { ActionRecord } from './types'

export async function refreshTaskSource(a: ActionRecord) {
  const sync = await import('../tracker/sync')
  if (a.type.startsWith('todoist.')) return sync.syncConnectedTasks(Date.now(), true, 'todoist')
  if (a.type.startsWith('microsoft.')) return sync.syncConnectedTasks(Date.now(), true, 'microsoft')
  const notion = a.type.startsWith('notion.')
  if (notion) await kvDelete(NOTION_CONTEXT_KEY)
  else forgetGoogleTasks()
  if (notion) await sync.syncNotionTasks()
  else await sync.syncGoogleTasks(Date.now(), true)
}

export async function mirrorTask(a: ActionRecord) {
  if (a.status !== 'done') return
  const p = a.payload
  const provider = a.type.startsWith('todoist.') ? 'todoist' : a.type.startsWith('microsoft.') ? 'microsoft' : undefined
  if (provider) {
    const item = (await allItems()).find(({ connectedTask: t }) => t?.provider === provider &&
      t.accountId === p.accountId && t.listId === p.listId && t.taskId === p.taskId)
    if (item) {
      if ((await lastListAsk())?.itemId === item.id) await clearListAsk()
      const op = a.type.split('.')[1]
      if (op === 'complete' && !a.result?.recurring) await markDone(item.id, provider)
      if (op === 'complete' && a.result?.recurring && a.result.nextDue) await updateItem(item.id, { due: a.result.nextDue, suggestDone: undefined })
      if (op === 'reopen') await reopen(item.id)
      if (op === 'delete') await updateItem(item.id, { status: 'dismissed', removedAtSource: true })
      if (op === 'edit') await updateItem(item.id, {
        ...(typeof p.newTitle === 'string' ? { what: p.newTitle, connectedTask: { ...item.connectedTask!, title: p.newTitle } } : {}),
        ...(p.due !== undefined ? { due: typeof p.due === 'string' ? p.due : undefined, dueAllDay: p.due ? true : undefined } : {}),
      })
    }
    if (!item || a.result?.recurring) await refreshTaskSource(a)
    return
  }
  const notion = a.type.startsWith('notion.')
  if (notion) await kvDelete(NOTION_CONTEXT_KEY)
  else forgetGoogleTasks()
  if (a.type.endsWith('.add')) {
    if (!notion || p.kind === 'todo') void refreshTaskSource(a).catch(() => undefined)
    return
  }
  const item = (await allItems()).find((i) => notion
    ? i.notionTask && i.notionTask.taskId === p.taskId && i.notionTask.parentId === p.parentId
    : i.gtask && i.gtask.taskId === p.taskId && i.gtask.listId === p.listId)
  if (!item) return
  if ((await lastListAsk())?.itemId === item.id) await clearListAsk()
  const op = a.type.split('.')[1]
  if (op === 'complete') await markDone(item.id, notion ? 'notion' : 'google')
  if (op === 'reopen') await reopen(item.id)
  if (op === 'delete') await updateItem(item.id, { status: 'dismissed', removedAtSource: true })
  if (op === 'move' && item.gtask && a.result?.listId && a.result.taskId) {
    await updateItem(item.id, { gtask: { ...item.gtask, taskId: a.result.taskId, listId: a.result.listId } })
    void refreshTaskSource(a).catch(() => undefined)
  }
  if (op === 'edit') {
    const title = notion ? p.newTitle : p.title
    await updateItem(item.id, {
      ...(typeof title === 'string' ? { what: title, ...(item.gtask ? { gtask: { ...item.gtask, title } } :
        item.notionTask ? { notionTask: { ...item.notionTask, title } } : {}) } : {}),
      ...(p.due !== undefined ? { due: typeof p.due === 'string' ? p.due : undefined, dueAllDay: p.due ? true : undefined, remindAt: undefined } : {}),
    })
  }
}
