/**
 * Runtime guard: throws if `userId` is not the owner. Pure function, no I/O.
 * Used at every public orchestrator entry point as defense in depth — how the
 * owner id is RESOLVED (env, DB, config) is the consumer's concern.
 */
export function assertOwner(userId: string, ownerUserId: string): void {
  if (userId !== ownerUserId) {
    throw new Error(`non-owner userId rejected: ${userId} !== owner`)
  }
}
