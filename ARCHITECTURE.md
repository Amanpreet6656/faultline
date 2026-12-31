# Faultline Architecture

Faultline is a deterministic, zero-config stateful API property-testing engine and automated crash minimizer implemented as a pnpm TypeScript monorepo (`Node.js >= 20`).

## Module Boundaries

```mermaid
flowchart LR
  Core["@faultline/core<br/>PRNG, canonicalizer, types"]
  Graph["@faultline/graph<br/>OpenAPI 3.x parser & DAG builder"]
  Engine["@faultline/engine<br/>Localhost guard, mutator, runner"]
  Min["@faultline/minimizer<br/>ddmin reducer & Vitest exporter"]
  CLI["@faultline/cli<br/>Runner, replay & SSE server"]
  Console["@faultline/console<br/>React + Vite DevTools UI"]
  Arena["@faultline/arena<br/>3 local buggy benchmark APIs"]

  Graph --> Core
  Engine --> Core
  Engine --> Graph
  Min --> Core
  Min --> Engine
  Min --> Graph
  CLI --> Core
  CLI --> Graph
  CLI --> Engine
  CLI --> Min
  CLI -. serves dist .-> Console
  Arena -. test target .-> Min
  Arena -. test target .-> CLI
```

ESLint enforces strict package discipline and forbids `Math.random()` across `packages/core/src`, `packages/graph/src`, `packages/engine/src`, and `packages/minimizer/src`.

## Deterministic PRNG (`xoshiro256**`)

`@faultline/core` implements `Xoshiro256StarStar` with true 64-bit `BigInt` state (`[s0, s1, s2, s3]` masked to `0xffffffffffffffffn`).

- **Seeding:** A single integer, bigint, decimal/hex string, or arbitrary label (hashed via 64-bit FNV-1a) is expanded into 256 bits of non-zero state using `splitmix64`. Seed `0n` is explicitly supported and guarded against the all-zero absorbing state.
- **Stream Jumping:** `jump()` applies the Blackman & Vigna (2018) $2^{128}$ jump polynomial, allowing `fork()` to create independent deterministic sub-streams.
- **Unbiased Sampling:** `nextBigInt()` and `nextInt()` use rejection sampling to avoid modulo bias. `nextFloat()` divides the top 53 bits by $2^{53}$.
- **Snapshotting:** `getState()` and `fromState()` capture and restore exact PRNG continuation points.

## Producer-Consumer Dependency Graph

`@faultline/graph` parses OpenAPI 3.0/3.1 YAML and JSON documents into a normalized `OpenApiSpecSummary`:

- Local `#/...` JSON Pointer `$ref` resolution tracks active references to break recursive schema definitions safely without stack overflow.
- Path-level parameters are merged with operation-level parameters (operation wins by `(in, name)`).
- `allOf` branches are merged for practical property discovery and validation.

`buildDependencyGraph()` infers producer-consumer edges:

1. **Producer extraction:** Collects ID-like fields (`id`, `*Id`, `*_id`, `uuid`, `token`, `key`, `slug`) from 2xx JSON response schemas up to object depth 2. For `POST` endpoints with an opaque 2xx response schema, an implicit `id` field is assumed.
2. **Consumer matching:** Inspects path parameters (matched against the preceding static path segment, singularized), ID-like query parameters, and foreign-key body properties.
3. **Confidence scoring:** Exact resource + `id` path bindings score highest (`0.95+`). `POST` producers receive a priority bonus (`+0.04`), `PUT` (`+0.02`), `GET` (`-0.08`), and `DELETE` (`-0.30`).
4. **Topological sort and cycle breaking:** Runs Kahn's algorithm with deterministic tie-breaking (`POST -> PUT -> GET -> PATCH -> DELETE`, path length, endpoint key). Self-loops are recorded in `brokenCycles` immediately; multi-node cycles are broken deterministically on the lowest-confidence edge.

### HAR-to-OpenAPI 3.1 Bootstrapping

`importHarToOpenApi()` (`packages/graph/src/har-importer.ts`) converts HAR 1.2 traffic captures into baseline OpenAPI 3.1 YAML/JSON specs:

- Filters static assets (`.js`, `.css`, images, fonts) by default.
- Replaces dynamic path segments (UUIDs, integers, prefixed IDs like `ord_1`, opaque tokens) with `{id}` (or `{<resource>Id}` for nested paths) so `buildDependencyGraph()` infers producer-consumer links automatically.
- Merges JSON schemas across multiple samples of the same `(method, pathTemplate)` (widening `integer` + `number` to `number`, retaining only universally observed keys in `required`).
- Intentionally omits `Authorization`, `Cookie`, and `Set-Cookie` header values so captured credentials are never written to the generated spec.

## Stateful Execution Engine & Sandbox

`@faultline/engine` enforces local-only execution and drives coverage-guided stateful mutation:

- **Hard Localhost Sandbox:** `assertLocalhostUrl()` checks both the raw authority hostname (before URL normalization, blocking hex/decimal IP tricks such as `0x7f000001` and `2130706433`) and the parsed URL hostname against `{localhost, 127.0.0.1, ::1, [::1]}`. It rejects non-HTTP(S) schemes and embedded credentials. Outbound `fetch()` calls use `redirect: 'manual'` so a local server cannot redirect Faultline off-host.
- **Variable Bindings:** When a consumer step uses a value produced by an earlier step, it stores a `BindingRef` (`{ kind: 'binding', stepIndex, source, path, fallback }`) rather than only baking in a literal string. This enables faithful replay and `ddmin` slicing even when the target server mints fresh IDs on each run.
- **Payload Mutation:** Purely PRNG-driven strategies cover `happy`, `boundary-int`, `boundary-str`, `null-field`, `missing-field`, `deep-nest` (depth 9–12 valid JSON objects), `wrong-type`, and `concurrent-dup` (bounded duplicate requests sent via `Promise.all` with valid happy bodies).
- **Coverage Feedback:** Each response is reduced to a canonical structural shape (keys sorted, leaf values replaced by type tags such as `int`, `num`, `string`, `boolean`, `null`) and hashed with 64-bit FNV-1a. New `(endpointKey, status, shapeHash)` signatures boost that endpoint's selection weight in `CorpusScheduler`.
- **Failure Detection:** Detects `network_error` (including `AbortController` timeouts), `http_5xx`, malformed JSON responses claiming `application/json` (or JSON-shaped bodies), OpenAPI response contract violations (`schema_violation`), cross-principal authorization leaks (`authz_violation` when `authPrincipals` is configured), and optional domain `InvariantCheck` callbacks.
- **Multi-Principal Authorization Checks:** When `authPrincipals` (`principalA` and `principalB` header maps) is provided, normal steps run as Principal A to populate owned resources in `producerPool`. For path-parameterized endpoints that bind directly to a live resource created by Principal A, Faultline schedules cross-principal probes (`principal: 'B'`, tagged `cross-principal`). Any `2xx` response returned to Principal B on Principal A's resource is flagged as `authz_violation`, while `401`/`403`/`404` responses pass silently. Principal B responses are never added back into `producerPool`.

## Delta Debugging (`ddmin`) Minimizer

`@faultline/minimizer` implements Andreas Zeller's `ddmin` algorithm over stateful `RequestStep[]` traces:

1. Start with granularity $n = 2$ and `current = trace.steps`.
2. Partition `current` into $n$ contiguous chunks.
3. Test each isolated chunk first; if it reproduces the target failure (`kind`, `endpointKey`, and `status`), replace `current` with that chunk and reset $n = 2$.
4. Otherwise test each complement (`current \ chunk`); if it reproduces, replace `current` and set $n = \max(n - 1, 2)$.
5. Otherwise increase $n = \min(|current|, 2n)$ until every chunk is size 1 (1-minimal).

### Dynamic Binding Preservation

When a candidate subsequence drops earlier steps, `remapSequenceBindings()` builds an `originalIndex -> newIndex` map and rewrites every `BindingRef.stepIndex`. If any retained step references a dropped producer, `remapSequenceBindings()` returns `null` and the candidate is skipped immediately without issuing HTTP requests or inflating `probesExecuted`.

### Complexity & Concurrency Handling

- Worst-case probe count for `ddmin` is $O(k^2)$ where $k$ is the trace length; typical stateful traces shrink in $O(c \log k)$ real HTTP probes because chunk pruning discards irrelevant prefixes/suffixes rapidly.
- Retry amplification (`raceRetries`) is scoped strictly per candidate: a candidate only runs multiple attempts if the candidate itself contains a step with `concurrency > 1`.

### Artifact & Reproducer Export

- **`.faultline.json`:** Stores version, seed, spec path, target URL, original/minimized step counts, minimization time, real HTTP probe count, failure record, minimized steps with `BindingRef`s, and raw/minimized exchanges.
- **`.repro.test.ts`:** Standalone Vitest regression test with zero Faultline runtime dependencies. It enforces the localhost guard, resolves bindings dynamically across steps, replays concurrent duplicates via `Promise.all`, and asserts `status < 500` and non-negative `balance` contract invariants.

## CLI & Telemetry Console

- `@faultline/cli` orchestrates `run`, `replay`, and `ui` commands, validating `--steps`, `--timeout`, and port flags strictly before execution.
- `startTelemetryServer()` binds exclusively to `127.0.0.1`, streams live `TelemetrySnapshot` payloads over Server-Sent Events (`/api/events`), serves `/api/state` and `/api/health`, and guards static asset serving against URL-encoded path traversal and null bytes.
- `@faultline/console` is a static React + Vite dashboard using a high-contrast dark slate monospace DevTools layout with inline SVG coverage and latency percentile (`p50`/`p95`/`p99`) charts, dependency graph adjacency inspection, and side-by-side raw vs. `ddmin`-minimized trace diffing.
