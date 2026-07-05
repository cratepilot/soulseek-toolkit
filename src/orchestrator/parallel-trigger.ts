/**
 * Per-track parallel-trigger state machine — the brain of the auto-download flow.
 *
 * Drives a single `TrackForDownload` through the locked sequence:
 *   search (with single retry) ->
 *   poll until search.isComplete ->
 *   rank + persist search + candidates (always, even when empty) ->
 *   dry-run bailout ->
 *   per-candidate fanout: createJobRow -> enqueueDownload -> discoverTransferId
 *   -> inner poll loop with stall detection ->
 *   on first Completed observation: ONE FINAL getTransfer
 *   -> markCompleted with finalTransfer.endedAt as completedAt
 *   -> return TrackOutcome.
 *
 * Sibling policy: never cancels earlier (sibling) attempts. Once a winner emerges
 * the other in-flight attempts are left to slskd; reconcileNonTerminalJobs catches
 * their terminal state on the next worker invocation.
 *
 * Persistence goes through the `JobStore` / `IgnoredPeerStore` ports (`deps.jobs`,
 * `deps.ignoredPeers`) — this module never touches a concrete store directly.
 */
import {assertOwner} from '../utils/assert-owner.js'
import type {Tier} from '../ranker/types.js'
import {runTrackSearch} from './run-search.js'
import {discoverTransferId} from './discover-transfer-id.js'
import {isAttemptStalled} from './stall-detector.js'
import {mapTransferStateToDbStatus} from './transfer-state-map.js'
import {reconstructLocalPath} from './reconstruct-local-path.js'
import {sleep} from '../utils/sleep.js'
import type {AttemptState, OrchestratorDeps, TrackForDownload, TrackOutcome} from './types.js'

/** Map a ranker Tier to the format string the job row stores. */
function tierToFormatString(tier: Tier): 'flac' | 'wav' | 'aiff' | 'mp3' {
  switch (tier) {
    case 'flac':         return 'flac'
    case 'wav':          return 'wav'
    case 'aiff':         return 'aiff'
    case 'mp3-320-plus':
    case 'mp3-192-plus': return 'mp3'
  }
}

export async function orchestrateTrack(
  deps: OrchestratorDeps,
  track: TrackForDownload,
  triggeredBy: 'auto' | 'manual' = 'auto',
): Promise<TrackOutcome> {
  // STEP 0 — Owner gate. First executable line.
  assertOwner(deps.ownerUserId, deps.ownerUserId)
  const log = deps.logger.child({trackId: track.trackId})

  // STEPS 1–3 — Build query, slskd search (single retry), poll, rank, persist.
  // Extracted into runTrackSearch so a consumer's manual "Search again" can reuse
  // the exact same path without the download fanout below. `triggeredBy` is
  // 'manual' when the owner hit "Re-search", 'auto' for the worker.
  const searchResult = await runTrackSearch(deps, track, triggeredBy)

  // STEP 4 — Skip if no usable candidate.
  if (searchResult.skip !== null || searchResult.candidates.length === 0) {
    return {
      trackId: track.trackId,
      kind: 'skipped',
      reason: searchResult.skip ?? 'no_quality_match',
    }
  }

  // slskdSearchId is non-null whenever candidates exist (the search POST succeeded).
  const slskdSearchId = searchResult.slskdSearchId
  if (slskdSearchId === null) {
    return {trackId: track.trackId, kind: 'skipped', reason: 'no_responses'}
  }

  // Owner blacklist: the automatic pipeline must never auto-download from globally
  // ignored peers. Filter them out of the download fanout only — the search + every
  // candidate stay persisted (manual select can still reach them). Applies to every
  // caller of this auto path (cron and "Re-search (auto)" actions alike).
  const ignored = await deps.ignoredPeers.getIgnoredPeerUsernames()
  const downloadCandidates = ignored.size === 0
    ? searchResult.candidates
    : searchResult.candidates.filter((c) => !ignored.has(c.peer))

  if (downloadCandidates.length === 0) {
    log.info(
      {persisted: searchResult.candidates.length, ignoredPeers: ignored.size},
      'all candidates are from blacklisted peers — skipping download',
    )
    return {trackId: track.trackId, kind: 'skipped', reason: 'no_quality_match'}
  }

  // STEP 5 — Dry-run bailout. Persist-only; no enqueue.
  if (deps.config.dryRun) {
    log.info({candidates: downloadCandidates.length}, 'dry-run — skipping enqueueDownload')
    return {
      trackId: track.trackId,
      kind: 'dry-run',
      candidatesPersisted: downloadCandidates.length,
    }
  }

  // STEP 6 — Parallel-trigger loop.
  const attempts: AttemptState[] = []
  const failedJobIds = new Set<string>()
  // Last store status written per job ('matched' = queued, 'downloading' = transferring),
  // so we only write on change instead of every poll.
  const statusByJob = new Map<string, 'matched' | 'downloading'>()
  let winnerIdx: number | null = null

  for (let i = 0; i < downloadCandidates.length && winnerIdx === null; i++) {
    const c = downloadCandidates[i]
    if (c === undefined) continue  // noUncheckedIndexedAccess narrowing

    const jobRow = await deps.jobs.createJobRow({
      userId: deps.ownerUserId,
      trackId: track.trackId,
      trackSearchId: searchResult.persistedSearchId,
      candidateId: c.dbId,
      slskdSearchId: slskdSearchId,
      chosenUsername: c.peer,
      chosenFilename: c.filename,
      chosenFormat: tierToFormatString(c.tier),
      chosenBitrate: c.bitrateKbps ?? null,
      status: 'matched',
    })

    // enqueueDownload returns void (slskd replies 201 with an empty body); discover
    // the slskd-assigned Transfer.id via list-and-match-filename.
    try {
      // Stays 'matched' (requested) until a poll sees slskd actually transferring;
      // slskd usually parks it in the peer's queue first (no bytes moving).
      await deps.slskd.enqueueDownload(c.peer, [{filename: c.filename, size: c.sizeBytes}])
      const transferId = await discoverTransferId(deps.slskd, c.peer, c.filename)
      await deps.jobs.setSlskdTransferId({
        userId: deps.ownerUserId,
        id: jobRow.id,
        slskdTransferId: transferId,
      })
      attempts.push({
        jobId: jobRow.id,
        candidateIdx: i,
        peer: c.peer,
        transferId,
        startedPollingAt: Date.now(),
        lastObservedState: null,
      })
      statusByJob.set(jobRow.id, 'matched')
    } catch (err) {
      log.warn({err, candidate: c}, 'enqueueDownload or discoverTransferId failed; marking attempt failed and moving on')
      await deps.jobs.updateJobStatus({
        userId: deps.ownerUserId,
        id: jobRow.id,
        status: 'failed',
      })
      failedJobIds.add(jobRow.id)
      continue
    }

    // Inner poll loop — runs until winner, all-failed, or stall.
    while (winnerIdx === null) {
      await sleep(deps.config.transferPollMs)

      const activeBeforePoll = attempts.filter(a => !failedJobIds.has(a.jobId))
      for (const a of activeBeforePoll) {
        const transfer = await deps.slskd.getTransfer(a.peer, a.transferId)
        a.lastObservedState = transfer.state
        const {action} = mapTransferStateToDbStatus(transfer.state)

        if (action === 'mark-completed') {
          // ONE FINAL getTransfer to obtain authoritative local path + endedAt.
          // The in-poll `transfer` object may have stale or partial fields between
          // the moment slskd flips state to Completed and the moment endedAt is
          // set; the final fetch guarantees both are observed atomically.
          const finalTransfer = await deps.slskd.getTransfer(a.peer, a.transferId)
          const localPath = reconstructLocalPath(deps.config.downloadsRoot, finalTransfer)
          const completedAt = finalTransfer.endedAt
            ? new Date(finalTransfer.endedAt)
            : new Date()
          await deps.jobs.markCompleted({
            userId: deps.ownerUserId,
            id: a.jobId,
            localFilePath: localPath,
            completedAt,
          })
          winnerIdx = a.candidateIdx
          break
        }

        if (action === 'mark-failed') {
          await deps.jobs.updateJobStatus({
            userId: deps.ownerUserId,
            id: a.jobId,
            status: 'failed',
          })
          failedJobIds.add(a.jobId)
          continue
        }

        // Promote to 'downloading' only when slskd reports it actively transferring;
        // a queued attempt stays 'matched'. Write only on change to avoid churn.
        const target = action === 'mark-downloading' ? 'downloading' : 'matched'
        if (statusByJob.get(a.jobId) !== target) {
          await deps.jobs.updateJobStatus({userId: deps.ownerUserId, id: a.jobId, status: target})
          statusByJob.set(a.jobId, target)
        }
      }

      if (winnerIdx !== null) break

      const active = attempts.filter(a => !failedJobIds.has(a.jobId))
      if (active.length === 0) break  // every attempt failed → outer loop enqueues next candidate

      // Stall predicate uses the MOST RECENT active attempt — that's the one
      // whose freshness gates the next fanout (older attempts are already past
      // their stall threshold).
      const current = active[active.length - 1]
      if (current !== undefined && isAttemptStalled(current, deps.config.stallThresholdMs, Date.now())) {
        break  // outer loop enqueues next candidate; sibling stays in flight
      }
    }
  }

  // STEP 7 — Terminal return.
  if (winnerIdx !== null) {
    return {trackId: track.trackId, kind: 'completed', winningCandidateIdx: winnerIdx}
  }
  return {trackId: track.trackId, kind: 'failed', attemptCount: attempts.length}
}
