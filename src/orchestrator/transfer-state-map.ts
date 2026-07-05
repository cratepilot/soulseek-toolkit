import type {TransferState} from '../client/types.js'

/**
 * The DB-side action the orchestrator should take in response to a polled
 * slskd `TransferState`.
 *
 * - `leave`: transient state (Queued / Initializing); leave the DB status as-is.
 * - `mark-downloading`: first observation that the transfer is actively moving.
 * - `mark-completed`: terminal happy path; persist `localFilePath` + `completedAt`.
 * - `mark-failed`: any of the four terminal-error states; persist `status: 'failed'`.
 *
 * slskd actually reports COMPOUND states — `"Completed, Succeeded"`,
 * `"Completed, Errored"`, `"Queued, Remotely"`, `"Completed, Cancelled"`, etc.
 * (verified live against slskd 0.22.4). We split on the comma and decide from the
 * primary token, consulting the secondary only to tell a successful Completed from
 * a failed one. A bare/unknown/null state returns `'leave'` (the safe no-op) with
 * an `unknown` marker so the caller can log it for triage.
 */
export type DbAction = 'leave' | 'mark-queued' | 'mark-downloading' | 'mark-completed' | 'mark-failed'

export function mapTransferStateToDbStatus(state: TransferState | string | null | undefined): {action: DbAction, unknown?: true} {
  if (state === null || state === undefined) return {action: 'leave', unknown: true}

  const [primary, secondary] = String(state).split(',').map(s => s.trim())

  switch (primary) {
    case 'Queued':
    case 'Initializing':
    case 'Requested':
      // Waiting in the (usually remote) upload queue — NOT transferring. DB status
      // 'matched' means "requested, waiting"; only InProgress is true 'downloading'.
      return {action: 'mark-queued'}
    case 'InProgress':
      return {action: 'mark-downloading'}
    case 'Completed':
      // slskd carries the terminal outcome in the secondary token. Only
      // "Completed, Succeeded" (or a bare "Completed") is a real success;
      // "Completed, Errored | Cancelled | TimedOut | Rejected" is a failure.
      return secondary && secondary !== 'Succeeded'
        ? {action: 'mark-failed'}
        : {action: 'mark-completed'}
    case 'Cancelled':
    case 'Errored':
    case 'TimedOut':
    case 'Rejected':
      return {action: 'mark-failed'}
    default:
      return {action: 'leave', unknown: true}
  }
}
