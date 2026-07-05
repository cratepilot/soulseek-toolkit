// soulseek-toolkit — Soulseek download engine.
// Typed slskd client + candidate ranker + download orchestrator behind storage ports.

// --- slskd client ---

export {
  createSlskdClient,
  slskdEnvSchema,
  type SlskdClient,
  type SlskdEnv,
} from './client/slskd.client.js'

export type {
  SlskdFile,
  SlskdResponse,
  SearchState,
  SearchCreated,
  SearchStatus,
  TransferState,
  Transfer,
  EnqueueRequestItem,
} from './client/types.js'

// --- ranker ---

export {
  buildQuery,
  stripMixLabels,
} from './ranker/build-query.js'

export {
  passesFilter,
  normalizeToTokens,
  splitArtists,
  type FilterOutcome,
} from './ranker/filter.js'

export {
  rank,
  tierFor,
} from './ranker/rank.js'

export {
  TIERS,
  DEFAULT_RANKER_CONFIG,
  type RankerConfig,
  type Tier,
  type SkipReason,
  type TrackInput,
  type Candidate,
  type RawCandidate,
  type RankResult,
} from './ranker/types.js'

// --- orchestrator ports + types ---

export {
  type Logger,
  type LogFn,
  type JobStore,
  type SearchStore,
  type IgnoredPeerStore,
  type DownloadJobStatus,
  type CreateJobArgs,
  type ReconcileJobRow,
  type TriggeredBy,
  type InsertSearchArgs,
  type InsertFailedSearchArgs,
  type PersistedSearch,
} from './orchestrator/ports.js'

export {
  type TrackForDownload,
  type OrchestratorDeps,
  type OrchestratorConfig,
  type AttemptState,
  type TrackOutcome,
  type ReconcileReport,
} from './orchestrator/types.js'

// --- orchestrator ---

export {
  orchestrateTrack,
} from './orchestrator/parallel-trigger.js'

export {
  runTrackSearch,
  type TrackSearchResult,
  type SearchSkipReason,
  type RunSearchOpts,
} from './orchestrator/run-search.js'

export {
  downloadCandidate,
  type DownloadCandidateArgs,
  type DownloadCandidateOutcome,
} from './orchestrator/download-candidate.js'

export {
  reconcileNonTerminalJobs,
} from './orchestrator/reconcile.js'

export {
  discoverTransferId,
  type DiscoverTransferIdOpts,
} from './orchestrator/discover-transfer-id.js'

export {
  mapTransferStateToDbStatus,
  type DbAction,
} from './orchestrator/transfer-state-map.js'

export {
  isAttemptStalled,
} from './orchestrator/stall-detector.js'

export {
  reconstructLocalPath,
} from './orchestrator/reconstruct-local-path.js'

export {
  findCompletedFileOnDisk,
  remoteBasename,
} from './orchestrator/find-completed-file.js'

// --- env + CLI helpers ---

export {
  workerEnvSchema,
  type WorkerEnv,
} from './env.js'

export {
  parseArgs,
  type CliArgs,
} from './cli/parse-args.js'

export {
  SINCE_PRESETS,
  type SincePreset,
  parseSince,
  sinceToDate,
} from './cli/since.js'

// --- utils ---

export {sleep} from './utils/sleep.js'
export {runPool} from './utils/promise-pool.js'
export {assertOwner} from './utils/assert-owner.js'

// --- testing (in-memory port implementations) ---

export {
  createNoopLogger,
  InMemoryJobStore,
  InMemorySearchStore,
  InMemoryIgnoredPeerStore,
  type InMemoryJobRecord,
  type InMemorySearchRecord,
} from './testing/in-memory-stores.js'
