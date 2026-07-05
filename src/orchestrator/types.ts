/**
 * Pure-type module for the download orchestrator.
 *
 * No runtime code, no DB imports. Declares the ports-based dependency-injection
 * shape (`OrchestratorDeps`), the track shape the orchestrator consumes
 * (`TrackForDownload`), the per-attempt bookkeeping record (`AttemptState`),
 * runtime knobs (`OrchestratorConfig`), and the per-track outcome discriminator
 * (`TrackOutcome`) consumed by download CLIs' summary loggers.
 *
 * `Logger` is the pino-compatible subset from `./ports.js` — do NOT import
 * `Logger` from `'pino'` and do NOT add `pino` as a dependency; any pino logger
 * already satisfies the subset structurally.
 */
import type {SlskdClient} from '../client/slskd.client.js'
import type {TransferState} from '../client/types.js'
import type {RankerConfig} from '../ranker/types.js'
import type {IgnoredPeerStore, JobStore, Logger, SearchStore} from './ports.js'

/**
 * The track the orchestrator searches for and downloads. A superset of the
 * ranker's `TrackInput` (adds the caller's stable `trackId`, echoed back on
 * every outcome and persisted on job/search rows). Structurally plain so any
 * consumer row type satisfies it.
 */
export interface TrackForDownload {
  trackId: string
  title: string
  artist: string
  remix: string | null
  /** Pre-normalized search string; `buildQuery` prefers it over the raw fields. */
  copyText: string | null
  lengthMs: number | null
}

export interface OrchestratorConfig {
  dryRun: boolean
  downloadsRoot: string
  transferPollMs: number
  stallThresholdMs: number
  searchTimeoutMs: number
  searchPollMs: number
  /** Ranker thresholds/tier policy. Omit for the DJ-quality defaults. */
  rankerConfig?: RankerConfig
}

export interface OrchestratorDeps {
  slskd: SlskdClient
  logger: Logger
  ownerUserId: string
  config: OrchestratorConfig
  jobs: JobStore
  searches: SearchStore
  ignoredPeers: IgnoredPeerStore
}

export interface AttemptState {
  jobId: string
  candidateIdx: number
  peer: string
  transferId: string
  startedPollingAt: number
  lastObservedState: TransferState | null
}

export type TrackOutcome =
  | {trackId: string, kind: 'completed', winningCandidateIdx: number}
  | {trackId: string, kind: 'failed', attemptCount: number}
  | {trackId: string, kind: 'skipped', reason: string}
  | {trackId: string, kind: 'dry-run', candidatesPersisted: number}

/**
 * Result of one `reconcileNonTerminalJobs` pass. Counters are independent — a row
 * found in a `'leave'` state increments `rowsExamined` but neither `rowsUpdated`
 * nor `rowsFailedLookup`.
 */
export interface ReconcileReport {
  rowsExamined: number
  rowsUpdated: number
  rowsFailedLookup: number
  /** Jobs completed by the disk-presence fallback (slskd had lost the transfer). */
  rowsRecoveredFromDisk: number
  /** Stale orphans force-failed by age (no live slskd record, no file on disk). */
  rowsFailedByAge: number
}
