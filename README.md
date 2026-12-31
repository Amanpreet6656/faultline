# Faultline

[![CI](https://github.com/Amanpreet6656/faultline/actions/workflows/ci.yml/badge.svg)](https://github.com/Amanpreet6656/faultline/actions/workflows/ci.yml)

Deterministic, zero-config stateful API property-testing engine and automated crash minimizer built in TypeScript (`Node.js >= 20`, pnpm workspaces).

Faultline ingests a local OpenAPI 3.x spec (or bootstraps one from a local HAR 1.2 capture via `import-har`), infers a Producer-Consumer Dependency Graph across endpoints, executes seeded stateful request sequences strictly against loopback addresses (`localhost`, `127.0.0.1`, `::1`), detects HTTP 5xx failures, schema contract violations, malformed JSON responses, cross-principal authorization leaks, and invariant errors, and applies Andreas Zeller's Delta Debugging (`ddmin`) algorithm to shrink failure traces into minimal `.faultline.json` replays and standalone Vitest regression tests.

## Packages

| Package | Responsibility |
| --- | --- |
| `@faultline/core` | 64-bit `xoshiro256**` PRNG, JSON canonicalizer, FNV-1a response-shape hasher, shared types |
| `@faultline/graph` | OpenAPI 3.0/3.1 YAML/JSON parser, HAR-to-OpenAPI 3.1 importer, `$ref` cycle handling, producer-consumer DAG builder |
| `@faultline/engine` | Hard localhost guard, payload/boundary/concurrency mutators, multi-principal BOLA checks, schema validator, coverage feedback loop |
| `@faultline/minimizer` | `ddmin` sequence reducer with binding remapping, `.faultline.json` & Vitest reproducer exporters |
| `@faultline/arena` | Four intentionally buggy Express APIs (`state-leak-api`, `race-ledger-api`, `boundary-parser-api`, `bola-tenant-api`) |
| `@faultline/cli` | `faultline run`, `faultline import-har`, `faultline replay`, `faultline ui`, and loopback SSE telemetry server |
| `@faultline/console` | Read-only React + Vite DevTools telemetry dashboard (coverage curve, latency percentiles, graph, diff) |

## Quickstart

```bash
pnpm install
pnpm -r --sort build
pnpm -r typecheck
pnpm -r test
pnpm lint
```

### CLI Usage

```bash
# Run against a local OpenAPI spec and export minimized reproducers to .faultline-out/
node packages/cli/dist/bin.js run \
  --spec packages/arena/specs/state-leak-api.yaml \
  --target http://127.0.0.1:4000 \
  --seed 42 \
  --steps 200

# Bootstrap a baseline OpenAPI 3.1 spec from a local HAR 1.2 capture
# (strips Authorization/Cookie headers, sensitive query params, and secret body keys)
node packages/cli/dist/bin.js import-har traffic.har --out inferred.openapi.yaml --title "My API"

# Run two-principal authorization (BOLA/IDOR) contract checks using disposable local test tokens
# Use --public-paths to exclude intentionally public/shared endpoints (exact templates or prefix globs)
node packages/cli/dist/bin.js run \
  --spec packages/arena/specs/bola-tenant-api.yaml \
  --target http://127.0.0.1:4000 \
  --principal-a "Authorization: Bearer token-alice" \
  --principal-b "Authorization: Bearer token-bob" \
  --public-paths "/posts/{id},/public/*" \
  --seed 42 \
  --steps 100

# Replay a saved deterministic artifact
node packages/cli/dist/bin.js replay .faultline-out/state-leak-api-seed-42.faultline.json

# Serve the local DevTools telemetry console with a saved artifact
node packages/cli/dist/bin.js ui --port 4177 --artifact .faultline-out/state-leak-api-seed-42.faultline.json
```

![Faultline telemetry console displaying an amber AUTHZ VIOLATION banner and principal A/B minimized trace diff for bola-tenant-api](docs/console-bola.png)

## Real Arena Benchmarks

![Faultline daily arena benchmark showing ddmin crash minimization](benchmarks/arena_summary.svg)

Captured directly from running Faultline across 5 fixed seeds (`42`, `7`, `13`, `99`, `2026`) against all three local Express targets (`maxSteps=300`, `stopOnFirstFailure=true`, `raceRetries=3`, Windows Node.js `v26.15.1`):

| Target | Seed | Result | Failure | Steps Run | Reqs | Sigs | Req/s | p50 / p95 / p99 (ms) | Minimized | Min Time (ms) | HTTP Probes |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: | --- | --- | ---: | ---: |
| `state-leak-api` | 42 | found | `http_5xx` `POST /orders/{id}/refund` | 6 | 7 | 6 | 95.84 | 2.92 / 58.09 / 58.09 | 6 -> 4 | 47.93 | 10 |
| `state-leak-api` | 7 | found | `http_5xx` `POST /orders/{id}/refund` | 81 | 91 | 15 | 1285.21 | 0.68 / 1.77 / 2.40 | 81 -> 4 | 1035.47 | 193 |
| `state-leak-api` | 13 | clean | — | 300 | 330 | 15 | 2754.79 | 0.26 / 0.44 / 0.70 | — | — | — |
| `state-leak-api` | 99 | found | `http_5xx` `POST /orders/{id}/refund` | 86 | 97 | 16 | 2879.56 | 0.28 / 0.48 / 2.59 | 86 -> 4 | 849.80 | 172 |
| `state-leak-api` | 2026 | found | `http_5xx` `POST /orders/{id}/refund` | 217 | 240 | 16 | 2763.24 | 0.26 / 0.48 / 0.63 | 217 -> 4 | 3024.70 | 329 |
| `race-ledger-api` | 42 | found | `schema_violation` `POST /wallets/{id}/debit` | 64 | 71 | 8 | 202.07 | 0.76 / 29.02 / 29.82 | 64 -> 2 | 7560.33 | 140 |
| `race-ledger-api` | 7 | found | `schema_violation` `POST /wallets/{id}/debit` | 3 | 4 | 2 | 125.00 | 0.67 / 30.41 / 30.41 | 3 -> 2 | 61.65 | 7 |
| `race-ledger-api` | 13 | found | `schema_violation` `POST /wallets/{id}/debit` | 4 | 5 | 2 | 160.63 | 0.50 / 29.47 / 29.47 | 4 -> 2 | 94.20 | 11 |
| `race-ledger-api` | 99 | found | `schema_violation` `POST /wallets/{id}/debit` | 3 | 4 | 3 | 130.40 | 0.47 / 29.44 / 29.44 | 3 -> 2 | 61.42 | 7 |
| `race-ledger-api` | 2026 | found | `schema_violation` `POST /wallets/{id}/debit` | 39 | 43 | 7 | 172.24 | 0.59 / 30.41 / 31.16 | 39 -> 3 | 5497.52 | 177 |
| `boundary-parser-api` | 42 | found | `http_5xx` `POST /documents` | 1 | 1 | 1 | 275.64 | 3.38 / 3.38 / 3.38 | 1 -> 1 | 1.58 | 0 |
| `boundary-parser-api` | 7 | found | `http_5xx` `PATCH /documents/{id}` | 2 | 2 | 2 | 886.21 | 0.81 / 0.92 / 0.92 | 2 -> 2 | 1.65 | 2 |
| `boundary-parser-api` | 13 | found | `http_5xx` `POST /documents` | 2 | 2 | 2 | 2000.00 | 0.33 / 0.34 / 0.34 | 2 -> 1 | 1.35 | 2 |
| `boundary-parser-api` | 99 | found | `http_5xx` `POST /documents` | 3 | 3 | 3 | 2224.53 | 0.35 / 0.38 / 0.38 | 3 -> 1 | 1.61 | 2 |
| `boundary-parser-api` | 2026 | found | `http_5xx` `POST /documents` | 6 | 6 | 6 | 676.86 | 0.58 / 4.95 / 4.95 | 6 -> 1 | 10.29 | 6 |

### Minimizer Hardening Impact (Phase 7)

Scoping `raceRetries` per candidate and skipping dangling-binding subsets without counting unexecuted HTTP requests reduced real probe traffic significantly:

| Run | Probes Before | Probes After | Min Time Before | Min Time After |
| --- | ---: | ---: | ---: | ---: |
| `state-leak-api` seed `99` (86 -> 4) | 477 | 172 | 1144.51 ms | 849.80 ms |
| `state-leak-api` seed `2026` (217 -> 4) | 1942 | 329 | 3481.86 ms | 3024.70 ms |
| `race-ledger-api` seed `42` (64 -> 2) | 575 | 140 | 7935.58 ms | 7560.33 ms |
| `race-ledger-api` seed `2026` (39 -> 3) | 452 | 177 | 6487.64 ms | 5497.52 ms |

## Sample Auto-Generated Vitest Reproducer

Excerpt from the standalone `.repro.test.ts` generated by Faultline for `state-leak-api` seed `42`:

```ts
const STEPS = [
  {
    "id": 1,
    "endpointId": "post:/orders",
    "endpointKey": "POST /orders",
    "method": "POST",
    "pathTemplate": "/orders",
    "pathParams": {},
    "query": {},
    "headers": {},
    "body": { "customerId": "fl_dVqaaJO", "amountCents": 929086 },
    "expectedStatuses": [201, 400],
    "concurrency": 1,
    "mutationTags": ["happy"]
  },
  {
    "id": 2,
    "endpointId": "post:/orders/{id}/cancel",
    "endpointKey": "POST /orders/{id}/cancel",
    "method": "POST",
    "pathTemplate": "/orders/{id}/cancel",
    "pathParams": {
      "id": { "kind": "binding", "stepIndex": 0, "source": "body", "path": "id", "fallback": "ord_1" }
    },
    "query": {},
    "headers": {},
    "expectedStatuses": [200, 404, 409],
    "concurrency": 1,
    "mutationTags": ["happy"]
  },
  {
    "id": 3,
    "endpointId": "post:/orders/{id}/reopen",
    "endpointKey": "POST /orders/{id}/reopen",
    "method": "POST",
    "pathTemplate": "/orders/{id}/reopen",
    "pathParams": {
      "id": { "kind": "binding", "stepIndex": 0, "source": "body", "path": "id", "fallback": "ord_1" }
    },
    "query": {},
    "headers": {},
    "expectedStatuses": [200, 404, 409],
    "concurrency": 2,
    "mutationTags": ["happy", "concurrent-dup"]
  },
  {
    "id": 4,
    "endpointId": "post:/orders/{id}/refund",
    "endpointKey": "POST /orders/{id}/refund",
    "method": "POST",
    "pathTemplate": "/orders/{id}/refund",
    "pathParams": {
      "id": { "kind": "binding", "stepIndex": 0, "source": "body", "path": "id", "fallback": "ord_1" }
    },
    "query": {},
    "headers": {},
    "expectedStatuses": [200, 404, 409],
    "concurrency": 1,
    "mutationTags": ["happy"]
  }
];
```

The exported file includes its own loopback-only guard, dynamic `BindingRef` resolver, and `Promise.all` concurrent request runner with zero Faultline package imports. See [ARCHITECTURE.md](./ARCHITECTURE.md) for algorithm details and module contracts.

## Limitations

- **OpenAPI spec quality:** Faultline's dependency graph and payload mutators are only as accurate as the input contract. If a backend lacks an OpenAPI 3.x spec, `faultline import-har` can bootstrap a baseline YAML file from local HAR 1.2 traffic captures, but inferred schemas omit unseen endpoints, enum values, validation bounds, and optional fields that never appeared in the recording. Sensitive query/body key names (such as `password`, `api_key`, `accessToken`, and `refreshToken`) are intentionally omitted from generated schemas so nothing sensitive can leak; re-add non-value field definitions manually if fuzzing auth routes like `POST /login`.
- **Not a full security scanner:** Faultline checks crashes (`http_5xx`), response contract violations (`schema_violation`), malformed JSON, custom invariants, and optional two-principal cross-tenant access leaks (`authz_violation` via `--principal-a` / `--principal-b`; pass `--public-paths` for intentionally public/shared routes). It does not cover full RBAC role matrices (admin vs. editor vs. viewer), CSRF, SSRF, or injection classes.
- **Timing-sensitive concurrency:** Request sequences and payload mutations are deterministic via `xoshiro256**`, but race-condition bugs (like `race-ledger-api`) still depend on OS and event-loop scheduling jitter. `ddmin` compensates with per-candidate `raceRetries`, though a specific race may occasionally need more retries to reproduce reliably.
- **Stateful replay reset:** During automated integration tests, `@faultline/arena` resets in-memory state between `ddmin` probes via an internal JS hook. When running `faultline replay` against an external local server without a reset hook, you may need to restart or reseed the target database manually.
- **Test credentials in artifacts:** When `--principal-a` / `--principal-b` are used, the exact request headers are persisted into exported `.faultline.json` and `.repro.test.ts` files so replays work standalone. Only pass disposable local test credentials.

## License

MIT — see [LICENSE](./LICENSE) for details.
