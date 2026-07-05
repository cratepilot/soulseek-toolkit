/**
 * Typed shapes for the slskd HTTP API.
 *
 * Mirrors slskd 0.22.x Swagger; widen if a real-call REPL session reveals additional
 * fields the consumer cares about. Source of truth: `.planning/research/SOULSEEK.md`.
 *
 * Pure type module — NO runtime code. Safe to import from anywhere in the slsk module
 * (no circular-dep risk; ranker plan 02-02 imports `SlskdResponse` / `SlskdFile` from here).
 */

/**
 * Single file entry inside a peer's search response.
 *
 * `length` is reported in **seconds** (load-bearing for the ranker's ±2 s length math).
 * Optional fields are absent on lossless peer reports and on some lightweight clients.
 */
export interface SlskdFile {
  filename: string
  size: number
  bitRate?: number
  length?: number
  sampleRate?: number
  code?: number
  bitDepth?: number
}

/**
 * One peer's response to a search request. `files[]` originates from an untrusted
 * Soulseek peer — consumers must treat every field defensively.
 */
export interface SlskdResponse {
  username: string
  fileCount: number
  files: SlskdFile[]
  hasFreeUploadSlot: boolean
  queueLength: number
  uploadSpeed: number
  lockedFiles?: SlskdFile[]
  lockedFileCount?: number
}

/** slskd search lifecycle. */
export type SearchState = 'InProgress' | 'Completed' | 'Cancelled'

/**
 * Response body of `POST /api/v0/searches`. Only the fields the client surfaces are
 * declared here — slskd's full Swagger shape is wider, but those extras aren't part
 * of the public contract.
 */
export interface SearchCreated {
  id: string
  searchText: string
  state?: SearchState
}

/**
 * Response body of `GET /api/v0/searches/{id}`. Minimum shape the ranker pipeline needs;
 * widen if a future consumer wants progress metadata (e.g. `responseCount`-per-state).
 */
export interface SearchStatus {
  id: string
  searchText: string
  state: SearchState
  fileCount: number
  responseCount: number
  isComplete: boolean
}

/**
 * slskd transfer lifecycle. The orchestrator (Phase 3) maps these to the
 * `TrackDownloadJob.status` enum.
 */
export type TransferState =
  | 'Queued'
  | 'Initializing'
  | 'InProgress'
  | 'Completed'
  | 'Cancelled'
  | 'Errored'
  | 'TimedOut'
  | 'Rejected'

/**
 * Single transfer record. Returned by `GET /api/v0/transfers/downloads/{username}/{id}`.
 * Timestamps are ISO-8601 strings as emitted by slskd.
 */
export interface Transfer {
  id: string
  username: string
  filename: string
  size: number
  state: TransferState
  bytesTransferred: number
  averageSpeed: number
  startedAt?: string
  endedAt?: string | Date
}

/**
 * Body item for `POST /api/v0/transfers/downloads/{username}`. The caller picks
 * `{ filename, size }` directly from the chosen `SlskdResponse.files[]` entry.
 */
export interface EnqueueRequestItem {
  filename: string
  size: number
}
