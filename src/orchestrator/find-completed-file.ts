import {readdir, stat} from 'node:fs/promises'
import {join}          from 'node:path'

/**
 * Search the downloads tree for a finished file matching `basename` AND `expectedSize`
 * exactly. Used by the reconcile sweep to recover jobs whose slskd transfer was lost
 * (daemon restart / queue churn) but whose file is fully on disk.
 *
 * Matching on basename + exact byte size avoids false positives — size alone collides
 * across unrelated tracks; basename alone matches partially-downloaded files.
 * Returns the absolute path of the first match, or null.
 */
export async function findCompletedFileOnDisk(
  downloadsRoot: string,
  basename: string,
  expectedSize: number,
): Promise<string | null> {
  const stack: string[] = [downloadsRoot]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries
    try {
      entries = await readdir(dir, {withFileTypes: true})
    } catch {
      continue // unreadable dir — skip
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.name === basename) {
        try {
          const s = await stat(full)
          if (s.size === expectedSize) return full
        } catch {
          // raced/removed between readdir and stat — ignore
        }
      }
    }
  }
  return null
}

/** Last path segment of a peer-supplied (often Windows-style) path. */
export function remoteBasename(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/')
  return parts[parts.length - 1] ?? path
}
