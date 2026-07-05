/**
 * Unit tests for the slsk ranker `passesFilter()`.
 *
 * Anchored on the REAL prod dataset behind slskd search id e69e1594:
 * track "Liva K, OVEOUS" / "Blessings" / remix "Dub". That search returned 18 files
 * but only 4 became candidates — 11 dropped purely because they used a different
 * artist separator (`&`, `_`+`and`) than the stored comma form, and at least one
 * valid `.aif` dropped because it omitted a reported length. Both are false rejections
 * that the separator-agnostic token-subset / any-artist match (plus relaxed missing-length
 * pass) must now fix.
 */
import {describe, expect, it} from 'vitest'
import type {SlskdFile} from '../client/types.js'
import type {TrackInput} from './types.js'
import {normalizeToTokens, passesFilter, splitArtists} from './filter.js'

// --- Helpers ---

function file(partial: Partial<SlskdFile> & {filename: string; size: number}): SlskdFile {
  return partial
}

const TRACK: TrackInput = {
  copyText: null,
  artist: 'Liva K, OVEOUS',
  title: 'Blessings',
  remix: 'Dub',
  lengthMs: 394_414,
}

describe('passesFilter() — separator-agnostic any-artist name match', () => {
  it('passes an ampersand-separated multi-artist filename', () => {
    const f = file({filename: 'Liva K & OVEOUS - Blessings (Dub).mp3', size: 1, length: 394, bitRate: 320})
    expect(passesFilter(TRACK, f)).toEqual({pass: true})
  })

  it('passes a noisy ampersand filename with surrounding cruft', () => {
    const f = file({
      filename: 'Yalafree44 ... Liva K & OVEOUS - Blessings Dub-www.groovytunes.org.mp3',
      size: 1,
      length: 394,
      bitRate: 320,
    })
    expect(passesFilter(TRACK, f)).toEqual({pass: true})
  })

  it('passes an underscore + "and" separated filename', () => {
    const f = file({
      filename: '04-liva_k_and_oveous-blessings_(extended_dub_mix).mp3',
      size: 1,
      length: 394,
      bitRate: 320,
    })
    expect(passesFilter(TRACK, f)).toEqual({pass: true})
  })

  it('passes when only ONE of the multiple stored artists is present (any-artist)', () => {
    const f = file({filename: 'OVEOUS - Blessings.mp3', size: 1, length: 394, bitRate: 320})
    expect(passesFilter(TRACK, f)).toEqual({pass: true})
  })

  it('fails as name_mismatch when NEITHER artist is present', () => {
    const f = file({filename: 'Some Other Artist - Blessings.mp3', size: 1, length: 394, bitRate: 320})
    expect(passesFilter(TRACK, f)).toEqual({pass: false, failure: 'name_mismatch'})
  })

  it('fails as name_mismatch when a title token is absent', () => {
    const f = file({filename: 'Liva K, OVEOUS - Sunrise.mp3', size: 1, length: 394, bitRate: 320})
    expect(passesFilter(TRACK, f)).toEqual({pass: false, failure: 'name_mismatch'})
  })
})

describe('passesFilter() — relaxed length gate', () => {
  it('fails as length_mismatch when name matches but length is wildly off (212s vs 394s)', () => {
    const f = file({filename: '02-liva_k_and_oveous-blessings_(dub).mp3', size: 1, length: 212, bitRate: 320})
    expect(passesFilter(TRACK, f)).toEqual({pass: false, failure: 'length_mismatch'})
  })

  it('fails as length_mismatch when off by >2s (391 vs 394)', () => {
    const f = file({
      filename: 'Liva K, Oveous - Blessings (Extended Dub Mix) [Crosstown Rebels].mp3',
      size: 1,
      length: 391,
      bitRate: 320,
    })
    expect(passesFilter(TRACK, f)).toEqual({pass: false, failure: 'length_mismatch'})
  })

  it('passes a name-matching file that OMITS its length (unicode separators normalize)', () => {
    const f = file({
      filename: 'Liva K, OVEOUS - Blessings (Dub) - │Visit » jkmk.net│.aif',
      size: 1,
      bitRate: 320,
    })
    expect(passesFilter(TRACK, f)).toEqual({pass: true})
  })
})

describe('passesFilter() — lengthMs null skips length gate', () => {
  const NO_LENGTH_TRACK: TrackInput = {
    copyText: null,
    artist: 'Liva K, OVEOUS',
    title: 'Blessings',
    remix: 'Dub',
    lengthMs: null,
  }

  it('passes a name-matching file with a present, wildly-off length', () => {
    const f = file({filename: 'Liva K & OVEOUS - Blessings (Dub).mp3', size: 1, length: 60, bitRate: 320})
    expect(passesFilter(NO_LENGTH_TRACK, f)).toEqual({pass: true})
  })

  it('passes a name-matching file with no length', () => {
    const f = file({filename: 'Liva K & OVEOUS - Blessings (Dub).mp3', size: 1, bitRate: 320})
    expect(passesFilter(NO_LENGTH_TRACK, f)).toEqual({pass: true})
  })
})

describe('normalizeToTokens()', () => {
  it('tokenizes an ampersand filename including the extension', () => {
    const tokens = normalizeToTokens('Liva K & OVEOUS - Blessings (Dub).mp3')
    for (const t of ['liva', 'k', 'oveous', 'blessings', 'dub', 'mp3']) {
      expect(tokens).toContain(t)
    }
  })

  it('tokenizes an underscore + "and" filename', () => {
    const tokens = normalizeToTokens('liva_k_and_oveous-blessings_(dub)')
    for (const t of ['liva', 'k', 'and', 'oveous', 'blessings', 'dub']) {
      expect(tokens).toContain(t)
    }
  })

  it('treats unicode punctuation (│ » .) as separators, yielding only alphanumeric tokens', () => {
    const tokens = normalizeToTokens('│Visit » jkmk.net│')
    expect(tokens).toEqual(['visit', 'jkmk', 'net'])
  })
})

describe('splitArtists()', () => {
  it('splits a comma-separated artist string', () => {
    expect(splitArtists('Liva K, OVEOUS')).toEqual(['Liva K', 'OVEOUS'])
  })

  it('splits on &, "and" while preserving the leading performers', () => {
    const artists = splitArtists('A & B and C feat. D')
    for (const a of ['A', 'B', 'C']) {
      expect(artists).toContain(a)
    }
  })
})
