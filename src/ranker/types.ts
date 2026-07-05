/**
 * Pure-type module for the ranker.
 *
 * No runtime code beyond the `TIERS` const tuple and `DEFAULT_RANKER_CONFIG`.
 * Safe to import from anywhere in the toolkit without pulling axios / zod into
 * the consumer's graph.
 *
 * The ranker stays decoupled from any ORM/DB types on purpose: callers pass
 * structurally-compatible plain objects so the ranker can be exercised from a
 * REPL with hand-crafted inputs.
 */

/**
 * Strict 5-tier format priority. Order is load-bearing — `rank()` uses
 * `TIERS.indexOf(tier)` for the primary sort key.
 *
 * Files below the configured MP3 floor (or any other format: ALAC, APE, V0,
 * DSF, OGG, M4A …) are excluded from `ranked` entirely. The priority ORDER is
 * fixed; consumers narrow the eligible set and tune the bitrate/length
 * thresholds via `RankerConfig` (defaults below are the DJ-quality defaults).
 */
export const TIERS = [
  'flac',           // tier 1
  'wav',            // tier 2
  'aiff',           // tier 3
  'mp3-320-plus',   // tier 4: MP3 >= high kbps threshold (default 320)
  'mp3-192-plus',   // tier 5: MP3 >= floor and < high threshold (defaults 192/320)
] as const

/** One of the five allowed format tiers. */
export type Tier = typeof TIERS[number]

/**
 * Tunable ranker thresholds. `DEFAULT_RANKER_CONFIG` carries the DJ-quality
 * defaults; pass a partial override where a different trade-off is wanted.
 */
export interface RankerConfig {
  /**
   * Format tiers eligible for `ranked`. Order here is irrelevant — priority is
   * always the fixed `TIERS` order. Tiers not listed are dropped from `ranked`
   * (they still land in the `rejected` bucket).
   */
  enabledTiers: readonly Tier[]
  /** ± tolerance (ms) for the length gate in `passesFilter`. */
  lengthToleranceMs: number
  /** Minimum kbps for the `mp3-320-plus` tier. */
  mp3HighKbps: number
  /** Floor kbps for the `mp3-192-plus` tier; MP3s below this are dropped. */
  mp3FloorKbps: number
}

/** DJ-quality defaults: all five tiers, ±2 s length window, 320/192 kbps MP3 cutoffs. */
export const DEFAULT_RANKER_CONFIG: RankerConfig = {
  enabledTiers: TIERS,
  lengthToleranceMs: 2000,
  mp3HighKbps: 320,
  mp3FloorKbps: 192,
}

/**
 * Reason `rank()` returns `ranked: []`.
 *
 * - `length_mismatch`: name match found >= 1 candidate but the length check
 *   killed every one. Consumers treat this as a manual-review hint.
 * - `no_quality_match`: `ranked` is empty for any other reason (no name match,
 *   no allowed format, no responses, no surviving files).
 */
export type SkipReason = 'no_quality_match' | 'length_mismatch'

/**
 * Structural shape of the track being searched for. Deliberately plain so the
 * ranker can be exercised in a REPL with hand-crafted objects; consumers pass
 * their own track rows directly (TS structural typing).
 *
 * - `copyText` is an optional pre-normalized search string (already stripped of
 *   mix labels / feat-clauses / punctuation). `buildQuery` prefers it; the raw
 *   fields below are the fallback when `copyText` is null.
 * - `remix` is nullable (no remixer / "Original Mix" is represented as `null`)
 * - `lengthMs` is nullable (some tracks have no measured length)
 */
export interface TrackInput {
  copyText: string | null
  artist: string
  title: string
  remix: string | null
  lengthMs: number | null
}

/**
 * One ranked candidate file. All fields are always present on the object — when a
 * source value is absent we keep the key but set it to `undefined` (explicit
 * `| undefined`, not optional `?:`), so `exactOptionalPropertyTypes` consumers can
 * distinguish "key omitted" from "value missing".
 *
 * - `peer`: `SlskdResponse.username` that surfaced the file
 * - `filename`, `sizeBytes`, `fileLengthSeconds`, `bitrateKbps`: pass-through from `SlskdFile`
 * - `tier`: computed via `tierFor(file)`
 * - `rank`: 1-based position inside the parent `RankResult.ranked` array
 * - `lengthDeltaMs`: `|file.length*1000 - track.lengthMs|` when both are known; `undefined` otherwise
 */
export interface Candidate {
  peer: string
  filename: string
  sizeBytes: number
  fileLengthSeconds: number | undefined
  bitrateKbps: number | undefined
  tier: Tier
  rank: number
  lengthDeltaMs: number | undefined
}

/**
 * A raw, unranked candidate file. Used for the `rejected` and `locked` buckets —
 * files slskd returned that are NOT in `ranked`. Carries only the raw `SlskdFile`
 * fields; deliberately has NO `tier`/`rank` (those are meaningful only for `ranked`).
 *
 * Same `| undefined` convention as `Candidate`: absent source values keep the key.
 */
export interface RawCandidate {
  peer: string
  filename: string
  sizeBytes: number
  fileLengthSeconds: number | undefined
  bitrateKbps: number | undefined
}

/**
 * Return shape of `rank(track, responses)`.
 *
 * - `ranked` is the auto-download list (filtered + tiered + sorted). UNCHANGED.
 * - `rejected` is every non-locked `resp.files[]` entry NOT selected into `ranked`,
 *   in original slskd flatten order (name-mismatch, length-mismatch, below-floor,
 *   and arbitrary formats all land here). DISPLAY/manual-select only.
 * - `locked` is the passthrough of every `resp.lockedFiles[]` entry across responses,
 *   in order — never run through the filter/tier logic. DISPLAY only.
 *
 * `rejected` and `locked` are ALWAYS present (empty array, never optional) so
 * consumers don't branch on existence.
 *
 * `skip` is OMITTED from the object (not set to `undefined`) when `ranked` is
 * non-empty — `exactOptionalPropertyTypes` enforces this distinction, so the
 * caller can use `'skip' in result` as a discriminant.
 */
export interface RankResult {
  ranked: Candidate[]
  rejected: RawCandidate[]
  locked: RawCandidate[]
  skip?: SkipReason
}
