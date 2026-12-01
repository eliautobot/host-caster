// Your devices in the Library lists: a song that is a file here and also on another of the person's devices shows once
// (this device's copy, "Also on <device>"). core/library/copies.ts has the rule.
import { useMemo } from 'react';
import { collapseCopies, type Copies } from '@/core/library';
import type { Track } from '@/core/types';

/** Each song once (this device's copy first) and which other devices also have it. */
export function useCopies(tracks: readonly Track[]): Copies {
  return useMemo(() => collapseCopies(tracks), [tracks]);
}

/** "Also on Sam's PC", "Also on Sam's PC and the phone", "Also on 3 devices" */
export function alsoOnText(names: readonly string[]): string {
  if (names.length <= 1) return `Also on ${names[0] ?? 'another device'}`;
  if (names.length === 2) return `Also on ${names[0]} and ${names[1]}`;
  return `Also on ${names.length} devices`;
}
