/**
 * slskd search-query construction.
 *
 * Pure functions over strings — no I/O, no logging, no DB. The orchestrator
 * is responsible for validating inputs before calling here.
 *
 * Strategy: prefer the pre-normalized `copyText` (a consumer-supplied search
 * string already stripped of mix labels, `feat. X` clauses, comma-separated
 * multi-artists, and punctuation). When `copyText` is absent (legacy rows),
 * fall back to joining the raw fields and running them through
 * `stripMixLabels`.
 *
 * `stripMixLabels` is also applied on the `copyText` path as a defensive
 * second pass: it is idempotent on already-normalized strings, and catches
 * the gap if `copyText` was produced by an older normalizer revision.
 *
 * Security: every regex is a string-literal `RegExp` object. We never construct
 * a dynamic `RegExp` from user/peer data (threat T-02-02-02 — pathological
 * untrusted strings cannot turn into pathological regexes).
 */
import type {TrackInput} from './types.js'

/**
 * Mix-label noise stripper. Case-insensitive, idempotent.
 *
 * Removes:
 * - whole-phrase `Original Mix` / `Extended Mix` (any casing)
 * - `feat. X …` / `feat X …` (period optional) up to a closing
 *   paren/bracket or end-of-string
 *
 * Then collapses orphaned `()` / `[]` left behind by the stripper, collapses
 * runs of whitespace to a single space, and trims.
 *
 * @example stripMixLabels('One More Time (Original Mix)') === 'One More Time'
 * @example stripMixLabels('B feat. C') === 'B'
 * @example stripMixLabels('B [feat. C] Remix') === 'B Remix'
 */
export function stripMixLabels(text: string): string {
  return text
    .replace(/\b(extended|original)\s+mix\b/gi, '')
    .replace(/\bfeat\.?\s+[^()[\]]+/gi, '')
    .replace(/\(\s*\)|\[\s*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Build the slskd `searchText` for a track.
 *
 * Primary path: `stripMixLabels(track.copyText)` when `copyText` is non-null.
 * Fallback path: `stripMixLabels` of `artist + title + remix` joined with spaces,
 * used when a legacy row has not yet been re-ingested with the current
 * `normalizeCopyText` revision.
 *
 * @example
 * buildQuery({
 *   copyText: 'Daft Punk One More Time',
 *   artist: 'Daft Punk',
 *   title: 'One More Time (Original Mix)',
 *   remix: null,
 *   lengthMs: null,
 * })
 * // => 'Daft Punk One More Time'
 *
 * @example (legacy row, copyText null)
 * buildQuery({
 *   copyText: null,
 *   artist: 'X',
 *   title: 'Y',
 *   remix: 'Carl Cox Remix',
 *   lengthMs: null,
 * })
 * // => 'X Y Carl Cox Remix'
 */
export function buildQuery(track: TrackInput): string {
  const source =
    track.copyText ?? `${track.artist} ${track.title} ${track.remix ?? ''}`
  return stripMixLabels(source)
}
