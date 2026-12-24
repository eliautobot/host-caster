import type { ServiceDefaults } from '../types';

export function taskChoice(said: string, defaults?: ServiceDefaults) {
  if (/\b(?:host[- ]?caster only|only (?:here|on my list|in host[- ]?caster)|just here)\b/i.test(said)) return 'local';
  if (/\btodoist\b/i.test(said)) return 'todoist';
  if (/\b(?:microsoft(?: to[ -]?do)?|outlook tasks?)\b/i.test(said)) return 'microsoft';
  if (/\bnotion\b/i.test(said)) return 'notion';
  if (/\bgoogle(?: tasks?)?\b/i.test(said)) return 'google';
  return defaults?.tasks;
}

export function calendarChoice(said: string, defaults?: ServiceDefaults) {
  return /\b(?:outlook|microsoft)\b/i.test(said) ? 'outlook' : /\bgoogle\b/i.test(said) ? 'google' : defaults?.calendar;
}
