import { useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { api, ApiError } from "../lib/api";
import { usePolling } from "../lib/polling";
import { Backups } from "../components/Backups";
import { formatBytes as bytes } from "../lib/formatBytes";
import { LoadChart, type LoadPoint } from "../components/LoadChart";
import type { SystemHistoryPoint, SystemProcess, SystemSnapshot } from "../lib/types";

const LIVE_MS = 2000;
const HISTORY_MS = 30_000;
/** A Raspberry Pi slows itself down from here on. */
const THROTTLE_CELSIUS = 80;
const decimal = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const percent = (value: number) => `${whole.format(value)}%`;
const degrees = (value: number) => `${whole.format(value)} °C`;

function duration(seconds: number): string {
  const days = Math.floor(seconds / 86_400), hours = Math.floor(seconds % 86_400 / 3600), minutes = Math.floor(seconds % 3600 / 60);
  return days ? `${days} ${days === 1 ? "day" : "days"} ${hours} h` : hours ? `${hours} h ${minutes} min` : `${minutes} min`;
}

export function SystemPage() {
  const [live, setLive] = useState<SystemSnapshot | null>(null);
  const [history, setHistory] = useState<SystemHistoryPoint[]>([]);
  const [error, setError] = useState<string | null>(null);

  usePolling(async signal => {
    try {
      const snapshot = await api.get<SystemSnapshot>("/system/monitor", { signal });
      if (!signal.aborted) { setLive(snapshot); setError(null); }
    } catch (err) {
      if (!signal.aborted) setError(err instanceof ApiError ? err.message : "Lost the connection to the Raspberry Pi");
      throw err;
    }
  }, LIVE_MS);
  usePolling(async signal => {
    const points = await api.get<SystemHistoryPoint[]>("/system/monitor/history", { signal });
    if (!signal.aborted) setHistory(points);
  }, HISTORY_MS);

  const charts = useMemo(() => {
    const series = (key: "cpu" | "memory" | "temperature"): LoadPoint[] => history.flatMap(point => point[key] === null ? [] : [{ at: point.at, value: point[key] }]);
    return { cpu: series("cpu"), memory: series("memory"), temperature: series("temperature") };
  }, [history]);

  const memory = live?.memory, storage = live?.storage;
  const hot = live?.temperatureCelsius != null && live.temperatureCelsius >= THROTTLE_CELSIUS;
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold" style={{ color: "var(--text)" }}>Raspberry Pi</h1>
          <p className="mt-0.5 text-sm" style={{ color: "var(--text-muted)" }}>
            {live ? [live.model, `up for ${duration(live.uptimeSeconds)}`].filter(Boolean).join(" · ") : "Loading…"}
          </p>
        </div>
        {live && <p className="flex items-center gap-2 text-xs tabular-nums" role="status" style={{ color: error ? "var(--warning)" : "var(--text-muted)" }}>
          <span className="h-2 w-2 rounded-full" style={{ backgroundColor: error ? "var(--warning)" : "#38bdf8" }} aria-hidden="true" />
          {error ? `Interrupted, as of ${new Date(live.at).toLocaleTimeString("en-GB")}` : "Live, every 2 seconds"}
        </p>}
      </div>

      {error && !live && <p className="alert-error" role="alert">{error}</p>}
      {live?.undervoltage && <p className="alert-error" role="alert">The Raspberry Pi reports low voltage. Check the power supply and cable, or it will slow down or restart.</p>}

      {live && <>
        <div className="grid gap-3 lg:grid-cols-3">
          <Panel title="CPU" value={live.cpu.percent === null ? "—" : percent(live.cpu.percent)}
            detail={[live.cpu.frequencyMhz && `${decimal.format(live.cpu.frequencyMhz / 1000)} GHz`, live.cpu.cores.length && `${live.cpu.cores.length} cores`].filter(Boolean).join(" · ")}>
            <LoadChart points={charts.cpu} label="CPU" format={percent} />
            <div className="mt-3 space-y-1.5">
              {live.cpu.cores.map((core, index) => <Meter key={index} label={`Core ${index + 1}`} value={core} />)}
            </div>
          </Panel>
          <Panel title="Memory" value={memory ? percent(100 * memory.usedBytes / memory.totalBytes) : "—"}
            detail={memory ? `${bytes(memory.usedBytes)} of ${bytes(memory.totalBytes)}` : ""}>
            <LoadChart points={charts.memory} label="Memory" format={percent} />
            {memory && <dl className="mt-3 space-y-1.5 text-xs">
              <Fact label="Free">{bytes(memory.totalBytes - memory.usedBytes)}</Fact>
              {memory.swapTotalBytes > 0 && <Fact label="Swap used">{bytes(memory.swapUsedBytes)} of {bytes(memory.swapTotalBytes)}</Fact>}
            </dl>}
          </Panel>
          <Panel title="Temperature" value={live.temperatureCelsius === null ? "—" : degrees(live.temperatureCelsius)}
            detail={hot ? "Too hot, the Pi slows down" : live.temperatureCelsius === null ? "No sensor found" : "Within the normal range"} warning={hot}>
            <LoadChart points={charts.temperature} label="Temperature" format={degrees} limit={{ value: THROTTLE_CELSIUS, label: "slows down at 80 °C" }} />
            {live.fanRpm !== null && <dl className="mt-3 text-xs"><Fact label="Fan">{live.fanRpm ? `${whole.format(live.fanRpm)} rpm` : "off"}</Fact></dl>}
          </Panel>
          <Panel title="Storage" value={storage ? percent(100 * storage.usedBytes / storage.totalBytes) : "—"}
            detail={storage ? `${bytes(storage.usedBytes)} of ${bytes(storage.totalBytes)} used` : ""}
            warning={!!storage && storage.usedBytes / storage.totalBytes >= 0.9}>
            {storage && <Meter value={100 * storage.usedBytes / storage.totalBytes} />}
          </Panel>
          <Panel title="Disk activity" value={live.disk ? `${bytes(live.disk.readBytesPerSecond + live.disk.writeBytesPerSecond)}/s` : "—"}>
            {live.disk && <dl className="space-y-1.5 text-xs"><Fact label="Read">{bytes(live.disk.readBytesPerSecond)}/s</Fact><Fact label="Write">{bytes(live.disk.writeBytesPerSecond)}/s</Fact></dl>}
          </Panel>
          <Panel title="Network" value={live.network ? `${bytes(live.network.receiveBytesPerSecond + live.network.sendBytesPerSecond)}/s` : "—"}
            detail={live.network ? "" : "Not available"}>
            {live.network && <dl className="space-y-1.5 text-xs"><Fact label="Received">{bytes(live.network.receiveBytesPerSecond)}/s</Fact><Fact label="Sent">{bytes(live.network.sendBytesPerSecond)}/s</Fact></dl>}
          </Panel>
        </div>

        <ProcessTable live={live} />
      </>}
      <Backups />
    </div>
  );
}

/** Every running account plus what is left for the rest of the Pi; rows add up to the values above. */
function ProcessTable({ live }: { live: SystemSnapshot }) {
  const rows = [...live.processes].sort((a, b) => b.memoryBytes - a.memoryBytes);
  const sum = (value: (row: SystemProcess) => number) => rows.reduce((total, row) => total + value(row), 0);
  const accounts = rows.filter(row => row.id).length;
  const restCpu = live.cpu.percent === null ? null : Math.max(0, live.cpu.percent - sum(row => row.cpuPercent ?? 0));
  const restMemory = live.memory && Math.max(0, live.memory.usedBytes - sum(row => row.memoryBytes));
  return (
    <section className="space-y-3" aria-labelledby="processes-title">
      <div>
        <h2 id="processes-title" className="text-lg font-semibold" style={{ color: "var(--text)" }}>Usage per account</h2>
        <p className="mt-0.5 text-sm" style={{ color: "var(--text-muted)" }}>{accounts === 1 ? "1 account is running" : `${accounts} accounts are running`}, sorted by memory</p>
      </div>
      <div className="card min-w-0 overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead><tr style={{ borderBottom: "1px solid var(--border)" }}>
            {["Name", "User", "Edition"].map(title => <th key={title} className="px-4 py-3 text-xs font-medium uppercase tracking-wide" style={{ color: "var(--text-subtle)" }}>{title}</th>)}
            {["CPU", "Memory"].map(title => <th key={title} className="px-4 py-3 text-right text-xs font-medium uppercase tracking-wide" style={{ color: "var(--text-subtle)" }}>{title}</th>)}
          </tr></thead>
          <tbody>
            {rows.map(row => <ProcessRow key={row.id ?? "website"} name={row.id ? <Link to={`/accounts/${row.id}`} className="hover:underline">{row.name}</Link> : row.name}
              owner={row.owner} edition={row.edition === "BEDROCK" ? "Bedrock" : row.edition === "JAVA" ? "Java" : null} cpu={row.cpuPercent} memory={row.memoryBytes} />)}
            <ProcessRow name="Rest of the system" owner={null} edition={null} cpu={restCpu} memory={restMemory} muted />
          </tbody>
        </table>
      </div>
    </section>
  );
}

function ProcessRow({ name, owner, edition, cpu, memory, muted = false }: { name: ReactNode; owner: string | null; edition: string | null; cpu: number | null; memory: number | null; muted?: boolean }) {
  return (
    <tr style={{ borderTop: "1px solid var(--border)", color: "var(--text-muted)" }}>
      <td data-label="Name" className="px-4 py-2.5 font-medium" style={{ color: muted ? "var(--text-muted)" : "var(--text)" }}><span>{name}</span></td>
      <td data-label="User" className={`${owner ? "" : "desktop-only "}px-4 py-2.5`}>{owner ?? "—"}</td>
      <td data-label="Edition" className={`${edition ? "" : "desktop-only "}px-4 py-2.5`}>{edition ?? "—"}</td>
      <td data-label="CPU" className="px-4 py-2.5 tabular-nums lg:text-right">{cpu === null ? "—" : `${decimal.format(cpu)}%`}</td>
      <td data-label="Memory" className="px-4 py-2.5 tabular-nums lg:text-right">{memory === null ? "—" : bytes(memory)}</td>
    </tr>
  );
}

function Panel({ title, value, detail, warning = false, children }: { title: string; value: string; detail?: string; warning?: boolean; children?: ReactNode }) {
  return (
    <section className="card min-w-0 p-4" aria-label={title}>
      <h2 className="text-sm font-medium" style={{ color: "var(--text-muted)" }}>{title}</h2>
      <div className="mb-3 mt-1 flex flex-wrap items-baseline gap-x-3">
        <p className="text-2xl font-semibold tabular-nums" style={{ color: warning ? "var(--warning)" : "var(--text)" }}>{value}</p>
        {detail && <p className="text-xs tabular-nums" style={{ color: warning ? "var(--warning)" : "var(--text-subtle)" }}>{detail}</p>}
      </div>
      {children}
    </section>
  );
}

function Meter({ label, value }: { label?: string; value: number | null }) {
  return (
    <div className="flex items-center gap-3 text-xs" style={{ color: "var(--text-subtle)" }}>
      {label && <span className="w-12 shrink-0">{label}</span>}
      <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full" style={{ backgroundColor: "var(--accent-soft)" }} aria-hidden="true">
        <span className="block h-full rounded-full" style={{ width: `${value ?? 0}%`, backgroundColor: "var(--accent)", transition: "width 600ms ease" }} />
      </span>
      {label && <span className="w-10 shrink-0 text-right tabular-nums" style={{ color: "var(--text-muted)" }}>{value === null ? "—" : percent(value)}</span>}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return <div className="flex justify-between gap-3"><dt style={{ color: "var(--text-subtle)" }}>{label}</dt><dd className="tabular-nums" style={{ color: "var(--text-muted)" }}>{children}</dd></div>;
}
