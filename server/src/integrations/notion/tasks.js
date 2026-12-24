// Only real to-do blocks and rows with an unambiguous completion field are tasks.
// Never treat a sentence from a page summary as an address for a write.
import { isStamp, plain, titleOf } from './text.js';

const DONE = /^(done|complete|completed|finished|closed)$/i;
const single = (entries) => entries.length === 1 ? entries[0] : undefined;
const dateOnly = (date) => !date || (/^\d{4}-\d{2}-\d{2}$/.test(date.start) && !date.end && !date.time_zone);
export const dateMention = (t) => t?.type === 'mention' && t.mention?.type === 'date';

export function taskFields(obj, row) {
  if (!row) {
    if (obj?.type !== 'to_do' || typeof obj.to_do?.checked !== 'boolean') return;
    const rich = obj.to_do.rich_text ?? [];
    const dates = rich.filter(dateMention);
    const title = plain(rich.filter((t) => !dateMention(t) && !isStamp(t)));
    return { title, done: obj.to_do.checked, date: dates[0]?.mention.date, rich,
      canDate: dates.length <= 1 && dateOnly(dates[0]?.mention.date) };
  }
  const props = Object.entries(obj.properties ?? {});
  const state = single(props.filter(([k, p]) => p.type === 'status' || (p.type === 'checkbox' && DONE.test(k))));
  const name = single(props.filter(([, p]) => p.type === 'title'));
  if (!state || !name) return;
  const due = single(props.filter(([k, p]) => p.type === 'date' && /^(due( date| day)?|deadline|date)$/i.test(k)));
  const value = state[1];
  return { title: titleOf(obj), name: name[0], rich: name[1].title, state,
    done: value.type === 'checkbox' ? value.checkbox : DONE.test(value.status?.name ?? ''),
    date: due?.[1].date, dateKey: due?.[0], canDate: !!due && dateOnly(due[1].date) };
}

export function taskView(obj, row) {
  if (!obj?.id || obj.in_trash || obj.archived) return;
  const f = taskFields(obj, row);
  if (!f?.title || f.title.length > 300 || typeof f.done !== 'boolean') return;
  return { taskId: obj.id, title: f.title, done: f.done, due: f.date?.start?.slice(0, 10), canDate: f.canDate };
}

// Preserve Host-Caster's gray attribution, date mentions and ordinary text formatting.
// Never flatten mentions/links, overwrite a range, or discard a reminder or nested content.
export function taskEdit(obj, row, p, invalid) {
  const f = taskFields(obj, row);
  const props = Object.create(null);
  if (p.due !== undefined && !f.canDate) throw invalid('due', 'Choose a task with one simple due date, not a time or range');
  if (row && p.due !== undefined) props[f.dateKey] = { date: p.due ? { start: p.due } : null };
  if (!row || p.newTitle) {
    const rich = f.rich;
    if (!rich || rich.length > 95 || rich.some((t) => !(t.type === 'text' && !t.text?.link && !t.href) && !(dateMention(t) && f.canDate))) {
      throw invalid('title', 'Edit this formatted task directly in Notion to keep its links and mentions');
    }
    const parts = rich.filter((t) => !isStamp(t) && !dateMention(t));
    if (p.newTitle && parts.filter((t) => plain([t])).length !== 1) throw invalid('newTitle', 'Rename this formatted task directly in Notion');
    const text = (t) => ({ type: 'text', text: { content: t.text?.content ?? t.plain_text }, ...(t.annotations ? { annotations: t.annotations } : {}) });
    const next = p.newTitle ? [{ ...text(parts.find((t) => plain([t]))), text: { content: p.newTitle } }] : parts.map(text);
    if (row) props[f.name] = { title: next };
    else {
      const day = p.due === undefined ? f.date?.start : p.due;
      if (day) {
        if (!/\s$/.test(next.at(-1)?.text?.content ?? '')) next.push({ type: 'text', text: { content: ' ' } });
        next.push({ type: 'mention', mention: { type: 'date', date: { start: day } } });
      }
      return { to_do: { rich_text: [...next, ...rich.filter(isStamp).map(text)] } };
    }
  }
  return { properties: props };
}
