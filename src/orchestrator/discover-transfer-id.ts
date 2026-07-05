// REPL spike output (slskd 0.22.4, run 2026-05-22):
//   POST /api/v0/transfers/downloads/{user} returned: HTTP 201 Created with EMPTY body
//   (Content-Length 0). Verified by curl POST against `justasillywolfy` for a real
//   `.flac` filename observed from a prior /searches/{id}/responses call.
//
//   GET /api/v0/transfers/downloads/{user} (the discovery endpoint) returned:
//     { "username": "<peer>",
//       "directories": [
//         { "directory": "music\\Daft Punk\\Alive 2007",
//           "fileCount": 1,
//           "files": [{ "id": "25a218a6-88bf-4928-80df-75bffb68142f",
//                       "filename": "music\\Daft Punk\\Alive 2007\\1-08 ... .flac",
//                       "state": "Completed, Succeeded", "size": 50852366,
//                       "startedAt": "...Z", "endedAt": "...Z",
//                       "bytesTransferred": 50852366, ... }] }] }
//
//   Therefore this Q2 outcome is **Branch B**: enqueueDownload stays Promise<void>,
//   the orchestrator calls discoverTransferId() right after enqueue to map
//   (peer, filename) -> slskd-assigned Transfer.id by list-and-match.
//
//   Known limitation (T-03-09 accepted): if two concurrent attempts enqueue the same
//   (peer, filename), this helper returns the first match. Single-owner / single-track
//   parallelism guarantees this cannot happen for the same TrackDownloadJob attempt.

import type {SlskdClient} from '../client/slskd.client.js'
import {sleep} from '../utils/sleep.js'

export interface DiscoverTransferIdOpts {
  retries?: number
  retryDelayMs?: number
}

/**
 * Resolve the slskd-assigned `Transfer.id` for a freshly-enqueued download by listing
 * the peer's downloads and matching on exact filename equality.
 *
 * slskd usually registers the row before its POST returns (HTTP 201) but there is a
 * small race window in 0.22.x; we retry up to `opts.retries` times (default 3) with
 * `opts.retryDelayMs` between attempts (default 250 ms) using the shared `sleep`
 * helper — never inline timers.
 *
 * Throws a descriptive Error when no match is found after exhausting retries.
 */
export async function discoverTransferId(
  slskd: SlskdClient,
  peer: string,
  filename: string,
  opts?: DiscoverTransferIdOpts,
): Promise<string> {
  const retries = opts?.retries ?? 3
  const retryDelayMs = opts?.retryDelayMs ?? 250
  let lastErr: unknown
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const transfers = await slskd.listDownloadsForUser(peer)
      const match = transfers.find(t => t.filename === filename)
      if (match !== undefined) {
        return match.id
      }
    } catch (err) {
      lastErr = err
    }
    if (attempt < retries) {
      await sleep(retryDelayMs)
    }
  }
  const suffix = lastErr instanceof Error ? ` (last error: ${lastErr.message})` : ''
  throw new Error(`discoverTransferId: no matching transfer for peer=${peer} filename=${filename} after ${retries + 1} attempt(s)${suffix}`)
}
