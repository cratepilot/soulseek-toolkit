/**
 * Reconciliation sweep — runs at worker start (and periodically in long-lived
 * consumers) before any new tracks are processed. Walks every non-terminal
 * download job and tries, in order, to give it a correct terminal/in-progress
 * status:
 *
 *   1. slskd lookup — if a transfer id is recorded, ask slskd for its state and map it
 *      (handles compound states like "Completed, Succeeded" via mapTransferStateToDbStatus).
 *   2. disk-presence fallback — if slskd has lost the transfer (daemon restart / queue
 *      churn) or only reports it queued, but the candidate's file is fully on disk
 *      (basename + exact size), mark the job completed. This is what previously had to
 *      be done by hand.
 *   3. stale-orphan force-fail — a job slskd no longer knows about, with no file on
 *      disk, that hasn't moved in STALE_NON_TERMINAL_MS, is force-failed so it stops
 *      showing as "active" forever.
 *
 * A job slskd still tracks as Queued/Initializing is left untouched (it's legitimately
 * waiting for a peer upload slot) — only genuinely orphaned rows are aged out.
 *
 * Boundary note: this sweep does NOT update sibling rows when one of a track's jobs
 * completes. Each row is reconciled independently. Persistence goes through the
 * `JobStore` port (`deps.jobs`) — never a concrete store.
 */
import {assertOwner} from '../utils/assert-owner.js'
import {mapTransferStateToDbStatus} from './transfer-state-map.js'
import {reconstructLocalPath} from './reconstruct-local-path.js'
import {findCompletedFileOnDisk, remoteBasename} from './find-completed-file.js'
import type {OrchestratorDeps, ReconcileReport} from './types.js'

/** A non-terminal job with no live slskd record and no file on disk is force-failed
 *  once it has not been updated for this long. Keeps "active" status honest. */
const STALE_NON_TERMINAL_MS = 6 * 60 * 60 * 1000 // 6 hours

export async function reconcileNonTerminalJobs(deps: OrchestratorDeps): Promise<ReconcileReport> {
  assertOwner(deps.ownerUserId, deps.ownerUserId)

  const rows = await deps.jobs.findNonTerminalJobs(deps.ownerUserId)
  const report: ReconcileReport = {
    rowsExamined: rows.length,
    rowsUpdated: 0,
    rowsFailedLookup: 0,
    rowsRecoveredFromDisk: 0,
    rowsFailedByAge: 0,
  }
  const now = Date.now()

  for (const row of rows) {
    let resolved = false
    let slskdKnown = false // true once slskd confirms it still tracks this transfer

    // 1. slskd lookup
    if (row.chosenUsername !== null && row.slskdTransferId !== null) {
      try {
        const transfer = await deps.slskd.getTransfer(row.chosenUsername, row.slskdTransferId)
        slskdKnown = true
        const mapped = mapTransferStateToDbStatus(transfer.state)
        if (mapped.unknown) {
          deps.logger.warn({jobId: row.id, slskdState: transfer.state}, 'reconciliation: unknown slskd transfer state')
        }
        switch (mapped.action) {
          case 'leave':
            break // unknown/compound state — slskd still has it; fall through to disk check
          case 'mark-queued':
            // Waiting in the peer's upload queue — correct any stale 'downloading' back
            // to 'matched' (requested). slskd still tracks it, so don't disk-check/age-fail.
            if (row.status !== 'matched') {
              await deps.jobs.updateJobStatus({userId: deps.ownerUserId, id: row.id, status: 'matched'})
              report.rowsUpdated++
            }
            resolved = true
            break
          case 'mark-failed':
            await deps.jobs.updateJobStatus({userId: deps.ownerUserId, id: row.id, status: 'failed'})
            report.rowsUpdated++
            resolved = true
            break
          case 'mark-downloading':
            if (row.status !== 'downloading') {
              await deps.jobs.updateJobStatus({userId: deps.ownerUserId, id: row.id, status: 'downloading'})
              report.rowsUpdated++
            }
            resolved = true
            break
          case 'mark-completed': {
            const localPath = reconstructLocalPath(deps.config.downloadsRoot, transfer)
            const completedAt = transfer.endedAt ? new Date(transfer.endedAt) : new Date()
            await deps.jobs.markCompleted({userId: deps.ownerUserId, id: row.id, localFilePath: localPath, completedAt})
            report.rowsUpdated++
            resolved = true
            break
          }
        }
      } catch (err) {
        deps.logger.warn({err, jobId: row.id}, 'reconciliation: slskd lookup failed')
        report.rowsFailedLookup++
      }
    }

    // 2. disk-presence fallback — slskd lost it (or only has it queued) but the file
    //    is fully on disk. Requires the candidate's exact byte size to avoid false hits.
    if (!resolved && row.candidate) {
      const base = remoteBasename(row.candidate.filename)
      const path = await findCompletedFileOnDisk(deps.config.downloadsRoot, base, Number(row.candidate.sizeBytes))
      if (path) {
        await deps.jobs.markCompleted({userId: deps.ownerUserId, id: row.id, localFilePath: path, completedAt: new Date()})
        report.rowsUpdated++
        report.rowsRecoveredFromDisk++
        resolved = true
        deps.logger.info({jobId: row.id, path}, 'reconciliation: recovered completed file from disk')
      }
    }

    // 3. stale-orphan force-fail — only when slskd has no live record (lookup failed or
    //    no transfer id) AND no file was found AND the row has gone stale. Jobs slskd
    //    still tracks as queued are left to keep waiting.
    if (!resolved && !slskdKnown && (now - row.updatedAt.getTime()) >= STALE_NON_TERMINAL_MS) {
      await deps.jobs.updateJobStatus({userId: deps.ownerUserId, id: row.id, status: 'failed'})
      report.rowsUpdated++
      report.rowsFailedByAge++
      deps.logger.info({jobId: row.id, ageMs: now - row.updatedAt.getTime()}, 'reconciliation: force-failed stale orphan')
    }
  }

  deps.logger.info(report, 'reconciliation pass complete')
  return report
}
