/**
 * Search-only stage of the pipeline — STEPs 1–3 of the orchestrator, extracted
 * so it can be driven independently of the download fanout.
 *
 * Two consumers:
 *   - `orchestrateTrack` (the worker pipeline) calls this, then runs its
 *     parallel-trigger download loop over the returned candidates.
 *   - A consumer's on-demand "Search again" action calls this with
 *     `triggeredBy: 'manual'` and surfaces the persisted candidates in its UI —
 *     no download is triggered.
 *
 * Behaviour: single POST retry, poll until complete, rank + persist every
 * candidate (always, even when empty), and on a double POST failure persist a
 * `no_responses` failed-search row.
 *
 * Persistence goes through the `SearchStore` port (`deps.searches`) — this module
 * never touches a concrete store directly.
 */
import {buildQuery} from '../ranker/build-query.js'
import {rank} from '../ranker/rank.js'
import type {Candidate} from '../ranker/types.js'
import {sleep} from '../utils/sleep.js'
import type {OrchestratorDeps, TrackForDownload} from './types.js'

/** Persisted skip-reason union (ranker SkipReason plus the transport-level `no_responses`). */
export type SearchSkipReason = 'no_quality_match' | 'length_mismatch' | 'no_responses'

export interface TrackSearchResult {
  trackId: string
  queryText: string
  /** slskd's search id — null only when both search POSTs failed (no_responses). */
  slskdSearchId: string | null
  /** The persisted search row id (always present — a row is written on every path). */
  persistedSearchId: string
  /** Ranked + persisted candidates (each carries its store id as `dbId`). Empty on skip. */
  candidates: Array<Candidate & {dbId: string}>
  /** Non-null when no usable candidate was produced. */
  skip: SearchSkipReason | null
}

export interface RunSearchOpts {
  /**
   * Use this exact search string instead of deriving one from the track fields.
   * Set by manual "Search again" UIs where the owner may edit the pre-populated
   * query. Ranking still uses the real track metadata — only what slskd searches
   * for changes.
   */
  queryOverride?: string
}

export async function runTrackSearch(
  deps: OrchestratorDeps,
  track: TrackForDownload,
  triggeredBy: 'auto' | 'manual',
  opts?: RunSearchOpts,
): Promise<TrackSearchResult> {
  const log = deps.logger.child({trackId: track.trackId, triggeredBy})

  // Clean up the track's previous slskd search so they don't accumulate in slskd's
  // search list — every new auto/manual search replaces the last. Best-effort.
  try {
    const prevSearchId = await deps.searches.findLatestSlskdSearchId({
      userId: deps.ownerUserId,
      trackId: track.trackId,
    })
    if (prevSearchId !== null) await deps.slskd.deleteSearch(prevSearchId)
  } catch (err) {
    log.warn({err}, 'failed to delete previous slskd search; continuing')
  }

  const override = opts?.queryOverride?.trim()
  const query = override && override.length > 0
    ? override
    : buildQuery({
        copyText: track.copyText,
        artist:   track.artist,
        title:    track.title,
        remix:    track.remix,
        lengthMs: track.lengthMs,
      })

  // STEP 1 — slskd search with single retry.
  let search
  try {
    search = await deps.slskd.search(query, {searchTimeout: deps.config.searchTimeoutMs})
  } catch (firstErr) {
    log.warn({err: firstErr}, 'slskd search POST failed; retrying once after 200ms')
    await sleep(200)
    try {
      search = await deps.slskd.search(query, {searchTimeout: deps.config.searchTimeoutMs})
    } catch (secondErr) {
      log.error(
        {kind: 'search_post_failure', attempts: 2, err: secondErr, query, trackId: track.trackId},
        'slskd search POST failed twice — persisting no_responses',
      )
      const failed = await deps.searches.insertFailedSearchRow({
        userId: deps.ownerUserId,
        trackId: track.trackId,
        queryText: query,
        skipReason: 'no_responses',
        triggeredBy,
      })
      return {
        trackId: track.trackId,
        queryText: query,
        slskdSearchId: null,
        persistedSearchId: failed.id,
        candidates: [],
        skip: 'no_responses',
      }
    }
  }

  // STEP 2 — Poll the search until slskd reports complete.
  let status = await deps.slskd.getSearchState(search.id)
  while (!status.isComplete) {
    await sleep(deps.config.searchPollMs)
    status = await deps.slskd.getSearchState(search.id)
  }
  const responses = await deps.slskd.getResponses(search.id)
  const rankResult = rank(
    {copyText: track.copyText, artist: track.artist, title: track.title, remix: track.remix, lengthMs: track.lengthMs},
    responses,
    deps.config.rankerConfig,
  )

  // STEP 3 — Persist search + candidates (always, even if ranked is empty).
  const persisted = await deps.searches.insertSearchWithCandidates({
    userId: deps.ownerUserId,
    trackId: track.trackId,
    queryText: query,
    slskdSearchId: search.id,
    ranked: rankResult.ranked,
    rejected: rankResult.rejected,
    locked: rankResult.locked,
    skipReason: rankResult.skip ?? null,
    triggeredBy,
  })

  return {
    trackId: track.trackId,
    queryText: query,
    slskdSearchId: search.id,
    persistedSearchId: persisted.id,
    candidates: persisted.candidates,
    skip: rankResult.skip ?? (persisted.candidates.length === 0 ? 'no_quality_match' : null),
  }
}
