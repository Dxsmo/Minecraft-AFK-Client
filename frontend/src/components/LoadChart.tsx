import { useEffect, useId, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

const HOUR = 60 * 60_000;
/** A longer gap (restart, tab of an old deployment) is a break in the line, not a straight connection. */
const MAX_GAP = 60_000;
const clock = new Intl.DateTimeFormat("de-DE", { hour: "2-digit", minute: "2-digit" });
export type LoadPoint = { at: number; value: number };

/** One value over the last hour on a fixed 0–100 scale, so all charts on the page compare directly. */
export function LoadChart({ points, label, format, limit }: { points: LoadPoint[]; label: string; format: (value: number) => string; limit?: { value: number; label: string } }) {
  const svgRef = useRef<SVGSVGElement>(null);
  const gradient = useId();
  const [width, setWidth] = useState(320);
  const [selected, setSelected] = useState<number | null>(null);
  useEffect(() => {
    const node = svgRef.current;
    if (!node) return;
    const observer = new ResizeObserver(entries => setWidth(Math.max(160, Math.round(entries[0].contentRect.width))));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const height = 132, top = 8, bottom = 18, right = 30;
  const plotWidth = width - right, plotHeight = height - top - bottom;
  const end = points.at(-1)?.at ?? 0, start = end - HOUR;
  const x = (at: number) => (at - start) / HOUR * plotWidth;
  const y = (value: number) => top + plotHeight * (1 - Math.min(100, Math.max(0, value)) / 100);
  const lines = useMemo(() => {
    const parts: LoadPoint[][] = [];
    for (const point of points) {
      const part = parts.at(-1);
      if (part && point.at - part.at(-1)!.at <= MAX_GAP) part.push(point); else parts.push([point]);
    }
    return parts;
  }, [points]);

  const active = selected === null ? null : points[Math.min(selected, points.length - 1)];
  function select(event: ReactPointerEvent<SVGSVGElement>) {
    if (!points.length) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const at = start + (event.clientX - bounds.left) / plotWidth * HOUR;
    let nearest = 0;
    for (let i = 1; i < points.length; i++) if (Math.abs(points[i].at - at) < Math.abs(points[nearest].at - at)) nearest = i;
    setSelected(nearest);
  }
  const values = points.map(point => point.value);
  return (
    <div>
      <p className="mb-1 flex justify-between text-xs tabular-nums" style={{ color: "var(--text-subtle)" }}>
        <span>{active ? `${clock.format(active.at)} Uhr` : "Letzte Stunde"}</span>
        <span style={{ color: active ? "var(--text)" : undefined }}>{active ? format(active.value) : values.length ? `höchstens ${format(Math.max(...values))}` : ""}</span>
      </p>
      <svg ref={svgRef} className="block w-full rounded-md focus-visible:outline-2 focus-visible:outline-offset-2" height={height} viewBox={`0 0 ${width} ${height}`} role="img" tabIndex={0}
        style={{ outlineColor: "var(--accent)", touchAction: "pan-y" }}
        aria-label={values.length ? `${label}, letzte Stunde: zwischen ${format(Math.min(...values))} und ${format(Math.max(...values))}` : `${label}: noch kein Verlauf`}
        onPointerMove={select} onPointerDown={select} onPointerLeave={() => setSelected(null)} onBlur={() => setSelected(null)}
        onKeyDown={event => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          setSelected(current => Math.min(points.length - 1, Math.max(0, (current ?? points.length - 1) + (event.key === "ArrowLeft" ? -1 : 1))));
        }}>
        <defs><linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1"><stop stopColor="var(--accent)" stopOpacity=".18" /><stop offset="1" stopColor="var(--accent)" stopOpacity="0" /></linearGradient></defs>
        {[0, 50, 100].map(value => <g key={value}>
          <line x1={0} x2={plotWidth} y1={y(value)} y2={y(value)} stroke="var(--border)" />
          <text x={plotWidth + 6} y={y(value) + 3.5} fontSize="10" fill="var(--text-subtle)">{value}</text>
        </g>)}
        {limit && <g>
          <line x1={0} x2={plotWidth} y1={y(limit.value)} y2={y(limit.value)} stroke="var(--warning)" strokeOpacity=".55" strokeDasharray="4 4" />
          <text x={2} y={y(limit.value) - 4} fontSize="10" fill="var(--text-subtle)">{limit.label}</text>
        </g>}
        {lines.map(part => {
          const path = part.map(point => `${x(point.at).toFixed(1)},${y(point.value).toFixed(1)}`).join(" ");
          return <g key={part[0].at}>
            <polygon points={`${x(part[0].at).toFixed(1)},${y(0)} ${path} ${x(part.at(-1)!.at).toFixed(1)},${y(0)}`} fill={`url(#${gradient})`} />
            <polyline points={path} fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
          </g>;
        })}
        {points.length > 0 && [0, 0.5, 1].map(part => <text key={part} x={plotWidth * part} y={height - 4} fontSize="10" fill="var(--text-subtle)"
          textAnchor={part === 0 ? "start" : part === 1 ? "end" : "middle"}>{clock.format(start + HOUR * part)}</text>)}
        {active && <g>
          <line x1={x(active.at)} x2={x(active.at)} y1={top} y2={top + plotHeight} stroke="var(--text-muted)" strokeOpacity=".6" />
          <circle cx={x(active.at)} cy={y(active.value)} r="4" fill="var(--accent)" stroke="var(--bg-elev)" strokeWidth="2" />
        </g>}
      </svg>
    </div>
  );
}
