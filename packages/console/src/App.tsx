import { useEffect, useState } from 'react';
import { CoverageChart, LatencyChart } from './Charts';
import type { ConsoleSnapshot } from './types';

type TabKey = 'telemetry' | 'graph' | 'diff';

const EMPTY_SNAPSHOT: ConsoleSnapshot = {
  status: 'idle',
  seed: null,
  targetUrl: null,
  specPath: null,
  totalRequests: 0,
  uniqueSignatures: 0,
  requestsPerSec: 0,
  latencyMs: { p50: 0, p95: 0, p99: 0 },
  graph: null,
  coverageSamples: [],
  latencySamples: [],
  exchanges: [],
  failure: null,
  minimizeProgress: null,
  artifact: null,
};

function statusClass(code: number): string {
  if (code >= 500 || code === 0) return 'st-err';
  if (code >= 400) return 'st-warn';
  if (code >= 200 && code < 300) return 'st-ok';
  return 'st-muted';
}

function formatJson(value: unknown): string {
  if (value === undefined) return '—';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function failureBannerClass(kind: string): string {
  if (kind === 'authz_violation') return 'fault-banner fault-authz';
  return 'fault-banner';
}

function failureLabel(kind: string): string {
  switch (kind) {
    case 'authz_violation':
      return 'AUTHZ VIOLATION';
    case 'schema_violation':
      return 'SCHEMA VIOLATION';
    case 'invariant_violation':
      return 'INVARIANT VIOLATION';
    case 'http_5xx':
      return 'HTTP 5XX';
    case 'network_error':
      return 'NETWORK ERROR';
    default:
      return kind.toUpperCase();
  }
}

export function App() {
  const [snap, setSnap] = useState<ConsoleSnapshot>(EMPTY_SNAPSHOT);
  const [tab, setTab] = useState<TabKey>('telemetry');
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    let active = true;
    fetch('/api/state')
      .then((res) => (res.ok ? (res.json() as Promise<ConsoleSnapshot>) : null))
      .then((data) => {
        if (active && data) {
          setSnap(data);
        }
      })
      .catch(() => {
        // Standalone static preview without telemetry server.
      });

    const source = new EventSource('/api/events');
    source.onopen = () => {
      if (active) setConnected(true);
    };
    source.onerror = () => {
      if (active) setConnected(false);
    };
    source.addEventListener('snapshot', (ev) => {
      if (!active) return;
      try {
        const data = JSON.parse((ev as MessageEvent<string>).data) as ConsoleSnapshot;
        setSnap(data);
      } catch {
        // Ignore malformed SSE frame.
      }
    });

    return () => {
      active = false;
      source.close();
    };
  }, []);

  const rawRows = snap.artifact ? snap.artifact.rawExchanges : snap.exchanges;
  const minSteps = snap.artifact ? snap.artifact.steps : [];
  const minExchanges = snap.artifact ? snap.artifact.minimizedExchanges : [];

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-name">FAULTLINE</span>
          <span className="brand-sep">/</span>
          <span className="brand-sub">STATEFUL API TELEMETRY</span>
        </div>
        <div className="conn-state">
          <span className={connected ? 'dot dot-live' : 'dot dot-off'} />
          <span>{connected ? 'SSE CONNECTED' : 'SSE DISCONNECTED'}</span>
        </div>
      </header>

      <section className="kpi-grid" aria-label="Run metrics">
        <div className="kpi-cell">
          <div className="kpi-label">STATUS</div>
          <div className={`kpi-val status-${snap.status}`}>{snap.status.toUpperCase()}</div>
        </div>
        <div className="kpi-cell">
          <div className="kpi-label">SEED</div>
          <div className="kpi-val">{snap.seed ?? '—'}</div>
        </div>
        <div className="kpi-cell">
          <div className="kpi-label">THROUGHPUT</div>
          <div className="kpi-val">{snap.requestsPerSec.toFixed(1)} req/s</div>
        </div>
        <div className="kpi-cell">
          <div className="kpi-label">REQUESTS</div>
          <div className="kpi-val">{snap.totalRequests}</div>
        </div>
        <div className="kpi-cell">
          <div className="kpi-label">SIGNATURES</div>
          <div className="kpi-val">{snap.uniqueSignatures}</div>
        </div>
        <div className="kpi-cell">
          <div className="kpi-label">LATENCY P50 / P95 / P99</div>
          <div className="kpi-val">
            {snap.latencyMs.p50} / {snap.latencyMs.p95} / {snap.latencyMs.p99} ms
          </div>
        </div>
        <div className="kpi-cell">
          <div className="kpi-label">DDMIN REDUCTION</div>
          <div className="kpi-val">
            {snap.artifact
              ? `${snap.artifact.originalStepCount} -> ${snap.artifact.minimizedStepCount} (${snap.artifact.minimizationMs}ms)`
              : snap.minimizeProgress
                ? `best=${snap.minimizeProgress.bestSize} n=${snap.minimizeProgress.granularity}`
                : '—'}
          </div>
        </div>
      </section>

      <nav className="tabs" role="tablist" aria-label="Console views">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'telemetry'}
          className={tab === 'telemetry' ? 'tab tab-active' : 'tab'}
          onClick={() => setTab('telemetry')}
        >
          TELEMETRY
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'graph'}
          className={tab === 'graph' ? 'tab tab-active' : 'tab'}
          onClick={() => setTab('graph')}
        >
          DEPENDENCY GRAPH
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'diff'}
          className={tab === 'diff' ? 'tab tab-active' : 'tab'}
          onClick={() => setTab('diff')}
        >
          RAW VS DDMIN DIFF
        </button>
      </nav>

      <main className="workspace">
        {snap.failure && (
          <div className={failureBannerClass(snap.failure.kind)}>
            <strong>{failureLabel(snap.failure.kind)}</strong>
            <span>{snap.failure.endpointKey}</span>
            <span>{snap.failure.message}</span>
          </div>
        )}

        {tab === 'telemetry' && (
          <>
            <div className="charts-grid">
              <div className="panel">
                <div className="panel-head">
                  <span>UNIQUE RESPONSE-SHAPE COVERAGE</span>
                  <span className="panel-meta">{snap.uniqueSignatures} signatures</span>
                </div>
                <div className="panel-body">
                  <CoverageChart data={snap.coverageSamples} />
                </div>
              </div>
              <div className="panel">
                <div className="panel-head">
                  <span>LATENCY PERCENTILES (MS)</span>
                  <span className="panel-meta legend">
                    <span className="leg-p50">p50</span>
                    <span className="leg-p95">p95</span>
                    <span className="leg-p99">p99</span>
                  </span>
                </div>
                <div className="panel-body">
                  <LatencyChart data={snap.latencySamples} />
                </div>
              </div>
            </div>

            <div className="panel">
              <div className="panel-head">
                <span>EXCHANGE LOG</span>
                <span className="panel-meta">
                  {snap.targetUrl ?? 'localhost'} ({snap.exchanges.length} recorded)
                </span>
              </div>
              <div className="table-wrap">
                {snap.exchanges.length === 0 ? (
                  <div className="empty-state">
                    No telemetry loaded. Run <code>faultline run --ui</code> or{' '}
                    <code>faultline ui --artifact &lt;file.faultline.json&gt;</code>.
                  </div>
                ) : (
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>#</th>
                        <th>STEP</th>
                        <th>METHOD</th>
                        <th>PATH</th>
                        <th>PRINC</th>
                        <th>STATUS</th>
                        <th>LATENCY</th>
                        <th>CONC</th>
                        <th>ERROR</th>
                      </tr>
                    </thead>
                    <tbody>
                      {snap.exchanges.slice(-120).map((ex, idx) => (
                        <tr key={`${ex.stepId}-${ex.concurrentIndex ?? 0}-${idx}`}>
                          <td>{ex.stepIndex + 1}</td>
                          <td>{ex.stepId}</td>
                          <td className="method-cell">{ex.method}</td>
                          <td className="mono-wrap">{ex.pathTemplate}</td>
                          <td className={ex.principal === 'B' ? 'princ-b' : 'st-muted'}>
                            {ex.principal ?? '—'}
                          </td>
                          <td className={statusClass(ex.status)}>{ex.status || 'ERR'}</td>
                          <td>{ex.durationMs.toFixed(2)} ms</td>
                          <td>{ex.concurrentGroupId !== undefined ? `dup#${ex.concurrentIndex}` : '1'}</td>
                          <td className="err-text">{ex.error ?? ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          </>
        )}

        {tab === 'graph' && (
          <div className="panel">
            <div className="panel-head">
              <span>PRODUCER-CONSUMER ADJACENCY</span>
              <span className="panel-meta">
                {snap.graph ? `${snap.graph.nodes.length} nodes / ${snap.graph.edges.length} edges` : 'none'}
              </span>
            </div>
            <div className="table-wrap">
              {!snap.graph ? (
                <div className="empty-state">No dependency graph snapshot available yet.</div>
              ) : (
                <>
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>SOURCE NODE</th>
                        <th>ADJACENT CONSUMERS</th>
                        <th>BINDINGS</th>
                      </tr>
                    </thead>
                    <tbody>
                      {snap.graph.nodes.map((node) => {
                        const targets = snap.graph!.adjacency[node.id] ?? [];
                        const edgeDetails = snap.graph!.edges.filter((e) => e.from === node.id);
                        return (
                          <tr key={node.id}>
                            <td className="mono-wrap">{node.key}</td>
                            <td className="mono-wrap">
                              {targets.length > 0 ? targets.join(', ') : '—'}
                            </td>
                            <td>
                              {edgeDetails.map((e) => (
                                <div key={`${e.from}-${e.to}`} className="binding-line">
                                  {e.to}: {e.reason}
                                </div>
                              ))}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  {snap.graph.brokenCycles.length > 0 && (
                    <div className="cycle-box">
                      <div className="cycle-title">BROKEN CYCLES</div>
                      {snap.graph.brokenCycles.map((c, i) => (
                        <div key={`${c.from}-${c.to}-${i}`} className="binding-line">
                          {c.from} -&gt; {c.to} ({c.reason})
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {tab === 'diff' && (
          <div className="diff-grid">
            <div className="panel">
              <div className="panel-head">
                <span>RAW TRACE</span>
                <span className="panel-meta">{rawRows.length} exchanges</span>
              </div>
              <div className="table-wrap">
                {rawRows.length === 0 ? (
                  <div className="empty-state">No raw trace recorded.</div>
                ) : (
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>STEP</th>
                        <th>REQUEST</th>
                        <th>STATUS</th>
                        <th>MS</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rawRows.slice(-80).map((ex, i) => (
                        <tr key={`raw-${i}`}>
                          <td>{ex.stepIndex + 1}</td>
                          <td className="mono-wrap">
                            {ex.method} {ex.pathTemplate}
                          </td>
                          <td className={statusClass(ex.status)}>{ex.status || 'ERR'}</td>
                          <td>{ex.durationMs.toFixed(1)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>

            <div className="panel">
              <div className="panel-head">
                <span>DDMIN MINIMIZED TRACE</span>
                <span className="panel-meta">
                  {minSteps.length > 0 ? `${minSteps.length} steps` : 'pending'}
                </span>
              </div>
              <div className="panel-body stack">
                {minSteps.length === 0 ? (
                  <div className="empty-state">
                    No minimized trace yet. Minimization runs automatically after a fault is detected.
                  </div>
                ) : (
                  minSteps.map((step, i) => {
                    const matched = minExchanges.filter((ex) => ex.stepIndex === i);
                    return (
                      <div key={`min-${step.id}`} className="step-card">
                        <div className="step-head">
                          <span>
                            [{i + 1}] {step.method} {step.pathTemplate}
                          </span>
                          <span className="step-meta">
                            {step.principal ? `principal=${step.principal} ` : ''}
                            conc={step.concurrency} tags={step.mutationTags.join(',')}
                          </span>
                        </div>
                        <div className="payload-grid">
                          <div>
                            <div className="payload-label">REQUEST BODY / PARAMS</div>
                            <pre className="payload-pre">
                              {formatJson({
                                pathParams: step.pathParams,
                                query: step.query,
                                body: step.body,
                              })}
                            </pre>
                          </div>
                          <div>
                            <div className="payload-label">RESPONSE</div>
                            <pre className="payload-pre">
                              {matched.length === 0
                                ? '—'
                                : matched
                                    .map(
                                      (m) =>
                                        `HTTP ${m.status} (${m.durationMs}ms)\n${formatJson(m.responseBody)}`,
                                    )
                                    .join('\n---\n')}
                            </pre>
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
