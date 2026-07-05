/**
 * Per-file pass/fail gate for the ranker.
 *
 * Pure function over `(TrackInput, SlskdFile)`. Returns a discriminated union so
 * `rank.ts` can distinguish `length_mismatch` (name matched but length killed it)
 * from `name_mismatch` (file isn't even about this track) — the distinction drives
 * the `RankResult.skip` semantics.
 *
 * Name matching is separator/punctuation-agnostic: both the track fields and the
 * peer filename are reduced to lowercase alphanumeric tokens (`normalizeToTokens`),
 * then matched as a token SUBSET. The title must match ALL its tokens; the artist
 * gate is satisfied if ANY ONE of the stored artists (`splitArtists`) has all of
 * its tokens present. This fixes real-world false-rejections where peers used `&` /
 * `_`+`and` / unicode separators instead of the stored comma form, or supplied only
 * one of the multiple credited artists.
 *
 * The length gate is RELAXED: a name-matched file that OMITS its reported length is
 * not hard-rejected — it passes (rank.ts sorts missing-length passers last via
 * `Number.POSITIVE_INFINITY`). A PRESENT length must be within the configured
 * tolerance (`RankerConfig.lengthToleranceMs`, default ±2 s).
 *
 * Defensive against missing optional fields on `SlskdFile`. NOT defensive against
 * truly malformed runtime objects (e.g. `filename === undefined`) — that's the
 * client's boundary.
 *
 * Security: every regex here is a STATIC literal. We never build a `RegExp` from
 * peer/user data, so pathological untrusted strings cannot turn into pathological
 * regexes. Both patterns are single char-class / fixed-alternation with a global
 * replace/split — linear, no catastrophic backtracking.
 */
import type {SlskdFile} from '../client/types.js'
import type {RankerConfig, TrackInput} from './types.js'
import {DEFAULT_RANKER_CONFIG} from './types.js'
import {stripMixLabels} from './build-query.js'

/**
 * Result of `passesFilter`. Discriminated on `pass`; the `failure` reason on
 * rejection tells the caller (`rank()`) whether to surface a `length_mismatch`
 * skip when `ranked` ends up empty.
 */
export type FilterOutcome =
  | {pass: true}
  | {pass: false; failure: 'name_mismatch' | 'length_mismatch'}

/**
 * Reduce an arbitrary string to lowercase alphanumeric tokens.
 *
 * Every run of non-alphanumeric characters (`&`, `_`, `-`, `.`, `,`, parens,
 * `│`, `»`, whitespace, …) collapses to a single separator. Unicode-aware
 * (`\p{L}\p{N}` with the `u` flag) so CJK / accented letters survive.
 *
 * SECURITY: the regex is a STATIC literal — never built from peer/user data.
 *
 * @example normalizeToTokens('Liva K & OVEOUS - Blessings (Dub).mp3')
 *   // => ['liva','k','oveous','blessings','dub','mp3']
 */
export function normalizeToTokens(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter((t) => t.length > 0)
}

/**
 * Split a stored artist string into its individual performers on common
 * separators (`,`, `&`, ` x `, ` and `, `feat`/`ft`).
 *
 * SECURITY: the regex is a STATIC literal — never built from peer/user data.
 *
 * @example splitArtists('Liva K, OVEOUS') === ['Liva K','OVEOUS']
 */
export function splitArtists(artist: string): string[] {
  return artist
    .split(/\s*(?:,|&| x | and |feat\.?|ft\.?)\s*/i)
    .map((a) => a.trim())
    .filter((a) => a.length > 0)
}

/**
 * Decide whether `file` is a viable candidate for `track`.
 *
 * Rules (applied in this order — title, then artist, then length):
 *
 * 1. **Title gate (ALL tokens):** every token of `stripMixLabels(track.title)`
 *    must be present in the filename's token set. An empty title yields
 *    `name_mismatch` (we can't match against nothing).
 *
 * 2. **Artist gate (ANY artist):** `splitArtists(track.artist)` is satisfied if at
 *    least one performer has >= 1 token AND all of that performer's tokens are
 *    present in the filename. No matching artist yields `name_mismatch`.
 *
 * 3. **Length gate (RELAXED, only when `track.lengthMs !== null`):**
 *    - If the candidate OMITS `length`, it passes (rank.ts sorts it last).
 *    - Otherwise reject as `length_mismatch` if
 *      `|file.length*1000 - track.lengthMs| > config.lengthToleranceMs`.
 *
 * When `track.lengthMs === null`, the length rule is skipped entirely.
 *
 * @example
 * // separator-agnostic name + length pass
 * passesFilter(
 *   {copyText:null, artist:'Liva K, OVEOUS', title:'Blessings', remix:'Dub', lengthMs:394414},
 *   {filename:'Liva K & OVEOUS - Blessings (Dub).mp3', size:1, length:394},
 * ) // => {pass: true}
 *
 * @example
 * // any-artist: only the second credited artist appears
 * passesFilter(
 *   {copyText:null, artist:'Liva K, OVEOUS', title:'Blessings', remix:'Dub', lengthMs:394414},
 *   {filename:'OVEOUS - Blessings.mp3', size:1, length:394},
 * ) // => {pass: true}
 *
 * @example
 * // missing length not rejected
 * passesFilter(
 *   {copyText:null, artist:'Liva K, OVEOUS', title:'Blessings', remix:'Dub', lengthMs:394414},
 *   {filename:'Liva K, OVEOUS - Blessings (Dub).aif', size:1},
 * ) // => {pass: true}
 */
export function passesFilter(
  track: TrackInput,
  file: SlskdFile,
  config: RankerConfig = DEFAULT_RANKER_CONFIG,
): FilterOutcome {
  const fileTokenSet = new Set(normalizeToTokens(file.filename))

  // --- 1. Title gate (ALL tokens) ---
  const titleTokens = normalizeToTokens(stripMixLabels(track.title))
  if (titleTokens.length === 0) {
    return {pass: false, failure: 'name_mismatch'}
  }
  const titleMatches = titleTokens.every((t) => fileTokenSet.has(t))
  if (!titleMatches) {
    return {pass: false, failure: 'name_mismatch'}
  }

  // --- 2. Artist gate (ANY artist — all of that artist's tokens present) ---
  const artists = splitArtists(track.artist)
  const anyArtistMatches = artists.some((a) => {
    const at = normalizeToTokens(a)
    return at.length > 0 && at.every((t) => fileTokenSet.has(t))
  })
  if (!anyArtistMatches) {
    return {pass: false, failure: 'name_mismatch'}
  }

  // --- 3. Length gate (RELAXED) ---
  if (track.lengthMs === null) {
    return {pass: true}
  }
  if (file.length === undefined) {
    return {pass: true} // missing length is not rejected; rank.ts sorts it last
  }
  const deltaMs = Math.abs(file.length * 1000 - track.lengthMs)
  if (deltaMs > config.lengthToleranceMs) {
    return {pass: false, failure: 'length_mismatch'}
  }
  return {pass: true}
}
