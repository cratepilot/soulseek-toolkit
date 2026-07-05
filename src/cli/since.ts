// Single source of truth for `--since` allowed values. Consumed by download
// CLIs and parse-args.ts (validation). NO DEFAULT — `--since` is a required
// flag; explicit-flag UX preferred for cron-driven jobs.

export const SINCE_PRESETS = ['7d', '30d', '90d', 'all'] as const
export type SincePreset = typeof SINCE_PRESETS[number]
// No default value is exported. The CLI rejects missing --since at parse time.

export function parseSince(input: string): SincePreset | Date {
  if ((SINCE_PRESETS as readonly string[]).includes(input)) return input as SincePreset
  const iso = new Date(input)
  if (Number.isNaN(iso.getTime())) {
    throw new Error(`invalid --since value: ${input}; expected one of ${SINCE_PRESETS.join('|')} or ISO date`)
  }
  return iso
}

export function sinceToDate(s: SincePreset | Date, now: Date = new Date()): Date | null {
  if (s instanceof Date) return s
  if (s === 'all') return null
  const days = parseInt(s.slice(0, -1), 10)
  const d = new Date(now)
  d.setDate(d.getDate() - days)
  return d
}
