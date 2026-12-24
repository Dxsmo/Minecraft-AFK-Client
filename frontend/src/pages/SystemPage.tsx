import { useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { api, ApiError } from "../lib/api";
import { usePolling } from "../lib/polling";
import { LoadChart, type LoadPoint } from "../components/LoadChart";
import type { SystemHistoryPoint, SystemProcess, SystemSnapshot } from "../lib/types";

const LIVE_MS = 2000;
const HISTORY_MS = 30_000;
/** A Raspberry Pi slows itself down from here on. */
const THROTTLE_CELSIUS = 80;
const decimal = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 0 });
const percent = (value: number) => `${whole.format(value)} %`;
const degrees = (value: number) => `${whole.format(value)} °C`;

function bytes(value: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${(unit < 3 ? whole : decimal).format(value)} ${units[unit]}`;
}
function duration(seconds: number): string {
  const days = Math.floor(seconds / 86_400), hours = Math.floor(seconds % 86_400 / 3600), minutes = Math.floor(seconds % 3600 / 60);
  return days ? `${days} ${days === 1 ? "Tag" : "Tagen"} ${hours} Std.` : hours ? `${hours} Std. ${minutes} Min.` : `${minutes} Min.`;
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
      if (!signal.aborted) setError(err instanceof ApiError ? err.message : "Verbindung zum Raspberry Pi unterbrochen");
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
            {live ? [live.model, `läuft seit ${duration(live.uptimeSeconds)}`].filter(Boolean).join(" · ") : "Auslastung wird geladen…"}
          </p>
        </div>
        {live && <p className="flex items-center gap-2 text-xs tabular-nums" role="status" style={{ color: error ? "var(--warning)" : "var(--text-muted)" }}>
          <span className="h-2 w-2 rounded-full" style={{ backgroundColor: error ? "var(--warning)" : "#38bdf8" }} aria-hidden="true" />
          {error ? `Unterbrochen, Stand ${new Date(live.at).toLocaleTimeString("de-DE")}` : "Live, alle 2 Sekunden"}
        </p>}
      </div>

      {error && !live && <p className="alert-error" role="alert">{error}</p>}
      {live?.undervoltage && <p className="alert-error" role="alert">Der Raspberry Pi meldet zu wenig Spannung. Netzteil und Kabel prüfen, sonst wird er langsamer oder startet neu.</p>}

      {live && <>
        <div className="grid gap-3 lg:grid-cols-3">
          <Panel title="Prozessor" value={live.cpu.percent === null ? "—" : percent(live.cpu.percent)}
            detail={[live.cpu.frequencyMhz && `${decimal.format(live.cpu.frequencyMhz / 1000)} GHz`, live.cpu.cores.length && `${live.cpu.cores.length} Kerne`].filter(Boolean).join(" · ")}>
            <LoadChart points={charts.cpu} label="Prozessor" format={percent} />
            <div className="mt-3 space-y-1.5">
              {live.cpu.cores.map((core, index) => <Meter key={index} label={`Kern ${index + 1}`} value={core} />)}
            </div>
          </Panel>
          <Panel title="Arbeitsspeicher" value={memory ? percent(100 * memory.usedBytes / memory.totalBytes) : "—"}
            detail={memory ? `${bytes(memory.usedBytes)} von ${bytes(memory.totalBytes)}` : ""}>
            <LoadChart points={charts.memory} label="Arbeitsspeicher" format={percent} />
            {memory && <dl className="mt-3 space-y-1.5 text-xs">
              <Fact label="Noch frei">{bytes(memory.totalBytes - memory.usedBytes)}</Fact>
              {memory.swapTotalBytes > 0 && <Fact label="Ausgelagert (Swap)">{bytes(memory.swapUsedBytes)} von {bytes(memory.swapTotalBytes)}</Fact>}
            </dl>}
          </Panel>
          <Panel title="Temperatur" value={live.temperatureCelsius === null ? "—" : degrees(live.temperatureCelsius)}
            detail={hot ? "Zu heiß, der Pi drosselt" : live.temperatureCelsius === null ? "Kein Sensor gefunden" : "Im normalen Bereich"} warning={hot}>
            <LoadChart points={charts.temperature} label="Temperatur" format={degrees} limit={{ value: THROTTLE_CELSIUS, label: "drosselt ab 80 °C" }} />
            {live.fanRpm !== null && <dl className="mt-3 text-xs"><Fact label="Lüfter">{live.fanRpm ? `${whole.format(live.fanRpm)} U/min` : "steht"}</Fact></dl>}
          </Panel>
          <Panel title="Speicherplatz" value={storage ? percent(100 * storage.usedBytes / storage.totalBytes) : "—"}
            detail={storage ? `${bytes(storage.usedBytes)} von ${bytes(storage.totalBytes)} belegt` : ""}
            warning={!!storage && storage.usedBytes / storage.totalBytes >= 0.9}>
            {storage && <Meter value={100 * storage.usedBytes / storage.totalBytes} />}
          </Panel>
          <Panel title="Datenträger" value={live.disk ? `${bytes(live.disk.readBytesPerSecond + live.disk.writeBytesPerSecond)}/s` : "—"}>
            {live.disk && <dl className="space-y-1.5 text-xs"><Fact label="Lesen">{bytes(live.disk.readBytesPerSecond)}/s</Fact><Fact label="Schreiben">{bytes(live.disk.writeBytesPerSecond)}/s</Fact></dl>}
          </Panel>
          <Panel title="Netzwerk" value={live.network ? `${bytes(live.network.receiveBytesPerSecond + live.network.sendBytesPerSecond)}/s` : "—"}
            detail={live.network ? "" : "Nicht verfügbar"}>
            {live.network && <dl className="space-y-1.5 text-xs"><Fact label="Empfangen">{bytes(live.network.receiveBytesPerSecond)}/s</Fact><Fact label="Senden">{bytes(live.network.sendBytesPerSecond)}/s</Fact></dl>}
          </Panel>
        </div>

        <ProcessTable live={live} />
      </>}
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
        <h2 id="processes-title" className="text-lg font-semibold" style={{ color: "var(--text)" }}>Verbrauch pro Account</h2>
        <p className="mt-0.5 text-sm" style={{ color: "var(--text-muted)" }}>{accounts === 1 ? "1 Account läuft" : `${accounts} Accounts laufen`}, sortiert nach Arbeitsspeicher</p>
      </div>
      <div className="card min-w-0 overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead><tr style={{ borderBottom: "1px solid var(--border)" }}>
            {["Name", "Benutzer", "Edition"].map(title => <th key={title} className="px-4 py-3 text-xs font-medium uppercase tracking-wide" style={{ color: "var(--text-subtle)" }}>{title}</th>)}
            {["Prozessor", "Arbeitsspeicher"].map(title => <th key={title} className="px-4 py-3 text-right text-xs font-medium uppercase tracking-wide" style={{ color: "var(--text-subtle)" }}>{title}</th>)}
          </tr></thead>
          <tbody>
            {rows.map(row => <ProcessRow key={row.id ?? "website"} name={row.id ? <Link to={`/accounts/${row.id}`} className="hover:underline">{row.name}</Link> : row.name}
              owner={row.owner} edition={row.edition === "BEDROCK" ? "Bedrock" : row.edition === "JAVA" ? "Java" : null} cpu={row.cpuPercent} memory={row.memoryBytes} />)}
            <ProcessRow name="Übriges System" owner={null} edition={null} cpu={restCpu} memory={restMemory} muted />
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
      <td data-label="Benutzer" className={`${owner ? "" : "desktop-only "}px-4 py-2.5`}>{owner ?? "—"}</td>
      <td data-label="Edition" className={`${edition ? "" : "desktop-only "}px-4 py-2.5`}>{edition ?? "—"}</td>
      <td data-label="Prozessor" className="px-4 py-2.5 tabular-nums lg:text-right">{cpu === null ? "—" : `${decimal.format(cpu)} %`}</td>
      <td data-label="Speicher" className="px-4 py-2.5 tabular-nums lg:text-right">{memory === null ? "—" : bytes(memory)}</td>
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
