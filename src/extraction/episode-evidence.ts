import { assert, sha256, type StoredEvent } from '../contracts.js';
import { isObject } from './output.js';

export interface EvidenceExcerpt {
  event_ref: string;
  ordinal: number;
  kind: StoredEvent['kind'];
  text: string;
  truncated: boolean;
}

export interface EvidenceQuote { event_ref: string; quote: string }

export function episodeEvidence(events: StoredEvent[], maxBytes = 64 * 1024) {
  const originals = events.map((event, ordinal) => ({
    event_ref: event.ref, ordinal, kind: event.kind, text: event.text, truncated: false,
  }));
  const inputBytes = Buffer.byteLength(JSON.stringify(originals));
  if (inputBytes <= maxBytes) return {
    excerpts: originals, coverage: { event_count: originals.length, omitted: 0, truncated: 0 },
    basis: sha256(JSON.stringify(originals)),
  };

  // Keep task prompts and the latest results first. Restore episode order in the request.
  const ranked = [...originals].reverse().sort((a, b) => priority(a.kind) - priority(b.kind));
  const excerpts: EvidenceExcerpt[] = [];
  let used = 2;
  for (const entry of ranked) {
    const text = Buffer.from(entry.text).subarray(0, 2048).toString('utf8').replace(/\uFFFD$/, '');
    const excerpt = { ...entry, text, truncated: text !== entry.text };
    const bytes = Buffer.byteLength(JSON.stringify(excerpt)) + 1;
    if (used + bytes > maxBytes) continue;
    excerpts.push(excerpt);
    used += bytes;
  }
  return {
    excerpts: excerpts.sort((a, b) => a.ordinal - b.ordinal),
    coverage: { event_count: originals.length, omitted: originals.length - excerpts.length, truncated: excerpts.filter(e => e.truncated).length },
    basis: sha256(JSON.stringify(originals)),
  };
}

function priority(kind: EvidenceExcerpt['kind']) {
  return kind === 'query' ? 0 : kind === 'tool_result' ? 1 : 2;
}

export function excerptQuotes(value: unknown, excerpts: EvidenceExcerpt[], min: number, max: number): EvidenceQuote[] {
  assert(Array.isArray(value) && value.length >= min && value.length <= max, 'invalid evidence quote count');
  const seen = new Set<string>();
  return value.map(item => {
    assert(isObject(item) && typeof item.event_ref === 'string' && typeof item.quote === 'string' &&
      item.quote.trim().length > 0 && Buffer.byteLength(item.quote) <= 512, 'invalid evidence quote');
    const excerpt = excerpts.find(entry => entry.event_ref === item.event_ref);
    const key = JSON.stringify([item.event_ref, item.quote]);
    assert(excerpt?.text.includes(item.quote) && !seen.has(key), 'evidence quote does not match episode');
    seen.add(key);
    return { event_ref: item.event_ref, quote: item.quote };
  });
}

export function boundedText(value: unknown, max: number) {
  assert(typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= max, 'invalid experiment text');
  return value;
}
