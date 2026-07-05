# soulseek-toolkit

Soulseek download engine for [slskd](https://github.com/slskd/slskd): a typed HTTP client, a format/length-aware candidate ranker, and a download orchestrator that persists through storage ports you implement.

Runtime dependencies: `axios` + `zod`. No database, no framework.

## Pieces

- **`createSlskdClient`** — thin typed transport over slskd's HTTP API (search, transfers, global downloads list). Auth via `SLSKD_BASE_URL` / `SLSKD_API_KEY` or an explicit env object.
- **`rank` / `passesFilter` / `buildQuery`** — pure candidate ranking: token-subset name matching, ±length gate, 5-tier format priority (flac → wav → aiff → mp3 320+ → mp3 192+). Thresholds and eligible tiers are tunable via `RankerConfig` (defaults are DJ-quality).
- **`orchestrateTrack`** — per-track pipeline: search → rank → persist → parallel-trigger download fanout with stall detection. `runTrackSearch` (search-only) and `downloadCandidate` (manual single-candidate) expose the sub-flows.
- **`reconcileNonTerminalJobs`** — startup/periodic sweep that resolves orphaned jobs via slskd lookup, disk-presence fallback, and stale-age force-fail.
- **Ports** — `JobStore`, `SearchStore`, `IgnoredPeerStore`, `Logger` (pino-compatible subset). Implement them over any persistence; in-memory reference implementations ship under the `testing` exports.
- **`infra/`** — docker-compose recipe for slskd + a reconnect watchdog, and an annotated `slskd.example.yml`.

## Quick start

```ts
import {
  createSlskdClient,
  orchestrateTrack,
  InMemoryJobStore,
  InMemorySearchStore,
  InMemoryIgnoredPeerStore,
  createNoopLogger,
} from '@cratepilot/soulseek-toolkit'

const deps = {
  slskd: createSlskdClient(),          // reads SLSKD_BASE_URL / SLSKD_API_KEY
  logger: createNoopLogger(),          // any pino logger also works
  ownerUserId: 'me',
  config: {
    dryRun: false,
    downloadsRoot: '/downloads',
    transferPollMs: 5000,
    stallThresholdMs: 30_000,
    searchTimeoutMs: 15_000,
    searchPollMs: 2000,
  },
  jobs: new InMemoryJobStore(),        // swap for your own JobStore impl
  searches: new InMemorySearchStore(),
  ignoredPeers: new InMemoryIgnoredPeerStore(),
}

const outcome = await orchestrateTrack(deps, {
  trackId: 't1',
  artist: 'Daft Punk',
  title: 'One More Time',
  remix: null,
  copyText: null,
  lengthMs: 320_000,
})
```

## Development

```
npm install
npm run build
npm test
```

## Releasing

Semver via git tags; CI publishes on tag push (`.github/workflows/publish.yml`, needs the `NPM_TOKEN` repo secret):

```
npm version patch|minor|major   # bumps package.json + creates the vX.Y.Z tag
git push && git push --tags     # tag push triggers the publish workflow
```

Keep a `## vX.Y.Z` entry at the top of CHANGELOG.md per release. Verify a release locally first with `npm publish --dry-run`.
