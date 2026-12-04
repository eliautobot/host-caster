// What adding songs is doing right now (pure): each song as it is read and what became of it, the totals, the time
// left. Shown while music folders and picked files are added (ui/library/AddingView), so the person sees the songs go
// by instead of a bare counter, and can stop.

export type AddingStatus = 'reading' | 'added' | 'updated' | 'duplicate' | 'short' | 'failed';

export interface AddingEntry {
  key: string;
  /** the file's name (until its tags are read) */
  name: string;
  title?: string;
  artist?: string;
  /** the folder it is in, for people ('Music/Albums/Blue') */
  where?: string;
  status: AddingStatus;
}

export interface AddingActivity {
  total: number;
  done: number;
  added: number;
  /** already in the library, or too short to be a song */
  skipped: number;
  failed: number;
  startedAt: number;
  /** the newest first, at most RECENT */
  recent: AddingEntry[];
  /** Stop was pressed: the songs being read finish, nothing new starts */
  stopping?: boolean;
}

const RECENT = 12;
/** at most this many files being read show at the top; the rest of the list is the songs just done */
const READING_SHOWN = 3;

/** Keeps the live list and the totals; `snapshot()` is what the UI shows. */
export class AddingTracker {
  /** being read, newest first */
  private reading: AddingEntry[] = [];
  /** done, the most recently done first */
  private finished: AddingEntry[] = [];
  private a: AddingActivity;

  constructor(total: number, now = Date.now()) {
    this.a = { total, done: 0, added: 0, skipped: 0, failed: 0, startedAt: now, recent: [] };
  }

  /** a file starts being read */
  start(key: string, name: string, where?: string): void {
    this.reading.unshift({ key, name, where, status: 'reading' });
  }

  /** what became of it (counts it as done): it moves to the top of the songs done */
  finish(key: string, status: Exclude<AddingStatus, 'reading'>, song?: { title?: string; artist?: string }): void {
    const i = this.reading.findIndex((x) => x.key === key);
    const e = i >= 0 ? this.reading.splice(i, 1)[0]! : { key, name: key, status };
    e.status = status;
    if (song?.title) e.title = song.title;
    if (song?.artist) e.artist = song.artist;
    this.finished.unshift(e);
    if (this.finished.length > RECENT) this.finished.length = RECENT;
    this.a.done++;
    if (status === 'added' || status === 'updated') this.a.added++;
    else if (status === 'failed') this.a.failed++;
    else this.a.skipped++;
  }

  stopping(): void {
    this.a.stopping = true;
  }

  /** files still being read leave the list (after Stop, their results are not waited for) */
  dropReading(): void {
    this.reading = [];
  }

  snapshot(): AddingActivity {
    const recent = [...this.reading.slice(0, READING_SHOWN), ...this.finished].slice(0, RECENT).map((e) => ({ ...e }));
    return { ...this.a, recent };
  }
}

/** "about 12 min left" once the pace is known (a few songs and seconds in), else undefined */
export function timeLeft(a: Pick<AddingActivity, 'total' | 'done' | 'startedAt'>, now = Date.now()): string | undefined {
  const spent = now - a.startedAt;
  if (a.done < 5 || spent < 3000 || a.done >= a.total) return undefined;
  const ms = ((a.total - a.done) * spent) / a.done;
  const min = Math.round(ms / 60_000);
  if (ms < 45_000) return 'less than a minute left';
  if (min < 60) return `about ${Math.max(1, min)} min left`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `about ${h} h${m ? ` ${m} min` : ''} left`;
}
