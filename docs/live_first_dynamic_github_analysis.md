# Live-First Dynamic GitHub Analysis & Resilient Scanner Architecture

> **Previous engine.** This page describes the model-based report that `--legacy` still prints. It is deprecated since 0.13: its user counts, latencies and headroom are estimates, not measurements. For the current scanner see the [README](../README.md) and the [rules](rules.md).

## 1. Overview

In GitStress version 0.11.0, the diagnostic pipeline was overhauled to be strictly **live-first**:
- Synthetic mock presets in `GAUNTLET_PRESETS` have been completely removed for public repositories.
- `GAUNTLET_PRESETS` is strictly reserved as an offline unit-test fixture for the automated test runner.
- Every user query for any repository on GitHub dynamically fetches and inspects real architecture files, database schemas, and route handlers.

## 2. Dynamic Live Fetching Pipeline

When an arbitrary repository slug (e.g. `medusajs/medusa` or `organization/private-repo`) is diagnosed:

1. **Repository Metadata**:
   Queries `https://api.github.com/repos/{owner}/{repo}` to retrieve default branch, star count, language, and repository accessibility.
2. **Multi-Branch Fallback**:
   If the default branch differs from `main` (e.g. `develop` in Medusa or `master` in legacy stacks), the engine probes the active default branch first, followed by `['develop', 'main', 'master', 'dev']`.
3. **Resilient Raw CDN Probing**:
   In massive repositories (monorepos containing 20,000+ to 40,000+ files), recursive git tree REST calls can exceed timeout windows or trigger anonymous REST rate limits (60 req/hr). GitStress probes high-priority architecture manifests directly via `raw.githubusercontent.com`, which bypasses GitHub REST API rate limits for public repositories.
4. **AST & MVA Static Demand Solving**:
   Real files downloaded from GitHub are parsed by the multi-line block AST scanner (`parsers/code.ts`) and solved through the 4-station Mean Value Analysis queuing network.

## 3. GitHub Personal Access Token Configuration

To increase the GitHub API rate limit from 60 requests/hour to 5,000 requests/hour and allow auditing private repositories:

### Local Development (`.env.local`)
Create a `.env.local` file in the repository root (ignored by git), or export the variable in your shell:
```env
GITHUB_TOKEN=ghp_your_personal_access_token_here
```

## 4. Bounded Ingestion Pool & In-Flight Deduplication

Under concurrent auditing load, unmetered parallel raw file ingestion risks exhausting OS socket descriptors and outbound HTTP agent connection pools. GitStress 0.12.0 hardens the ingestion engine with four complementary layers:

1. **In-Flight Request Deduplication**:
   A process-level promise map (`inFlightRepos`) intercepts concurrent diagnosis requests for the same repository slug. When concurrent requests target the same repository, only a single network pipeline is dispatched, and all callers resolve against the shared execution promise.

2. **FIFO Concurrency Semaphore**:
   `downloadRawFiles` wraps each file download task in a bounded concurrency limiter (`fileLimiter`) capped at 10 simultaneous active requests. Requests beyond the threshold wait in an in-memory FIFO queue, preventing outbound socket pool exhaustion.

3. **Granular File-Level Caching**:
   `FILE_CACHE` maintains a 30-minute cache for individual file paths (`${owner}/${repo}@${branch}:${path}`). Repeated queries or sub-route link walks re-use cached content instantly without redundant round-trips.

4. **Shared Connection Pooling**:
   When available in the Node.js runtime, an undici `Agent` dispatcher with persistent keep-alive (`keepAliveTimeout: 30000`) and bounded connection limits (`maxSockets: 100`, `maxFreeSockets: 20`) is attached to all outbound raw CDN and Contents API requests.
