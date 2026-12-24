// The fixed list of things the hosts can do (Rule 2: the AI proposes, the listener confirms, the APP acts).
// Level 1 = the listener's own space, no confirmation (only from their own words): Your list, app reminders.
// Level 2 = asks first, only their accounts. Level 3 = asks first and reads back exactly, other people will see it.
// Anything else (payments, purchases, mail, sharing, inviting people, other people's events) does not exist here.

export type ServerActionType =
  | 'calendar.add'
  | 'calendar.update'
  | 'calendar.delete'
  | 'task.add'
  | 'task.complete'
  | 'task.edit'
  | 'task.delete'
  | 'task.move'
  | 'invite.respond'
  | 'notion.add'
  | 'task.reopen'
  | 'notion.complete'
  | 'notion.reopen'
  | 'notion.edit'
  | 'notion.delete'
  | 'microsoft.add'
  | 'microsoft.complete'
  | 'microsoft.reopen'
  | 'microsoft.edit'
  | 'microsoft.delete'
  | 'todoist.add'
  | 'todoist.complete'
  | 'todoist.reopen'
  | 'todoist.edit'
  | 'todoist.delete'
  | 'outlook.add'
  | 'outlook.update'
  | 'outlook.delete'
export type LocalActionType = 'list.add' | 'reminder.add'
export type ActionType = ServerActionType | LocalActionType

export const LEVEL: Record<ActionType, 1 | 2 | 3> = {
  'list.add': 1,
  'reminder.add': 1,
  'calendar.add': 2,
  // 3 when the event has guests (the server decides from Google's answer)
  'calendar.update': 2,
  'calendar.delete': 2,
  'task.add': 2,
  'task.complete': 2,
  'task.edit': 2,
  'task.delete': 2,
  'task.move': 2,
  'invite.respond': 3,
  'notion.add': 2,
  'task.reopen': 2,
  'notion.complete': 2,
  'notion.reopen': 2,
  'notion.edit': 2,
  'notion.delete': 2,
  'microsoft.add': 2,
  'microsoft.complete': 2,
  'microsoft.reopen': 2,
  'microsoft.edit': 2,
  'microsoft.delete': 2,
  'todoist.add': 2,
  'todoist.complete': 2,
  'todoist.reopen': 2,
  'todoist.edit': 2,
  'todoist.delete': 2,
  'outlook.add': 2,
  'outlook.update': 2,
  'outlook.delete': 2,
}

export const SERVER_TYPES = (Object.keys(LEVEL) as ActionType[]).filter((t): t is ServerActionType => t !== 'list.add' && t !== 'reminder.add')

export interface CalendarAddPayload {
  title: string
  allDay: boolean
  start: string
  end: string
  timeZone: string
  location?: string
  notes?: string
}
export interface TaskAddPayload {
  title: string
  notes?: string
  due?: string
  listId?: string
}
export interface TaskCompletePayload {
  listId: string
  taskId: string
  title: string
}
export interface TaskEditPayload {
  expectedTitle?: string
  listId: string
  taskId: string
  title?: string
  due?: string | null
  notes?: string
}
export type RsvpAnswer = 'accepted' | 'declined' | 'tentative'
export interface InviteRespondPayload {
  calendarId: string
  eventId: string
  response: RsvpAnswer
  note?: string
}

export type PayloadOf<T extends ServerActionType> = T extends 'calendar.add'
  ? CalendarAddPayload
  : T extends `${'microsoft' | 'todoist'}.${string}`
    ? { accountId: string; listId: string; title: string; taskId?: string; newTitle?: string; due?: string | null; expectedDue?: string }
  : T extends `outlook.${string}`
    ? { accountId: string; title: string; eventId?: string; start?: number; end?: number; timeZone?: string; newTitle?: string }
  : T extends 'task.add'
    ? TaskAddPayload
    : T extends 'notion.complete' | 'notion.reopen' | 'notion.delete' | 'notion.edit'
      ? { parentId: string; taskId: string; title: string } & (T extends 'notion.edit' ? { newTitle?: string; due?: string | null } : {})
    : T extends 'task.complete' | 'task.reopen' | 'task.delete'
      ? TaskCompletePayload
      : T extends 'task.edit'
        ? TaskEditPayload
        : InviteRespondPayload

export type ActionOrigin = 'call-in' | 'call' | 'chat' | 'ai-app' | 'app'
/** who confirmed: the listener's yes (call-in, call, chat), a tap, or their "allowed without asking" (auto, level 2) */
export type ConfirmVia = 'call-in' | 'call' | 'chat' | 'tap' | 'auto'
export type ActionStatus = 'proposed' | 'confirmed' | 'executing' | 'done' | 'failed' | 'cancelled' | 'expired' | 'undone' | 'undo_failed'

/** What the server keeps and returns (see .work/ag4-spec.md). */
export interface ActionRecord {
  id: string
  type: ServerActionType
  level: 1 | 2 | 3
  origin: ActionOrigin
  status: ActionStatus
  /** exactly what will happen, in plain words (the card and the read-back) */
  summary: string
  /** level 3: who will see it ("Dana Reyes, the organizer, will see your answer") */
  others?: string
  payload: Record<string, unknown>
  payloadHash: string
  createdAt: number
  expiresAt: number
  confirmedAt?: number
  confirmedVia?: ConfirmVia
  executedAt?: number
  result?: { recurring?: boolean; nextDue?: string; link?: string; eventId?: string; taskId?: string; listId?: string; pageTitle?: string; parentId?: string }
  error?: { code: string; message: string }
  undoable: boolean
  undoneAt?: number
}

export interface ActionsStatus {
  calendarWrite: boolean
  tasks: boolean
  caps?: { perDay: number; proposalsPerDay: number }
  used?: number
}
