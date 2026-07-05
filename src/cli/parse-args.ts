/**
 * CLI argument parser for download runs.
 *
 * Raw process.argv munging — zero deps. Supports:
 *   --since <preset|iso>   (REQUIRED — no default)
 *   --since=<preset|iso>   (also accepted)
 *   --dry-run              (optional boolean flag)
 *
 * Throws on:
 *   - unknown argument
 *   - missing --since
 *   - invalid --since value (delegated to parseSince)
 */
import {parseSince, type SincePreset} from './since.js'

export interface CliArgs {
  since: SincePreset | Date
  dryRun: boolean
}

export function parseArgs(argv: string[]): CliArgs {
  let since: string | undefined
  let dryRun = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') {
      dryRun = true
    } else if (a === '--since') {
      since = argv[++i]
    } else if (a !== undefined && a.startsWith('--since=')) {
      since = a.slice('--since='.length)
    } else if (a !== undefined) {
      throw new Error(`unknown argument: ${a}`)
    }
  }
  if (since === undefined) {
    throw new Error('--since is required (e.g. --since 30d)')
  }
  return {since: parseSince(since), dryRun}
}
