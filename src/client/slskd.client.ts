/**
 * Typed slskd HTTP client.
 *
 * A single typed entry point for every Soulseek interaction (search, transfers,
 * polling) with `X-API-Key` auth sourced from a Zod-validated env, never the raw
 * environment object.
 *
 * Security note: the API key value never appears in error messages, stack traces, or
 * thrown payloads. Error strings carry only HTTP `method`, `path`, `status`, and
 * `statusText` — verified by code inspection.
 *
 * Owner gating lives at the orchestrator entry, NOT inside the client. The client is
 * a transport primitive; any caller that holds it can talk to slskd.
 */
import axios from 'axios'
import * as z from 'zod'
import type {
  EnqueueRequestItem,
  SearchCreated,
  SearchStatus,
  SlskdResponse,
  Transfer,
} from './types.js'

/** Zod env schema for the slskd connection. */
export const slskdEnvSchema = z.object({
  SLSKD_BASE_URL: z.url().default('http://127.0.0.1:5030'),
  SLSKD_API_KEY: z.string().min(1, 'SLSKD_API_KEY required'),
})

/** Validated env shape for `createSlskdClient`. Use this when overriding env in REPL/tests. */
export type SlskdEnv = z.infer<typeof slskdEnvSchema>

/**
 * Public surface of the slskd HTTP client. Covers the entire Soulseek interaction
 * set the toolkit needs:
 *
 * - `search` / `getSearchState` / `getResponses` / `deleteSearch` — search lifecycle
 * - `enqueueDownload` / `getTransfer` / `listDownloadsForUser` / `listAllDownloads` /
 *   `cancelTransfer` — transfer lifecycle
 *
 * No retry logic, no response Zod validation, no polling helpers — those are
 * orchestrator concerns. This is a thin transport.
 */
export interface SlskdClient {
  /**
   * Start a search. `query` becomes `searchText` in the slskd request; slskd assigns
   * the search id (we deliberately do not pre-generate UUIDs to avoid coupling).
   */
  search(query: string, opts?: {searchTimeout?: number}): Promise<SearchCreated>
  /** Get the current state + counts of a search. */
  getSearchState(id: string): Promise<SearchStatus>
  /** Get the per-peer responses for a search. */
  getResponses(id: string): Promise<SlskdResponse[]>
  /** Delete a search from slskd (removes it from slskd's search list). */
  deleteSearch(id: string): Promise<void>
  /**
   * Enqueue one or more downloads from a single peer. Returns when slskd accepts the request.
   *
   * REPL spike output (slskd 0.22.4, run 2026-05-22):
   *   POST /api/v0/transfers/downloads/{user} returned: HTTP 201 Created, empty body
   *   (Content-Length 0). Therefore this method stays `Promise<void>` and callers
   *   discover the slskd-assigned Transfer.id by listing the peer's downloads and
   *   matching on filename (see `discoverTransferId` in
   *   `orchestrator/discover-transfer-id.ts`).
   */
  enqueueDownload(username: string, files: EnqueueRequestItem[]): Promise<void>
  /** Get a single transfer's current state. */
  getTransfer(username: string, id: string): Promise<Transfer>
  /**
   * List all downloads for a single peer. Used by `discoverTransferId` after `enqueueDownload`
   * returns 201/no-body to look up the slskd-assigned `Transfer.id`.
   *
   * REPL spike output (slskd 0.22.4, run 2026-05-22):
   *   GET /api/v0/transfers/downloads/{user} returned:
   *     { "username": "justasillywolfy",
   *       "directories": [{ "directory": "music\\Daft Punk\\Alive 2007", "fileCount": 1,
   *                         "files": [{ "id": "25a218a6-...", "filename": "...flac",
   *                                     "state": "Completed, Succeeded", ... }] }] }
   *   The transfer list is nested under `directories[].files[]` — `normalizeDownloadsResponse`
   *   flattens. A flat-array shape is also accepted defensively in case slskd ever changes.
   */
  listDownloadsForUser(username: string): Promise<Transfer[]>
  /**
   * List downloads across ALL peers (slskd's global `GET /api/v0/transfers/downloads`,
   * no `{user}` segment). Returns one entry per peer with that peer's flattened
   * transfers. Used by consumers that render a global downloads list.
   */
  listAllDownloads(): Promise<Array<{username: string; transfers: Transfer[]}>>
  /**
   * Cancel a transfer. With `{remove: true}` it also removes the entry from slskd's
   * transfer list (`?remove=true`) — used by "Remove" actions; plain cancel
   * just stops it (the cancelled entry lingers in slskd's list).
   */
  cancelTransfer(username: string, id: string, opts?: {remove?: boolean}): Promise<void>
}

/**
 * Normalise the GET /api/v0/transfers/downloads/{user} response into a flat `Transfer[]`.
 *
 * slskd 0.22.4 returns `{username, directories: [{directory, fileCount, files: Transfer[]}]}` —
 * verified by REPL spike on 2026-05-22. Earlier docs and some forks return a plain `Transfer[]`,
 * so the normaliser accepts both shapes and falls back to `[]` on anything else.
 */
function normalizeDownloadsResponse(data: unknown): Transfer[] {
  if (Array.isArray(data)) {
    return data as Transfer[]
  }
  if (typeof data === 'object' && data !== null && 'directories' in data) {
    const dirs = (data as {directories: unknown}).directories
    if (Array.isArray(dirs)) {
      const out: Transfer[] = []
      for (const d of dirs) {
        if (typeof d === 'object' && d !== null && 'files' in d) {
          const files = (d as {files: unknown}).files
          if (Array.isArray(files)) {
            for (const f of files) {
              out.push(f as Transfer)
            }
          }
        }
      }
      return out
    }
  }
  return []
}

/**
 * Build an error for a non-2xx slskd response.
 *
 * Accepts ONLY `(method, path, status, statusText)` — axios's response object, its
 * `data`, and its `config` (which holds the request headers including `X-API-Key`)
 * MUST NOT be passed in. This is the single source of error messages in the client;
 * every method routes failures through here.
 */
function throwHttpError(method: string, path: string, status: number, statusText: string): never {
  throw new Error(`slskd ${method} ${path} failed: ${status} ${statusText}`)
}

/**
 * Create a typed slskd HTTP client.
 *
 * @param env Optional pre-validated env. When omitted, reads + validates `SLSKD_BASE_URL`
 *            and `SLSKD_API_KEY` from `process.env`. Pass an explicit `env` in REPL /
 *            test code to override.
 *
 * @returns A `SlskdClient` whose every request carries `X-API-Key: <SLSKD_API_KEY>`.
 *          10-second timeout per request; `validateStatus: () => true` so non-2xx
 *          surfaces as a thrown `Error` (via `throwHttpError`) rather than an axios reject.
 */
export function createSlskdClient(env?: SlskdEnv): SlskdClient {
  const cfg = env ?? slskdEnvSchema.parse(process.env)

  const http = axios.create({
    baseURL: cfg.SLSKD_BASE_URL,
    headers: {'X-API-Key': cfg.SLSKD_API_KEY},
    timeout: 10_000,
    // We assert non-2xx ourselves via throwHttpError; never throw inside the axios layer.
    validateStatus: () => true,
  })

  return {
    async search(query, opts?: {searchTimeout?: number}) {
      const path = '/api/v0/searches'
      const body: Record<string, unknown> = {
        searchText: query,
        fileLimit: 10_000,
        filterResponses: true,
      }
      if (opts?.searchTimeout !== undefined) {
        body['searchTimeout'] = opts.searchTimeout
      }
      const res = await http.post<SearchCreated>(path, body)
      if (res.status < 200 || res.status >= 300) {
        throwHttpError('POST', path, res.status, res.statusText)
      }
      return res.data
    },

    async getSearchState(id) {
      const path = `/api/v0/searches/${encodeURIComponent(id)}`
      const res = await http.get<SearchStatus>(path)
      if (res.status < 200 || res.status >= 300) {
        throwHttpError('GET', path, res.status, res.statusText)
      }
      return res.data
    },

    async getResponses(id) {
      const path = `/api/v0/searches/${encodeURIComponent(id)}/responses`
      const res = await http.get<SlskdResponse[]>(path)
      if (res.status < 200 || res.status >= 300) {
        throwHttpError('GET', path, res.status, res.statusText)
      }
      return res.data
    },

    async deleteSearch(id) {
      const path = `/api/v0/searches/${encodeURIComponent(id)}`
      const res = await http.delete(path)
      if (res.status < 200 || res.status >= 300) {
        throwHttpError('DELETE', path, res.status, res.statusText)
      }
    },

    async enqueueDownload(username, files) {
      const path = `/api/v0/transfers/downloads/${encodeURIComponent(username)}`
      const res = await http.post(path, files)
      if (res.status < 200 || res.status >= 300) {
        throwHttpError('POST', path, res.status, res.statusText)
      }
    },

    async getTransfer(username, id) {
      const path = `/api/v0/transfers/downloads/${encodeURIComponent(username)}/${encodeURIComponent(id)}`
      const res = await http.get<Transfer>(path)
      if (res.status < 200 || res.status >= 300) {
        throwHttpError('GET', path, res.status, res.statusText)
      }
      return res.data
    },

    async listDownloadsForUser(username) {
      const path = `/api/v0/transfers/downloads/${encodeURIComponent(username)}`
      const res = await http.get<unknown>(path)
      if (res.status < 200 || res.status >= 300) {
        throwHttpError('GET', path, res.status, res.statusText)
      }
      return normalizeDownloadsResponse(res.data)
    },

    async listAllDownloads() {
      const path = `/api/v0/transfers/downloads`
      const res = await http.get<unknown>(path)
      if (res.status < 200 || res.status >= 300) {
        throwHttpError('GET', path, res.status, res.statusText)
      }
      const data = res.data
      if (!Array.isArray(data)) return []
      return data
        .map((entry) => ({
          username: typeof (entry as {username?: unknown}).username === 'string' ? (entry as {username: string}).username : '',
          transfers: normalizeDownloadsResponse(entry),
        }))
        .filter((e) => e.username !== '')
    },

    async cancelTransfer(username, id, opts) {
      const qs = opts?.remove ? '?remove=true' : ''
      const path = `/api/v0/transfers/downloads/${encodeURIComponent(username)}/${encodeURIComponent(id)}${qs}`
      const res = await http.delete(path)
      if (res.status < 200 || res.status >= 300) {
        throwHttpError('DELETE', path, res.status, res.statusText)
      }
    },
  }
}
