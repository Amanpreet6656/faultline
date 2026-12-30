import type { CoverageSample, LatencySample } from './types';

function niceMax(value: number): number {
  if (value <= 0) return 10;
  const pow = Math.pow(10, Math.floor(Math.log10(value)));
  const scaled = value / pow;
  if (scaled <= 2) return 2 * pow;
  if (scaled <= 5) return 5 * pow;
  return 10 * pow;
}

export function CoverageChart({ data }: { data: CoverageSample[] }) {
  const width = 560;
  const height = 168;
  const pad = { top: 12, right: 14, bottom: 26, left: 42 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  if (data.length === 0) {
    return (
      <div className="chart-empty">No coverage samples recorded yet.</div>
    );
  }

  const maxX = Math.max(1, data[data.length - 1]!.req);
  const maxY = niceMax(Math.max(...data.map((d) => d.signatures), 1));

  const xPos = (req: number) => pad.left + (req / maxX) * plotW;
  const yPos = (sig: number) => pad.top + plotH - (sig / maxY) * plotH;

  const path = data
    .map((d, i) => `${i === 0 ? 'M' : 'L'} ${xPos(d.req).toFixed(1)} ${yPos(d.signatures).toFixed(1)}`)
    .join(' ');

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => Math.round(maxY * t));

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="chart-svg" role="img" aria-label="Coverage curve">
      {yTicks.map((tick) => (
        <g key={tick}>
          <line
            x1={pad.left}
            y1={yPos(tick)}
            x2={width - pad.right}
            y2={yPos(tick)}
            className="grid-line"
          />
          <text x={pad.left - 6} y={yPos(tick) + 3} textAnchor="end" className="axis-label">
            {tick}
          </text>
        </g>
      ))}
      <line x1={pad.left} y1={pad.top} x2={pad.left} y2={pad.top + plotH} className="axis-line" />
      <line
        x1={pad.left}
        y1={pad.top + plotH}
        x2={width - pad.right}
        y2={pad.top + plotH}
        className="axis-line"
      />
      <path d={path} className="series-coverage" />
      <text x={pad.left} y={height - 6} className="axis-label">0 req</text>
      <text x={width - pad.right} y={height - 6} textAnchor="end" className="axis-label">
        {maxX} req
      </text>
    </svg>
  );
}

export function LatencyChart({ data }: { data: LatencySample[] }) {
  const width = 560;
  const height = 168;
  const pad = { top: 12, right: 14, bottom: 26, left: 46 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  if (data.length === 0) {
    return (
      <div className="chart-empty">No latency samples recorded yet.</div>
    );
  }

  const maxX = Math.max(1, data[data.length - 1]!.req);
  const rawMaxY = Math.max(...data.map((d) => d.p99), 1);
  const maxY = niceMax(rawMaxY);

  const xPos = (req: number) => pad.left + (req / maxX) * plotW;
  const yPos = (ms: number) => pad.top + plotH - (ms / maxY) * plotH;

  const lineFor = (key: 'p50' | 'p95' | 'p99') =>
    data
      .map((d, i) => `${i === 0 ? 'M' : 'L'} ${xPos(d.req).toFixed(1)} ${yPos(d[key]).toFixed(1)}`)
      .join(' ');

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => Number((maxY * t).toFixed(1)));

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="chart-svg" role="img" aria-label="Latency percentiles">
      {yTicks.map((tick) => (
        <g key={tick}>
          <line
            x1={pad.left}
            y1={yPos(tick)}
            x2={width - pad.right}
            y2={yPos(tick)}
            className="grid-line"
          />
          <text x={pad.left - 6} y={yPos(tick) + 3} textAnchor="end" className="axis-label">
            {tick}
          </text>
        </g>
      ))}
      <line x1={pad.left} y1={pad.top} x2={pad.left} y2={pad.top + plotH} className="axis-line" />
      <line
        x1={pad.left}
        y1={pad.top + plotH}
        x2={width - pad.right}
        y2={pad.top + plotH}
        className="axis-line"
      />
      <path d={lineFor('p99')} className="series-p99" />
      <path d={lineFor('p95')} className="series-p95" />
      <path d={lineFor('p50')} className="series-p50" />
      <text x={pad.left} y={height - 6} className="axis-label">0 req</text>
      <text x={width - pad.right} y={height - 6} textAnchor="end" className="axis-label">
        {maxX} req (ms)
      </text>
    </svg>
  );
}
