import {mapTransferStateToDbStatus} from './transfer-state-map.js'
import type {AttemptState} from './types.js'

/**
 * True when an attempt has been stuck in a non-progressing state for at least
 * `thresholdMs` since polling began. Non-progressing = queued/initializing (or an
 * unknown/compound state we can't classify); once a transfer reaches InProgress it
 * is actively downloading and never considered stalled. Decided via the shared
 * state map so compound slskd states ("Queued, Remotely") are handled correctly.
 */
export function isAttemptStalled(a: AttemptState, thresholdMs: number, now: number): boolean {
  if (a.lastObservedState === null) return false
  const {action} = mapTransferStateToDbStatus(a.lastObservedState)
  // Progressing or already terminal → not stalled.
  if (action === 'mark-downloading' || action === 'mark-completed' || action === 'mark-failed') return false
  // 'mark-queued' or unknown 'leave' → non-progressing; stalled once past threshold.
  return (now - a.startedPollingAt) >= thresholdMs
}
