/**
 * Homegrown promise pool. 15-line concurrency limiter. Preserves input
 * order in the result array. Used by download CLIs to gate a parallelism
 * envelope around orchestrateTrack — per-track parallel-trigger fanout
 * stacks within each slot.
 *
 * Not p-limit: zero new dependencies, on purpose.
 */
export async function runPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  const queue = items.map((item, idx) => ({item, idx}))
  const next = async (): Promise<void> => {
    const entry = queue.shift()
    if (entry === undefined) return
    results[entry.idx] = await worker(entry.item)
    await next()
  }
  const active: Promise<void>[] = []
  for (let i = 0; i < Math.min(concurrency, items.length); i++) {
    active.push(next())
  }
  await Promise.all(active)
  return results
}
