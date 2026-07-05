/**
 * Unit tests for the slsk ranker `rank()`.
 *
 * Two-fold contract under test:
 *  1. `ranked[]` is byte-for-byte the historical output (auto-download path untouched).
 *  2. The additive `rejected[]` / `locked[]` buckets surface everything else slskd
 *     returned, in slskd order, with no tier/rank.
 */
import {describe, expect, it} from 'vitest'
import type {SlskdFile, SlskdResponse} from '../client/types.js'
import type {TrackInput} from './types.js'
import {rank} from './rank.js'

// --- Helpers ---

function file(partial: Partial<SlskdFile> & {filename: string; size: number}): SlskdFile {
  return partial
}

function response(username: string, files: SlskdFile[], lockedFiles?: SlskdFile[]): SlskdResponse {
  return {
    username,
    fileCount: files.length,
    files,
    hasFreeUploadSlot: true,
    queueLength: 0,
    uploadSpeed: 1000,
    ...(lockedFiles !== undefined ? {lockedFiles, lockedFileCount: lockedFiles.length} : {}),
  }
}

const TRACK: TrackInput = {
  copyText: null,
  artist: 'Daft Punk',
  title: 'One More Time',
  remix: null,
  lengthMs: 300_000,
}

describe('rank() — existing ranked contract (UNCHANGED)', () => {
  it('orders a mixed FLAC/WAV/AIFF/MP3@320/MP3@192/MP3@128 response by tier, excluding 128', () => {
    const base = '/m/Daft Punk - One More Time'
    const resp = response('peer1', [
      file({filename: `${base}.flac`, size: 10, length: 300}),
      file({filename: `${base}.wav`, size: 11, length: 300}),
      file({filename: `${base}.aiff`, size: 12, length: 300}),
      file({filename: `${base}.mp3`, size: 13, length: 300, bitRate: 320}),
      file({filename: `${base}.mp3`, size: 14, length: 300, bitRate: 192}),
      file({filename: `${base}.mp3`, size: 15, length: 300, bitRate: 128}),
    ])

    const result = rank(TRACK, [resp])

    expect(result.ranked.map((c) => c.tier)).toEqual([
      'flac', 'wav', 'aiff', 'mp3-320-plus', 'mp3-192-plus',
    ])
    expect(result.ranked.map((c) => c.rank)).toEqual([1, 2, 3, 4, 5])
    expect('skip' in result).toBe(false)
  })
})

describe('rank() — rejected[] bucket', () => {
  it('captures every non-locked file NOT selected into ranked, in slskd flatten order', () => {
    const base = '/m/Daft Punk - One More Time'
    const resp1 = response('peer1', [
      file({filename: `${base}.flac`, size: 10, length: 300}),        // ranked
      file({filename: `${base}.mp3`, size: 13, length: 300, bitRate: 128}), // below floor -> rejected
      file({filename: '/m/Some Other Artist - Other.flac', size: 1, length: 300}), // name mismatch -> rejected
    ])
    const resp2 = response('peer2', [
      file({filename: `${base}.flac`, size: 99, length: 250}),        // length mismatch -> rejected
      file({filename: `${base}.ogg`, size: 5, length: 300}),          // arbitrary format -> rejected
      file({filename: `${base}.m4a`, size: 6, length: 300}),          // arbitrary format -> rejected
    ])

    const result = rank(TRACK, [resp1, resp2])

    // ranked holds only the two FLACs whose name+length pass; the second FLAC is
    // length-mismatched so only the first qualifies.
    expect(result.ranked.map((c) => c.filename)).toEqual([`${base}.flac`])

    // rejected = every other resp.files entry, in original flatten order.
    expect(result.rejected.map((c) => c.filename)).toEqual([
      `${base}.mp3`,                          // 128 mp3 from peer1
      '/m/Some Other Artist - Other.flac',    // name mismatch peer1
      `${base}.flac`,                         // length-mismatch peer2
      `${base}.ogg`,
      `${base}.m4a`,
    ])
    expect(result.rejected.map((c) => c.peer)).toEqual([
      'peer1', 'peer1', 'peer2', 'peer2', 'peer2',
    ])
  })

  it('rejected entries carry raw fields and NO tier/rank', () => {
    const base = '/m/Daft Punk - One More Time'
    const resp = response('peer1', [
      file({filename: `${base}.flac`, size: 10, length: 300}),  // ranked
      file({filename: `${base}.ogg`, size: 5, length: 301, bitRate: 256}), // rejected
    ])

    const result = rank(TRACK, [resp])

    expect(result.rejected).toHaveLength(1)
    const r = result.rejected[0]!
    expect(r).toEqual({
      peer: 'peer1',
      filename: `${base}.ogg`,
      sizeBytes: 5,
      fileLengthSeconds: 301,
      bitrateKbps: 256,
    })
    expect('tier' in r).toBe(false)
    expect('rank' in r).toBe(false)
  })
})

describe('rank() — locked[] bucket', () => {
  it('passes through lockedFiles across responses, in order, as raw candidates', () => {
    const base = '/m/Daft Punk - One More Time'
    const resp1 = response(
      'peer1',
      [file({filename: `${base}.flac`, size: 10, length: 300})],
      [file({filename: `${base}-locked-a.flac`, size: 20, length: 300, bitRate: 1000})],
    )
    const resp2 = response(
      'peer2',
      [],
      [file({filename: `${base}-locked-b.wav`, size: 21})],
    )
    const resp3 = response('peer3', [file({filename: `${base}.wav`, size: 12, length: 300})]) // no lockedFiles

    const result = rank(TRACK, [resp1, resp2, resp3])

    expect(result.locked.map((c) => c.filename)).toEqual([
      `${base}-locked-a.flac`,
      `${base}-locked-b.wav`,
    ])
    expect(result.locked[0]).toEqual({
      peer: 'peer1',
      filename: `${base}-locked-a.flac`,
      sizeBytes: 20,
      fileLengthSeconds: 300,
      bitrateKbps: 1000,
    })
    expect(result.locked[1]).toEqual({
      peer: 'peer2',
      filename: `${base}-locked-b.wav`,
      sizeBytes: 21,
      fileLengthSeconds: undefined,
      bitrateKbps: undefined,
    })
  })

  it('a file present only in lockedFiles never appears in rejected', () => {
    const base = '/m/Daft Punk - One More Time'
    const resp = response(
      'peer1',
      [file({filename: `${base}.flac`, size: 10, length: 300})],
      [file({filename: `${base}-locked.flac`, size: 20, length: 300})],
    )

    const result = rank(TRACK, [resp])

    expect(result.rejected).toHaveLength(0)
    expect(result.locked).toHaveLength(1)
  })
})

describe('rank() — skip precedence (UNCHANGED) with non-empty buckets', () => {
  it('returns length_mismatch when a name-matched file was killed only by length', () => {
    const base = '/m/Daft Punk - One More Time'
    const resp = response('peer1', [
      file({filename: `${base}.flac`, size: 10, length: 250}), // name match, length kills it
    ])

    const result = rank(TRACK, [resp])

    expect(result.ranked).toHaveLength(0)
    expect(result.skip).toBe('length_mismatch')
    // The killed file still surfaces in rejected.
    expect(result.rejected.map((c) => c.filename)).toEqual([`${base}.flac`])
  })

  it('returns no_quality_match when nothing name-matched, regardless of rejected content', () => {
    const resp = response('peer1', [
      file({filename: '/m/Nobody - Nothing.flac', size: 10, length: 300}),
    ])

    const result = rank(TRACK, [resp])

    expect(result.ranked).toHaveLength(0)
    expect(result.skip).toBe('no_quality_match')
    expect(result.rejected).toHaveLength(1)
  })
})

describe('rank() — buckets are always present (never undefined)', () => {
  it('returns empty arrays for rejected/locked when there is nothing to surface', () => {
    const base = '/m/Daft Punk - One More Time'
    const resp = response('peer1', [file({filename: `${base}.flac`, size: 10, length: 300})])

    const result = rank(TRACK, [resp])

    expect(Array.isArray(result.rejected)).toBe(true)
    expect(result.rejected).toHaveLength(0)
    expect(Array.isArray(result.locked)).toBe(true)
    expect(result.locked).toHaveLength(0)
  })
})
