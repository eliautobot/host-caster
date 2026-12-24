import type { Connections, TrackedItem } from '../types'
import type { ServerActionType } from './types'

export type TaskOp = 'complete' | 'reopen' | 'edit' | 'delete'
export interface TaskEdit { title?: string; due?: string | null }

export function taskPolicy(type: ServerActionType, c: Connections) {
  const [provider, op] = type.split('.')
  if (type === 'notion.add') return c.agent?.policy?.notion_add ?? 'auto'
  const name = provider === 'outlook' ? `outlook_${op}` : `${provider === 'task' ? 'google' : provider}_task_${op}`
  const chosen = c.agent?.policy?.[name]
  if (chosen === 'off') return 'off'
  return chosen === 'auto' && provider !== 'outlook' && !type.endsWith('.delete') ? 'auto' : 'ask'
}

export function isTaskChange(type: ServerActionType) {
  return type.startsWith('task.') || type.startsWith('todoist.') || type.startsWith('microsoft.') || (type.startsWith('notion.') && type !== 'notion.add')
}

export const linked = (i: TrackedItem) => !!(i.gtask || i.notionTask || i.connectedTask)

// Derive the provider and both IDs from a stored link, never the model's guesses.
export function linkedRequest(i: TrackedItem, op: TaskOp, edit: TaskEdit = {}): { type: ServerActionType; payload: Record<string, unknown> } {
  if ([i.gtask, i.notionTask, i.connectedTask].filter(Boolean).length !== 1) throw new Error('Choose one linked task first.')
  if (i.connectedTask) {
    const { provider, accountId, listId, taskId, title, recurring } = i.connectedTask
    return { type: `${provider}.${op}`, payload: { accountId, listId, taskId, title,
      ...(op === 'edit' ? { newTitle: edit.title, due: edit.due } : {}),
      ...(provider === 'todoist' && recurring && op === 'complete' ? { expectedDue: i.due } : {}) } }
  }
  if (i.gtask && !i.notionTask) {
    const { listId, taskId, title } = i.gtask
    return { type: `task.${op}`, payload: { listId, taskId, ...(op === 'edit' ? { ...edit, expectedTitle: title ?? i.what } : { title: title ?? i.what }) } }
  }
  if (i.notionTask && !i.gtask) {
    const { parentId, taskId, title } = i.notionTask
    return { type: `notion.${op}`, payload: { parentId, taskId, title, ...(op === 'edit' ? { newTitle: edit.title, due: edit.due } : {}) } }
  }
  throw new Error('Choose one linked task first.')
}
