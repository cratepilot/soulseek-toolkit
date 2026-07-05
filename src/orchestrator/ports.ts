/**
 * Port contracts for the download orchestrator.
 *
 * These interfaces are the persistence + logging seam of the download engine:
 * orchestrator modules consume ONLY these contracts, never a concrete store.
 * Consumers implement them over their own persistence (any ORM, SQLite, JSON,
 * in-memory — see `../testing/in-memory-stores.ts` for reference fakes).
 */
import type {Candidate, RawCandidate, SkipReason} from '../ranker/types.js'

// --- Logger ---

/** Pino-compatible log method: `(mergeObject, message?)` or `(message)`. */
export interface LogFn {
  (obj: unknown, msg?: string): void
  (msg: string): void
}

/**
 * Minimal structural subset of pino's `Logger` — exactly the methods the engine
 * calls. Any pino logger satisfies it; non-pino consumers can implement it
 * directly. Do NOT widen this to pino's full type and do NOT add a `pino`
 * dependency to `packages/slsk` — the engine owns this contract.
 */
export interface Logger {
  info: LogFn
  warn: LogFn
  error: LogFn
  child(bindings: Record<string, unknown>): Logger
}

// --- JobStore ---

export type DownloadJobStatus = 'pending' | 'searching' | 'matched' | 'downloading' | 'completed' | 'failed' | 'skipped'

export interface CreateJobArgs {
  userId: string
  trackId: string
  trackSearchId: string
  candidateId: string
  slskdSearchId: string
  chosenUsername: string
  chosenFilename: string
  // Raw lowercase format/extension — persisted to the free-string `chosen_format`
  // column. Rejected-bucket candidates carry arbitrary extensions, so this is a
  // plain string (matches DownloadCandidateArgs.format), not the 4-value tier union.
  chosenFormat: string
  chosenBitrate: number | null
  status: DownloadJobStatus
}

/** Row shape for the reconcile sweep — includes the linked candidate (for disk-match
 *  recovery) and updatedAt (for the stale-orphan force-fail). */
export interface ReconcileJobRow {
  id: string
  status: string
  chosenUsername: string | null
  slskdTransferId: string | null
  updatedAt: Date
  candidate: {filename: string, sizeBytes: bigint} | null
}

/** Persistence port for TrackDownloadJob rows. */
export interface JobStore {
  createJobRow(args: CreateJobArgs): Promise<{id: string}>
  updateJobStatus(args: {userId: string, id: string, status: DownloadJobStatus}): Promise<void>
  setSlskdTransferId(args: {userId: string, id: string, slskdTransferId: string}): Promise<void>
  markCompleted(args: {userId: string, id: string, localFilePath: string, completedAt: Date}): Promise<void>
  /**
   * All non-terminal jobs for the owner (regardless of whether a slskd transfer id
   * was persisted). Used by the reconcile sweep. `deleted` is excluded — a deleted
   * file must never be resurrected.
   */
  findNonTerminalJobs(ownerUserId: string): Promise<ReconcileJobRow[]>
}

// --- SearchStore ---

export type TriggeredBy = 'auto' | 'manual'

export interface InsertSearchArgs {
  userId: string
  trackId: string
  queryText: string
  slskdSearchId: string
  ranked: Candidate[]
  rejected: RawCandidate[]
  locked: RawCandidate[]
  skipReason: SkipReason | null
  triggeredBy?: TriggeredBy
}

export interface PersistedSearch {
  id: string
  candidates: Array<Candidate & {dbId: string}>
}

export interface InsertFailedSearchArgs {
  userId: string
  trackId: string
  queryText: string
  skipReason: 'no_responses'
  triggeredBy?: TriggeredBy
}

/** Persistence port for TrackSearch + candidate rows. */
export interface SearchStore {
  /** slskd search id of the track's most recent search, or null when none exists. */
  findLatestSlskdSearchId(args: {userId: string, trackId: string}): Promise<string | null>
  insertSearchWithCandidates(args: InsertSearchArgs): Promise<PersistedSearch>
  insertFailedSearchRow(args: InsertFailedSearchArgs): Promise<{id: string}>
}

// --- IgnoredPeerStore ---

/** Persistence port for the owner-managed global peer blacklist. */
export interface IgnoredPeerStore {
  /** The blacklist as a Set for O(1) membership checks. */
  getIgnoredPeerUsernames(): Promise<Set<string>>
}
