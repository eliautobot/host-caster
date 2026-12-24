// Notion as a context source: the pages and databases the listener chose ("Hosts can read") as short notes for the
// existing notes topic. Cached in kv (10 min) like every source, so the radio still has them offline.
import { api } from '../api/client';
import { notion, type NotionNote, type NotionTaskSource } from '../api/notion';
import { cached } from './cache';

export const NOTION_CONTEXT_KEY = 'notion:context';
const TTL_MS = 10 * 60_000;

/** One note line per page: what the hosts see in FACTS. */
export function notionNoteText(n: NotionNote): string {
  const when = n.edited ? `, edited ${n.edited},` : '';
  return `Your Notion page "${n.title}"${when} says: ${n.text}`;
}

/**
 * The chosen pages as notes, or [] (not signed in, not connected, nothing chosen, Notion unreachable and nothing
 * cached). `fresh`: fetch now whatever the cache holds ("What your hosts can see", Check now).
 */
export async function getNotionPages(now = Date.now(), opts: { fresh?: boolean } = {}): Promise<NotionNote[]> {
  return (await notionSnapshot(now, opts)).notes;
}

export async function notionSnapshot(now: number, opts: { fresh?: boolean } = {}): Promise<{ notes: NotionNote[]; taskSources?: NotionTaskSource[] }> {
  const c = await cached(
    NOTION_CONTEXT_KEY,
    opts.fresh ? 0 : TTL_MS,
    async () => {
      if (!api.available || !api.signedIn) throw new Error('offline');
      const { notes, taskSources } = await notion.context();
      return { notes, taskSources };
    },
    now,
  );
  // Old caches contain only the notes array. Never reconcile from stale offline data.
  if (Array.isArray(c.value)) return { notes: c.value };
  return { notes: c.value?.notes ?? [], taskSources: c.stale ? [] : c.value?.taskSources };
}

/** Notes from Notion as the lines the hosts get. */
export async function getNotionNotes(now = Date.now()): Promise<string[]> {
  return (await getNotionPages(now)).map(notionNoteText);
}
