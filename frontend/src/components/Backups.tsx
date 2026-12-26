import { useState } from "react";
import { api, ApiError } from "../lib/api";
import { formatBytes } from "../lib/formatBytes";
import { usePolling } from "../lib/polling";
import type { BackupStatus } from "../lib/types";

const dateTime = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" });

/** Nightly backups: what exists, one by hand, and the download. */
export function Backups() {
  const [status, setStatus] = useState<BackupStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);

  async function load(signal?: AbortSignal) {
    try {
      const next = await api.get<BackupStatus>("/system/backups", { signal });
      if (!signal?.aborted) setStatus(next);
    } catch (err) {
      if (!signal?.aborted) setError(err instanceof ApiError ? err.message : "The backups could not be loaded");
      throw err;
    }
  }
  usePolling(load, status?.running ? 3000 : 60_000);

  async function create() {
    setError(null);
    try { setStatus(await api.post<BackupStatus>("/system/backups")); }
    catch (err) { setError(err instanceof ApiError ? err.message : "The backup could not be started"); }
  }

  async function download(name: string) {
    setError(null); setDownloading(name);
    try {
      const response = await fetch(`/api/system/backups/${name}`, { credentials: "include" });
      if (!response.ok) throw new ApiError(response.status, (await response.json().catch(() => null))?.error ?? "The backup could not be downloaded");
      const url = URL.createObjectURL(await response.blob());
      const link = Object.assign(document.createElement("a"), { href: url, download: name });
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) { setError(err instanceof ApiError ? err.message : "The backup could not be downloaded"); }
    finally { setDownloading(null); }
  }

  return (
    <section className="space-y-3" aria-labelledby="backups-title">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="backups-title" className="text-lg font-semibold" style={{ color: "var(--text)" }}>Backups</h2>
          <p className="mt-0.5 text-sm" style={{ color: "var(--text-muted)" }}>
            Every night at 04:30: accounts, settings, history and Microsoft sign-ins. The latest {status?.keep ?? 7} are kept.
          </p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" disabled={!status || status.running} onClick={() => void create()}>
          {status?.running ? "Backing up…" : "Back up now"}
        </button>
      </div>
      {(error ?? status?.error) && <p className="alert-error" role="alert">{error ?? `The last backup failed: ${status?.error}`}</p>}
      {status?.sameDisk && <p className="text-sm" style={{ color: "var(--warning)" }}>
        The backups are on the same disk as the data and would be lost with it. Set BACKUP_DIR to another drive or download one from time to time.
      </p>}
      <div className="card min-w-0">
        {status?.backups.map(backup => (
          <div key={backup.name} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5 text-sm [&+&]:border-t" style={{ borderColor: "var(--border)", color: "var(--text-muted)" }}>
            <span className="tabular-nums" style={{ color: "var(--text)" }}>{dateTime.format(new Date(backup.createdAt))}</span>
            <span className="flex items-center gap-4 tabular-nums">
              {formatBytes(backup.sizeBytes)}
              <button type="button" className="btn btn-ghost btn-sm" disabled={downloading !== null} aria-label={`Download the backup from ${dateTime.format(new Date(backup.createdAt))}`}
                onClick={() => void download(backup.name)}>{downloading === backup.name ? "Downloading…" : "Download"}</button>
            </span>
          </div>
        ))}
        {status?.backups.length === 0 && <p className="p-6 text-center text-sm" style={{ color: "var(--text-subtle)" }}>No backup yet. The first one is made automatically within minutes.</p>}
        {!status && !error && <p className="p-6 text-center text-sm" style={{ color: "var(--text-subtle)" }}>Loading backups…</p>}
      </div>
    </section>
  );
}
