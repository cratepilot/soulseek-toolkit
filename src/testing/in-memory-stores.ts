/**
 * In-memory reference implementations of the orchestrator ports.
 *
 * For unit tests and REPL sessions — no persistence across processes. Also the
 * canonical example of what a `JobStore` / `SearchStore` / `IgnoredPeerStore`
 * implementation must do (id assignment, updatedAt maintenance, terminal-status
 * exclusion in `findNonTerminalJobs`).
 */
import type {
  CreateJobArgs,
  DownloadJobStatus,
  IgnoredPeerStore,
  InsertFailedSearchArgs,
  InsertSearchArgs,
  JobStore,
  Logger,
  PersistedSearch,
  ReconcileJobRow,
  SearchStore,
} from '../orchestrator/ports.js'

// --- Logger ---

/** A `Logger` that discards everything. `child()` returns itself. */
export function createNoopLogger(): Logger {
  const logger: Logger = {
    info: () => {},
    warn: () => {},
    error: () => {},
    child: () => logger,
  }
  return logger
}

// --- JobStore ---

/** Full job record kept by `InMemoryJobStore`. Superset of `ReconcileJobRow`. */
export interface InMemoryJobRecord {
  id: string
  userId: string
  trackId: string
  trackSearchId: string
  candidateId: string
  slskdSearchId: string
  chosenUsername: string | null
  chosenFilename: string
  chosenFormat: string
  chosenBitrate: number | null
  status: DownloadJobStatus | 'deleted'
  slskdTransferId: string | null
  localFilePath: string | null
  completedAt: Date | null
  updatedAt: Date
  /** Linked candidate for the reconcile disk-fallback; null when not seeded. */
  candidate: {filename: string, sizeBytes: bigint} | null
}

const TERMINAL_STATUSES = new Set<string>(['completed', 'failed', 'skipped', 'deleted'])

export class InMemoryJobStore implements JobStore {
  readonly jobs: InMemoryJobRecord[] = []
  private seq = 0

  /** Test helper: insert a fully-specified job row (defaults fill the rest). */
  seed(row: Partial<InMemoryJobRecord> & {userId: string}): InMemoryJobRecord {
    const record: InMemoryJobRecord = {
      id: row.id ?? `job-${++this.seq}`,
      userId: row.userId,
      trackId: row.trackId ?? 'track-1',
      trackSearchId: row.trackSearchId ?? 'search-1',
      candidateId: row.candidateId ?? 'cand-1',
      slskdSearchId: row.slskdSearchId ?? 'slskd-search-1',
      chosenUsername: row.chosenUsername ?? null,
      chosenFilename: row.chosenFilename ?? 'music\\dir\\file.flac',
      chosenFormat: row.chosenFormat ?? 'flac',
      chosenBitrate: row.chosenBitrate ?? null,
      status: row.status ?? 'matched',
      slskdTransferId: row.slskdTransferId ?? null,
      localFilePath: row.localFilePath ?? null,
      completedAt: row.completedAt ?? null,
      updatedAt: row.updatedAt ?? new Date(),
      candidate: row.candidate ?? null,
    }
    this.jobs.push(record)
    return record
  }

  private byId(id: string): InMemoryJobRecord {
    const row = this.jobs.find(j => j.id === id)
    if (row === undefined) throw new Error(`InMemoryJobStore: no job with id ${id}`)
    return row
  }

  async createJobRow(args: CreateJobArgs): Promise<{id: string}> {
    const record = this.seed({
      userId: args.userId,
      trackId: args.trackId,
      trackSearchId: args.trackSearchId,
      candidateId: args.candidateId,
      slskdSearchId: args.slskdSearchId,
      chosenUsername: args.chosenUsername,
      chosenFilename: args.chosenFilename,
      chosenFormat: args.chosenFormat,
      chosenBitrate: args.chosenBitrate,
      status: args.status,
    })
    return {id: record.id}
  }

  async updateJobStatus(args: {userId: string, id: string, status: DownloadJobStatus}): Promise<void> {
    const row = this.byId(args.id)
    row.status = args.status
    row.updatedAt = new Date()
  }

  async setSlskdTransferId(args: {userId: string, id: string, slskdTransferId: string}): Promise<void> {
    const row = this.byId(args.id)
    row.slskdTransferId = args.slskdTransferId
    row.updatedAt = new Date()
  }

  async markCompleted(args: {userId: string, id: string, localFilePath: string, completedAt: Date}): Promise<void> {
    const row = this.byId(args.id)
    row.status = 'completed'
    row.localFilePath = args.localFilePath
    row.completedAt = args.completedAt
    row.updatedAt = new Date()
  }

  async findNonTerminalJobs(ownerUserId: string): Promise<ReconcileJobRow[]> {
    return this.jobs
      .filter(j => j.userId === ownerUserId && !TERMINAL_STATUSES.has(j.status))
      .map(j => ({
        id: j.id,
        status: j.status,
        chosenUsername: j.chosenUsername,
        slskdTransferId: j.slskdTransferId,
        updatedAt: j.updatedAt,
        candidate: j.candidate,
      }))
  }
}

// --- SearchStore ---

/** Full search record kept by `InMemorySearchStore`. */
export interface InMemorySearchRecord {
  id: string
  userId: string
  trackId: string
  queryText: string
  slskdSearchId: string | null
  skipReason: string | null
  triggeredBy: 'auto' | 'manual'
  candidates: PersistedSearch['candidates']
  rejectedCount: number
  lockedCount: number
}

export class InMemorySearchStore implements SearchStore {
  readonly searches: InMemorySearchRecord[] = []
  private searchSeq = 0
  private candidateSeq = 0

  async findLatestSlskdSearchId(args: {userId: string, trackId: string}): Promise<string | null> {
    for (let i = this.searches.length - 1; i >= 0; i--) {
      const s = this.searches[i]
      if (s !== undefined && s.userId === args.userId && s.trackId === args.trackId && s.slskdSearchId !== null) {
        return s.slskdSearchId
      }
    }
    return null
  }

  async insertSearchWithCandidates(args: InsertSearchArgs): Promise<PersistedSearch> {
    const id = `search-${++this.searchSeq}`
    const candidates = args.ranked.map(c => ({...c, dbId: `cand-${++this.candidateSeq}`}))
    this.searches.push({
      id,
      userId: args.userId,
      trackId: args.trackId,
      queryText: args.queryText,
      slskdSearchId: args.slskdSearchId,
      skipReason: args.skipReason,
      triggeredBy: args.triggeredBy ?? 'auto',
      candidates,
      rejectedCount: args.rejected.length,
      lockedCount: args.locked.length,
    })
    return {id, candidates}
  }

  async insertFailedSearchRow(args: InsertFailedSearchArgs): Promise<{id: string}> {
    const id = `search-${++this.searchSeq}`
    this.searches.push({
      id,
      userId: args.userId,
      trackId: args.trackId,
      queryText: args.queryText,
      slskdSearchId: null,
      skipReason: args.skipReason,
      triggeredBy: args.triggeredBy ?? 'auto',
      candidates: [],
      rejectedCount: 0,
      lockedCount: 0,
    })
    return {id}
  }
}

// --- IgnoredPeerStore ---

export class InMemoryIgnoredPeerStore implements IgnoredPeerStore {
  private readonly usernames: Set<string>

  constructor(usernames: Iterable<string> = []) {
    this.usernames = new Set(usernames)
  }

  add(username: string): void {
    this.usernames.add(username)
  }

  async getIgnoredPeerUsernames(): Promise<Set<string>> {
    return new Set(this.usernames)
  }
}
