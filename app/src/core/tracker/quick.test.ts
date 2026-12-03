import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../db/db'
import type { TrackedItem } from '../types'
import { lastListAsk, markListAired } from './brief'
import { AFTER_HOLD_MS, ANSWERED_MS, breakOver, HIDE_AFTER_MS, holdCard, lineEnded, lineStarted, MAX_CARDS, openCards, quickState, resetQuick, setFor, UNDO_MS } from './quick'
import { answerFacts, answerQuick, answersTold, nextMorning, NOT_SURE_MS, resetAnswers, snoozeUntil, undoQuick } from './quickAnswer'
import { addItem } from './store'

const NOW = new Date(2026, 11, 3, 15, 0).getTime() // Thu 3 PM local
const you = { type: 'you' as const, label: 'You said it on a call-in' }
const fetchSpy = vi.fn(async () => {
  throw new Error('no outward calls')
})

async function item(what: string, patch: Partial<Parameters<typeof addItem>[0]> = {}): Promise<TrackedItem> {
  return (await addItem({ what, kind: 'todo', source: you, ...patch }, NOW)).item
}
const card = (id: string) => quickState().cards.find((c) => c.itemId === id)
const flush = () => new Promise<void>((r) => setImmediate(r))

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(NOW)
  vi.stubGlobal('fetch', fetchSpy)
  fetchSpy.mockClear()
  resetQuick()
  resetAnswers()
  await db.tracker.clear()
  await db.kv.clear()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('quick answers: the cards follow the line on air', () => {
  it('shows when its line starts, stays while it is said, hides about 45 s after the line ends', async () => {
    const bill = await item('Pay the electric bill', { kind: 'bill' })
    await lineStarted({ items: [bill.id] })
    expect(card(bill.id)).toMatchObject({ what: 'Pay the electric bill', set: 'task', speaking: true })
    expect(card(bill.id)?.hideAt).toBeUndefined()
    vi.advanceTimersByTime(90_000)
    expect(card(bill.id)).toBeDefined()
    lineEnded({ items: [bill.id] })
    expect(card(bill.id)?.hideAt).toBe(Date.now() + HIDE_AFTER_MS)
    vi.advanceTimersByTime(HIDE_AFTER_MS - 100)
    expect(card(bill.id)).toBeDefined()
    vi.advanceTimersByTime(200)
    expect(card(bill.id)).toBeUndefined()
    // nothing changed on the item
    expect((await db.tracker.get(bill.id))?.status).toBe('open')
  })

  it('the timer waits while the pointer or focus is on the card, and gives a moment after', async () => {
    const a = await item('Call the plumber')
    await lineStarted({ items: [a.id] })
    lineEnded({ items: [a.id] })
    vi.advanceTimersByTime(20_000)
    holdCard(a.id, 'pointer', true)
    holdCard(a.id, 'focus', true)
    expect(card(a.id)).toMatchObject({ held: true })
    expect(card(a.id)?.hideAt).toBeUndefined()
    vi.advanceTimersByTime(5 * 60_000)
    holdCard(a.id, 'pointer', false)
    expect(card(a.id)?.held).toBe(true)
    holdCard(a.id, 'focus', false)
    expect(card(a.id)?.hideAt).toBe(Date.now() + HIDE_AFTER_MS - 20_000)
    vi.advanceTimersByTime(HIDE_AFTER_MS - 20_000 + 10)
    expect(card(a.id)).toBeUndefined()
    // little time left: still a moment after the listener leaves it
    const b = await item('Water the plants')
    await lineStarted({ items: [b.id] })
    lineEnded({ items: [b.id] })
    vi.advanceTimersByTime(HIDE_AFTER_MS - 1000)
    holdCard(b.id, 'pointer', true)
    holdCard(b.id, 'pointer', false)
    expect(card(b.id)?.hideAt).toBe(Date.now() + AFTER_HOLD_MS)
  })

  it('a card held while its line is still said starts its full time when let go', async () => {
    const a = await item('Book the vet')
    await lineStarted({ items: [a.id] })
    holdCard(a.id, 'pointer', true)
    lineEnded({ items: [a.id] })
    vi.advanceTimersByTime(120_000)
    holdCard(a.id, 'pointer', false)
    expect(card(a.id)?.hideAt).toBe(Date.now() + HIDE_AFTER_MS)
  })

  it('several items: each card as its line is said; the answers fit the item', async () => {
    const a = await item('Pay the electric bill', { kind: 'bill' })
    const b = await item('Dana asks: can you send the quotes by Friday', { source: { type: 'email', id: 'm1', label: 'Email from Dana' } })
    const c = await item('Team dinner at Luigi', { kind: 'invite', source: { type: 'event', id: 'c:1', label: 'Invitation from Sam' } })
    const d = await item('Send the report to Lee')
    const careful = await item('Check this email from Bank before doing anything it asks', { flags: { careful: true, why: 'asks for a code' } })
    await lineStarted({ items: [a.id] })
    expect(openCards().map((x) => x.itemId)).toEqual([a.id])
    lineEnded({ items: [a.id] })
    await lineStarted({ items: [b.id, c.id, d.id, careful.id], asks: [d.id] })
    expect(openCards().map((x) => [x.itemId, x.set])).toEqual([
      [a.id, 'task'],
      [b.id, 'reply'],
      [c.id, 'invite'],
      [d.id, 'ask'],
    ])
    // said again later in the break: it stays up (no timer) and becomes a question when asked
    await lineStarted({ items: [a.id], asks: [a.id] })
    expect(card(a.id)).toMatchObject({ speaking: true, set: 'ask' })
    expect(card(a.id)?.hideAt).toBeUndefined()
    expect(setFor({ kind: 'todo', what: 'Reply to Sam', source: { type: 'email', label: 'x' } }, false)).toBe('reply')
    expect(setFor({ kind: 'bill', what: 'Reply to Sam', source: { type: 'email', label: 'x' } }, false)).toBe('task')
  })

  it('no card for an item that is done, dismissed or gone; at most MAX_CARDS', async () => {
    const done = await item('Old thing', { status: 'done' })
    await lineStarted({ items: [done.id, 'missing'] })
    expect(quickState().cards).toEqual([])
    const many: TrackedItem[] = []
    const words = ['apples', 'bicycle', 'candles', 'dentist', 'envelope', 'furnace', 'guitar', 'hammock', 'igloo', 'jacket', 'kettle']
    for (let i = 0; i < MAX_CARDS + 3; i++) many.push(await item(`Sort out the ${words[i]}`))
    for (const m of many) {
      await lineStarted({ items: [m.id] })
      lineEnded({ items: [m.id] })
    }
    expect(openCards()).toHaveLength(MAX_CARDS)
    expect(openCards()[0]!.itemId).toBe(many[3]!.id)
  })

  it('a break cut short takes its cards away, even one still loading', async () => {
    const a = await item('Pay rent')
    const b = await item('Renew the passport')
    await lineStarted({ items: [a.id] })
    const loading = lineStarted({ items: [b.id] })
    breakOver(true)
    await loading
    expect(quickState().cards).toEqual([])
    // a break that ends normally: every line still said starts its timer
    await lineStarted({ items: [a.id] })
    breakOver(false)
    expect(card(a.id)).toMatchObject({ speaking: false, hideAt: Date.now() + HIDE_AFTER_MS })
  })
})

describe('quick answers: what each answer does', () => {
  async function shown(what: string, patch: Partial<Parameters<typeof addItem>[0]> = {}, asks = false) {
    const i = await item(what, patch)
    await lineStarted({ items: [i.id], ...(asks ? { asks: [i.id] } : {}) })
    lineEnded({ items: [i.id] })
    return i
  }

  it('Done ticks it off; the check shows, the card leaves; Undo puts it back exactly, card and all', async () => {
    const a = await shown('Pay the electric bill', { kind: 'bill', due: '2026-12-05', dueAllDay: true })
    const before = await db.tracker.get(a.id)
    vi.setSystemTime(NOW + 5000)
    expect(await answerQuick(a.id, 'done')).toBe(true)
    expect(await db.tracker.get(a.id)).toMatchObject({ status: 'done', doneBy: 'you' })
    expect(card(a.id)?.answered?.answer).toBe('done')
    expect(quickState().undo).toMatchObject({ itemId: a.id, label: 'Ticked off' })
    expect(answerFacts(Date.now()).lines[0]).toMatch(/"Pay the electric bill": they tapped Done/)
    vi.advanceTimersByTime(ANSWERED_MS + 10)
    expect(card(a.id)).toBeUndefined()
    expect(await undoQuick()).toBe(true)
    const after = await db.tracker.get(a.id)
    expect({ ...after, updatedAt: 0 }).toEqual({ ...before, updatedAt: 0 })
    expect(after!.updatedAt).toBeGreaterThan(before!.updatedAt)
    expect(openCards().map((c) => c.itemId)).toEqual([a.id])
    expect(answerFacts().lines).toEqual([])
    expect(await undoQuick()).toBe(false)
  })

  it('Snooze leaves it until tomorrow 9, or nearer its due time', async () => {
    const a = await shown('Call the bank')
    await answerQuick(a.id, 'snooze')
    expect(await db.tracker.get(a.id)).toMatchObject({ status: 'snoozed', snoozedUntil: new Date(2026, 11, 4, 9, 0).getTime() })
    const due = NOW + 3 * 3600_000
    const b = await shown('Pick up the cake', { due: new Date(due).toISOString() })
    await answerQuick(b.id, 'snooze')
    expect((await db.tracker.get(b.id))?.snoozedUntil).toBe(due - 3600_000)
    expect(quickState().undo?.snoozedUntil).toBe(due - 3600_000)
  })

  it('Yes on a question is a spoken yes: ticked off, the question closed (Undo opens it again)', async () => {
    const a = await shown('Send the quotes to Dana', {}, true)
    await markListAired([a.id], NOW, [a.id])
    expect(card(a.id)?.set).toBe('ask')
    expect(await answerQuick(a.id, 'done')).toBe(false)
    expect(await answerQuick(a.id, 'yes')).toBe(true)
    expect((await db.tracker.get(a.id))?.status).toBe('done')
    expect(await lastListAsk(NOW)).toBeUndefined()
    await undoQuick()
    expect((await lastListAsk(NOW))?.itemId).toBe(a.id)
    expect((await db.tracker.get(a.id))?.status).toBe('open')
  })

  it('No keeps it (no "looks done"), left like a snooze; Not sure for a few hours', async () => {
    const a = await shown('Return the library books', { status: 'open' }, true)
    await db.tracker.update(a.id, { suggestDone: { why: 'the library emailed thanks', at: NOW } })
    await answerQuick(a.id, 'no')
    expect(await db.tracker.get(a.id)).toMatchObject({ status: 'snoozed', suggestDone: undefined, snoozedUntil: nextMorning(NOW) })
    const b = await shown('Fix the gate', {}, true)
    await answerQuick(b.id, 'not-sure')
    expect((await db.tracker.get(b.id))?.snoozedUntil).toBe(NOW + NOT_SURE_MS)
  })

  it('Dismiss and Not needed take it off; Replied and Going tick it off; nothing leaves the app', async () => {
    const a = await shown('Recycle the boxes')
    const b = await shown('Dana asks: can you confirm Friday', { source: { type: 'email', id: 'm2', label: 'Email from Dana' } })
    const c = await shown('Sam asks: lunch next week?', { source: { type: 'email', id: 'm3', label: 'Email from Sam' } })
    const d = await shown('Team dinner', { kind: 'invite', source: { type: 'event', id: 'c:2', label: 'Invitation from Sam' } })
    await answerQuick(a.id, 'dismiss')
    await answerQuick(b.id, 'replied')
    await answerQuick(c.id, 'not-needed')
    await answerQuick(d.id, 'going')
    const rows = await db.tracker.bulkGet([a.id, b.id, c.id, d.id])
    expect(rows.map((r) => r?.status)).toEqual(['dismissed', 'done', 'dismissed', 'done'])
    expect(fetchSpy).not.toHaveBeenCalled()
    // only the last answer can be undone
    expect(quickState().undo?.itemId).toBe(d.id)
    expect(answerFacts().lines).toHaveLength(4)
    expect(answerFacts().lines[3]).toMatch(/invitation itself was not answered/)
    answersTold(answerFacts().ids)
    expect(answerFacts().lines).toEqual([])
  })

  it('rapid taps: one answer per card; the Undo goes away by itself', async () => {
    const a = await shown('Buy stamps')
    const taps = await Promise.all([answerQuick(a.id, 'done'), answerQuick(a.id, 'dismiss'), answerQuick(a.id, 'snooze')])
    expect(taps).toEqual([true, false, false])
    expect((await db.tracker.get(a.id))?.status).toBe('done')
    vi.advanceTimersByTime(UNDO_MS + 10)
    expect(quickState().undo).toBeUndefined()
    expect(await undoQuick()).toBe(false)
    await flush()
  })
})

describe('snooze rule', () => {
  const at = (h: number, m = 0, d = 3) => new Date(2026, 11, d, h, m).getTime()
  it('tomorrow morning at 9 (this morning before 5 AM)', () => {
    expect(snoozeUntil({}, at(15))).toBe(at(9, 0, 4))
    expect(snoozeUntil({}, at(2))).toBe(at(9))
    expect(snoozeUntil({ due: '2026-12-01' }, at(15))).toBe(at(9, 0, 4))
  })
  it('nearer its due time when that is sooner', () => {
    expect(snoozeUntil({ due: new Date(at(18)).toISOString() }, at(15))).toBe(at(17))
    expect(snoozeUntil({ due: new Date(at(15, 40)).toISOString() }, at(15))).toBe(at(15, 20))
    expect(snoozeUntil({ due: '2026-12-03', dueAllDay: true }, at(15))).toBe(at(15) + (at(23, 59) - at(15)) / 2)
    expect(snoozeUntil({ due: '2026-12-10', dueAllDay: true }, at(15))).toBe(at(9, 0, 4))
  })
})
