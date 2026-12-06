// A vocative is stronger evidence than a name somewhere in a sentence. With duplicate names, do not guess.
export function directRecipient<T extends { name: string }>(line: string, candidates: T[]): T | undefined {
  const t = line.trim();
  const hits = candidates.filter((h) => {
    const n = h.name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!n) return false;
    return new RegExp('(?:^|[.!?。！？]\\s+)(?:[“"¿¡]\\s*)?' + n + '\\s*[,，:：!?！？]|[,，]\\s*' + n + '\\s*[?!？！.]?$', 'iu').test(t);
  });
  return hits.length === 1 ? hits[0] : undefined;
}
