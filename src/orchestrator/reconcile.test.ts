import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import type {SlskdClient} from '../client/slskd.client.js'
import type {Transfer} from '../client/types.js'
import {
  createNoopLogger,
  InMemoryIgnoredPeerStore,
  InMemoryJobStore,
  InMemorySearchStore,
} from '../testing/in-memory-stores.js'
import {reconcileNonTerminalJobs} from './reconcile.js'
import type {OrchestratorDeps} from './types.js'

const OWNER = 'owner-user'

/**
 * Build a Transfer with sensible defaults. `state` is a raw string because slskd
 * reports compound states ("Completed, Succeeded") that the literal union doesn't
 * enumerate — exactly what `mapTransferStateToDbStatus` handles at runtime.
 */
function fakeTransfer(state: string, overrides: Partial<Transfer> = {}): Transfer {
  return {
    id: 't-1',
    username: 'peer-a',
    filename: 'music\\Album\\track.flac',
    size: 100,
    state: state as Transfer['state'],
    bytesTransferred: 0,
    averageSpeed: 0,
    ...overrides,
  }
}

/** SlskdClient stub: every method throws unless overridden. */
function stubSlskd(overrides: Partial<SlskdClient>): SlskdClient {
  const reject = (name: string) => () => {
    throw new Error(`stubSlskd: unexpected call to ${name}`)
  }
  return {
    search: reject('search'),
    getSearchState: reject('getSearchState'),
    getResponses: reject('getResponses'),
    deleteSearch: reject('deleteSearch'),
    enqueueDownload: reject('enqueueDownload'),
    getTransfer: reject('getTransfer'),
    listDownloadsForUser: reject('listDownloadsForUser'),
    listAllDownloads: reject('listAllDownloads'),
    cancelTransfer: reject('cancelTransfer'),
    ...overrides,
  }
}

function makeDeps(jobs: InMemoryJobStore, slskd: SlskdClient, downloadsRoot: string): OrchestratorDeps {
  return {
    slskd,
    logger: createNoopLogger(),
    ownerUserId: OWNER,
    config: {
      dryRun: false,
      downloadsRoot,
      transferPollMs: 1,
      stallThresholdMs: 1000,
      searchTimeoutMs: 5000,
      searchPollMs: 1,
    },
    jobs,
    searches: new InMemorySearchStore(),
    ignoredPeers: new InMemoryIgnoredPeerStore(),
  }
}

describe('reconcileNonTerminalJobs (in-memory ports)', () => {
  let downloadsRoot: string

  beforeEach(async () => {
    downloadsRoot = await mkdtemp(join(tmpdir(), 'slsk-toolkit-test-'))
  })

  afterEach(async () => {
    await rm(downloadsRoot, {recursive: true, force: true})
  })

  it('marks a slskd-completed transfer as completed with reconstructed path + endedAt', async () => {
    const jobs = new InMemoryJobStore()
    const row = jobs.seed({
      userId: OWNER,
      status: 'downloading',
      chosenUsername: 'peer-a',
      slskdTransferId: 't-1',
    })
    const endedAt = '2026-07-01T10:00:00.000Z'
    const slskd = stubSlskd({
      getTransfer: async () => fakeTransfer('Completed, Succeeded', {bytesTransferred: 100, endedAt}),
    })

    const report = await reconcileNonTerminalJobs(makeDeps(jobs, slskd, downloadsRoot))

    expect(report).toMatchObject({rowsExamined: 1, rowsUpdated: 1, rowsFailedLookup: 0, rowsRecoveredFromDisk: 0, rowsFailedByAge: 0})
    expect(row.status).toBe('completed')
    expect(row.localFilePath).toBe(`${downloadsRoot}/Album/track.flac`)
    expect(row.completedAt?.toISOString()).toBe(endedAt)
  })

  it('marks a slskd-failed transfer as failed', async () => {
    const jobs = new InMemoryJobStore()
    const row = jobs.seed({userId: OWNER, status: 'downloading', chosenUsername: 'peer-a', slskdTransferId: 't-1'})
    const slskd = stubSlskd({
      getTransfer: async () => fakeTransfer('Completed, Errored'),
    })

    const report = await reconcileNonTerminalJobs(makeDeps(jobs, slskd, downloadsRoot))

    expect(report.rowsUpdated).toBe(1)
    expect(row.status).toBe('failed')
  })

  it('corrects a stale downloading row back to matched when slskd reports it queued', async () => {
    const jobs = new InMemoryJobStore()
    const row = jobs.seed({userId: OWNER, status: 'downloading', chosenUsername: 'peer-a', slskdTransferId: 't-1'})
    const slskd = stubSlskd({
      getTransfer: async () => fakeTransfer('Queued, Remotely'),
    })

    const report = await reconcileNonTerminalJobs(makeDeps(jobs, slskd, downloadsRoot))

    expect(report.rowsUpdated).toBe(1)
    expect(row.status).toBe('matched')
  })

  it('leaves a fresh orphan untouched but counts the failed lookup', async () => {
    const jobs = new InMemoryJobStore()
    const row = jobs.seed({userId: OWNER, status: 'matched', chosenUsername: 'peer-a', slskdTransferId: 't-1'})
    const slskd = stubSlskd({
      getTransfer: async () => { throw new Error('404') },
    })

    const report = await reconcileNonTerminalJobs(makeDeps(jobs, slskd, downloadsRoot))

    expect(report).toMatchObject({rowsExamined: 1, rowsUpdated: 0, rowsFailedLookup: 1, rowsFailedByAge: 0})
    expect(row.status).toBe('matched')
  })

  it('force-fails a stale orphan (no slskd record, no file, > 6h old)', async () => {
    const jobs = new InMemoryJobStore()
    const row = jobs.seed({
      userId: OWNER,
      status: 'matched',
      chosenUsername: 'peer-a',
      slskdTransferId: 't-1',
      updatedAt: new Date(Date.now() - 7 * 60 * 60 * 1000),
    })
    const slskd = stubSlskd({
      getTransfer: async () => { throw new Error('404') },
    })

    const report = await reconcileNonTerminalJobs(makeDeps(jobs, slskd, downloadsRoot))

    expect(report).toMatchObject({rowsUpdated: 1, rowsFailedLookup: 1, rowsFailedByAge: 1})
    expect(row.status).toBe('failed')
  })

  it('recovers a job from disk when slskd lost the transfer but the exact file exists', async () => {
    const content = Buffer.from('flac-bytes-here')
    await mkdir(join(downloadsRoot, 'Album'), {recursive: true})
    await writeFile(join(downloadsRoot, 'Album', 'track.flac'), content)

    const jobs = new InMemoryJobStore()
    const row = jobs.seed({
      userId: OWNER,
      status: 'downloading',
      chosenUsername: 'peer-a',
      slskdTransferId: 't-1',
      candidate: {filename: 'music\\Album\\track.flac', sizeBytes: BigInt(content.length)},
    })
    const slskd = stubSlskd({
      getTransfer: async () => { throw new Error('404') },
    })

    const report = await reconcileNonTerminalJobs(makeDeps(jobs, slskd, downloadsRoot))

    expect(report).toMatchObject({rowsUpdated: 1, rowsRecoveredFromDisk: 1, rowsFailedByAge: 0})
    expect(row.status).toBe('completed')
    expect(row.localFilePath).toBe(join(downloadsRoot, 'Album', 'track.flac'))
  })

  it('excludes terminal and deleted rows from the sweep entirely', async () => {
    const jobs = new InMemoryJobStore()
    jobs.seed({userId: OWNER, status: 'completed'})
    jobs.seed({userId: OWNER, status: 'failed'})
    jobs.seed({userId: OWNER, status: 'skipped'})
    jobs.seed({userId: OWNER, status: 'deleted'})
    jobs.seed({userId: 'someone-else', status: 'matched'})
    const slskd = stubSlskd({})

    const report = await reconcileNonTerminalJobs(makeDeps(jobs, slskd, downloadsRoot))

    expect(report.rowsExamined).toBe(0)
  })
})
