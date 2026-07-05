import type {Transfer} from '../client/types.js'

/**
 * Reconstruct the slskd local file path from a Completed Transfer.
 *
 * slskd stores files at <downloads_root>/<basename(dirname(remote_filename))>/<basename(remote_filename)>.
 * The peer username is NOT part of the path (verified against slskd 0.22.4 source).
 * Remote filenames use Windows-style backslashes regardless of OS; normalize to '/'
 * before splitting.
 *
 * Collision suffix (_NNNNNN.ext) is not modeled here — consumers handle
 * file-missing at read time.
 */
export function reconstructLocalPath(downloadsRoot: string, transfer: Pick<Transfer, 'filename'>): string {
  const normalized = transfer.filename.replace(/\\/g, '/')
  const parts = normalized.split('/')
  const remoteBasename = parts[parts.length - 1] ?? ''
  const remoteParent = parts.length >= 2 ? parts[parts.length - 2] ?? '' : ''
  return `${downloadsRoot}/${remoteParent}/${remoteBasename}`
}
