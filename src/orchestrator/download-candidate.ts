/**
 * Download a single, explicitly-chosen candidate — the manual "Queue selected"
 * path. Unlike `orchestrateTrack`'s parallel-trigger loop, there is no sibling
 * racing here: the owner picked this exact candidate, so we create one job row,
 * enqueue it, and poll that one transfer to a terminal state.
 *
 * Shares the enqueue → discover transfer id → poll → markCompleted shape with the
 * orchestrator's inner attempt, but stays a separate function on purpose: the
 * manual single-file case has no fanout/stall-then-try-next semantics, so folding
 * it into the parallel loop would couple two genuinely different control flows.
 *
 * On stall the job is LEFT in `downloading` with its slskd transfer id recorded —
 * the `reconcileNonTerminalJobs` sweep finishes it on the next run.
 */
import {discoverTransferId} from './discover-transfer-id.js'
import {isAttemptStalled} from './stall-detector.js'
import {mapTransferStateToDbStatus} from './transfer-state-map.js'
import {reconstructLocalPath} from './reconstruct-local-path.js'
import {sleep} from '../utils/sleep.js'
import type {OrchestratorDeps} from './types.js'

export interface DownloadCandidateArgs {
  trackId: string
  trackSearchId: string
  slskdSearchId: string
  candidateId: string
  peer: string
  filename: string
  sizeBytes: number
  // Raw lowercase format/extension — only written to the job's free-string
  // format column. Rejected-bucket candidates carry arbitrary extensions, so
  // this is a plain string, not the tier union.
  format: string
  bitrateKbps: number | null
}

export type DownloadCandidateOutcome =
  | {kind: 'completed', jobId: string, localFilePath: string}
  | {kind: 'failed', jobId: string}
  | {kind: 'stalled', jobId: string}

export async function downloadCandidate(
  deps: OrchestratorDeps,
  args: DownloadCandidateArgs,
): Promise<DownloadCandidateOutcome> {
  const log = deps.logger.child({trackId: args.trackId, candidateId: args.candidateId})

  const jobRow = await deps.jobs.createJobRow({
    userId: deps.ownerUserId,
    trackId: args.trackId,
    trackSearchId: args.trackSearchId,
    candidateId: args.candidateId,
    slskdSearchId: args.slskdSearchId,
    chosenUsername: args.peer,
    chosenFilename: args.filename,
    chosenFormat: args.format,
    chosenBitrate: args.bitrateKbps,
    status: 'matched',
  })

  // Job stays 'matched' (requested) until a poll observes slskd actually transferring
  // (InProgress) — we do NOT pre-flip it to 'downloading' on enqueue, because slskd
  // usually parks it in the peer's queue first (0 bytes moving).
  let transferId: string
  try {
    await deps.slskd.enqueueDownload(args.peer, [{filename: args.filename, size: args.sizeBytes}])
    transferId = await discoverTransferId(deps.slskd, args.peer, args.filename)
    await deps.jobs.setSlskdTransferId({userId: deps.ownerUserId, id: jobRow.id, slskdTransferId: transferId})
  } catch (err) {
    log.warn({err}, 'enqueueDownload or discoverTransferId failed; marking job failed')
    await deps.jobs.updateJobStatus({userId: deps.ownerUserId, id: jobRow.id, status: 'failed'})
    return {kind: 'failed', jobId: jobRow.id}
  }

  const startedPollingAt = Date.now()
  let currentStatus: 'matched' | 'downloading' = 'matched'
  for (;;) {
    await sleep(deps.config.transferPollMs)
    const transfer = await deps.slskd.getTransfer(args.peer, transferId)
    const {action} = mapTransferStateToDbStatus(transfer.state)

    if (action === 'mark-completed') {
      const finalTransfer = await deps.slskd.getTransfer(args.peer, transferId)
      const localPath = reconstructLocalPath(deps.config.downloadsRoot, finalTransfer)
      const completedAt = finalTransfer.endedAt ? new Date(finalTransfer.endedAt) : new Date()
      await deps.jobs.markCompleted({userId: deps.ownerUserId, id: jobRow.id, localFilePath: localPath, completedAt})
      return {kind: 'completed', jobId: jobRow.id, localFilePath: localPath}
    }

    if (action === 'mark-failed') {
      await deps.jobs.updateJobStatus({userId: deps.ownerUserId, id: jobRow.id, status: 'failed'})
      return {kind: 'failed', jobId: jobRow.id}
    }

    // Reflect actually-transferring vs still-queued; write only on change.
    const target = action === 'mark-downloading' ? 'downloading' : 'matched'
    if (target !== currentStatus) {
      await deps.jobs.updateJobStatus({userId: deps.ownerUserId, id: jobRow.id, status: target})
      currentStatus = target
    }

    // Stall guard: a transfer stuck in the queue (never InProgress) past the threshold
    // is left for the reconcile sweep — don't block this background task for hours.
    const attempt = {
      jobId: jobRow.id,
      candidateIdx: 0,
      peer: args.peer,
      transferId,
      startedPollingAt,
      lastObservedState: transfer.state,
    }
    if (isAttemptStalled(attempt, deps.config.stallThresholdMs, Date.now())) {
      log.info({jobId: jobRow.id}, 'manual download stalled in queue; leaving for reconcile sweep')
      return {kind: 'stalled', jobId: jobRow.id}
    }
  }
}
