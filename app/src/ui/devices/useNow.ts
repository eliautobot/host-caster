import { useEffect, useState } from 'react';

/** "Now" that moves on every 30 s while `active` ("Last seen 2 h ago", "Asked 4 min ago", the 15 minute ask window). */
export function useNow(active = true, everyMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [active, everyMs]);
  return now;
}
