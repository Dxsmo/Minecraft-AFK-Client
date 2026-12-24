import { useState, type FormEvent, type ReactNode } from "react";
import { api, ApiError } from "../lib/api";
import { usePolling } from "../lib/polling";
import { deviceLabel } from "../lib/userAgent";
import type { BannedIp, LoginEntry, ManagedUser } from "../lib/types";

const PAGE = 25;
const MAX_ENTRIES = 1000;
type Logins = { currentIp: string; hasMore: boolean; logins: LoginEntry[] };
const dateTime = new Intl.DateTimeFormat("de-DE", { dateStyle: "short", timeStyle: "medium" });
/** IPv6 bans always cover the whole connection (/64), shown the way routers print it. */
const networkLabel = (network: string) => network.endsWith("::") ? `${network}/64` : network;

/** Login history with IP addresses and the IP bans; both share one refresh. */
export function LoginSecurity({ users }: { users: ManagedUser[] }) {
  const [data, setData] = useState<Logins | null>(null);
  const [bans, setBans] = useState<BannedIp[] | null>(null);
  const [userId, setUserId] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function load(signal?: AbortSignal) {
    try {
      const [logins, banned] = await Promise.all([
        api.get<Logins>(`/security/logins?limit=${limit}${userId ? `&userId=${encodeURIComponent(userId)}` : ""}`, { signal }),
        api.get<BannedIp[]>("/security/ip-bans", { signal }),
      ]);
      if (signal?.aborted) return;
      setData(logins); setBans(banned); setError(null);
    } catch (err) {
      if (signal?.aborted) return;
      setError(err instanceof ApiError ? err.message : "Logins konnten nicht geladen werden");
      throw err;
    }
  }
  usePolling(load, 15_000, true, false, `${userId}:${limit}`);

  async function change(action: () => Promise<string>) {
    setBusy(true); setError(null); setNotice(null);
    try { setNotice(await action()); await load(); return true; }
    catch (err) { setError(err instanceof ApiError ? err.message : "Änderung konnte nicht gespeichert werden"); return false; }
    finally { setBusy(false); }
  }
  const ban = (ip: string, reason?: string) => change(async () => {
    const result = await api.post<{ ip: string; endedSessions: number }>("/security/ip-bans", { ip, reason });
    return `${networkLabel(result.ip)} ist gesperrt.${result.endedSessions ? ` ${result.endedSessions === 1 ? "Eine Anmeldung wurde" : `${result.endedSessions} Anmeldungen wurden`} sofort beendet.` : ""}`;
  });
  const unban = (ip: string) => change(async () => {
    await api.delete(`/security/ip-bans/${encodeURIComponent(ip)}`);
    return `${networkLabel(ip)} ist wieder freigegeben.`;
  });

  function banLogin(entry: LoginEntry) {
    // Everybody who successfully used this connection loses access: say so before.
    const names = [...new Set((data?.logins ?? []).filter(other => other.network === entry.network && other.success && other.username).map(other => other.username))];
    const affected = names.length ? `\n\nVon dort hat sich angemeldet: ${names.join(", ")}` : "";
    if (!confirm(`IP ${networkLabel(entry.network)} sperren?\n\nVon dort ist die Website dann nicht mehr erreichbar, laufende Anmeldungen werden sofort beendet.${affected}`)) return;
    void ban(entry.ip, entry.username ? `Login als ${entry.username}` : undefined);
  }

  return (
    <>
      <section className="space-y-3" aria-labelledby="login-history-title">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 id="login-history-title" className="text-lg font-semibold" style={{ color: "var(--text)" }}>Logins</h2>
            <p className="mt-0.5 text-sm" style={{ color: "var(--text-muted)" }}>
              Alle Anmeldungen der letzten 90 Tage mit IP-Adresse{data ? `. Deine IP: ${data.currentIp}` : ""}
            </p>
          </div>
          <div>
            <label className="label" htmlFor="login-user">Benutzer</label>
            <select id="login-user" value={userId} onChange={event => { setUserId(event.target.value); setLimit(PAGE); }} className="input w-48">
              <option value="">Alle Benutzer</option>
              {users.map(user => <option key={user.id} value={user.id}>{user.username}</option>)}
            </select>
          </div>
        </div>
        {error && <p className="alert-error" role="alert">{error}</p>}
        {notice && <p role="status" className="alert-success">{notice}</p>}
        <div className="card min-w-0 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead><tr style={{ borderBottom: "1px solid var(--border)" }}>
              <Th>Zeit</Th><Th>Benutzer</Th><Th>IP-Adresse</Th><Th>Gerät</Th><Th>Ergebnis</Th><Th>Aktion</Th>
            </tr></thead>
            <tbody>
              {(data?.logins ?? []).map(entry => (
                <tr key={entry.id} style={{ borderTop: "1px solid var(--border)" }}>
                  <Td label="Zeit"><span className="whitespace-nowrap tabular-nums">{dateTime.format(new Date(entry.createdAt))}</span></Td>
                  <Td label="Benutzer"><span className="font-medium" style={{ color: entry.username ? "var(--text)" : "var(--text-subtle)" }}>{entry.username ?? "Unbekannter Name"}</span></Td>
                  <Td label="IP-Adresse">
                    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="break-all font-mono text-xs" style={{ color: "var(--text)" }}>{entry.ip}</span>
                      {entry.own && <Badge>deine IP</Badge>}
                      {entry.newNetwork && !entry.own && <Badge tone="warning" title="Erste Anmeldung dieses Benutzers von dieser IP">neue IP</Badge>}
                      {entry.banned && <Badge tone="danger">gesperrt</Badge>}
                    </span>
                  </Td>
                  <Td label="Gerät"><span title={entry.userAgent ?? undefined}>{deviceLabel(entry.userAgent)}</span></Td>
                  <Td label="Ergebnis"><span style={{ color: entry.success ? "var(--text-muted)" : "var(--danger)" }}>{entry.success ? "Angemeldet" : "Fehlgeschlagen"}</span></Td>
                  <Td label="Aktion">
                    {entry.banned ? <button type="button" disabled={busy} onClick={() => void unban(entry.network)} className="btn btn-secondary btn-sm">Entsperren</button>
                      : entry.own || entry.local ? <span className="text-xs" style={{ color: "var(--text-subtle)" }}>{entry.own ? "—" : "lokales Netz"}</span>
                        : <button type="button" disabled={busy} onClick={() => banLogin(entry)} className="btn btn-danger btn-sm" aria-label={`IP ${entry.ip} sperren`}>IP sperren</button>}
                  </Td>
                </tr>
              ))}
            </tbody>
          </table>
          {data?.logins.length === 0 && <Empty>Noch keine Logins aufgezeichnet.</Empty>}
          {!data && !error && <Empty>Logins werden geladen…</Empty>}
        </div>
        {data?.hasMore && limit < MAX_ENTRIES && <button type="button" className="btn btn-secondary btn-sm"
          onClick={() => setLimit(current => Math.min(MAX_ENTRIES, current * 2))}>Ältere Logins anzeigen</button>}
      </section>

      <section className="space-y-3" aria-labelledby="ip-bans-title">
        <div>
          <h2 id="ip-bans-title" className="text-lg font-semibold" style={{ color: "var(--text)" }}>Gesperrte IPs</h2>
          <p className="mt-0.5 text-sm" style={{ color: "var(--text-muted)" }}>
            Von diesen Adressen ist die Website nicht erreichbar. Nach 15 falschen Passwörtern in 10 Minuten wird eine IP automatisch gesperrt.
          </p>
        </div>
        <BanForm busy={busy} onBan={ban} />
        <div className="card min-w-0 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead><tr style={{ borderBottom: "1px solid var(--border)" }}>
              <Th>IP-Adresse</Th><Th>Grund</Th><Th>Gesperrt von</Th><Th>Seit</Th><Th>Aktion</Th>
            </tr></thead>
            <tbody>
              {(bans ?? []).map(entry => (
                <tr key={entry.ip} style={{ borderTop: "1px solid var(--border)" }}>
                  <Td label="IP-Adresse"><span className="break-all font-mono text-xs" style={{ color: "var(--text)" }}>{networkLabel(entry.ip)}</span></Td>
                  <Td label="Grund">{entry.reason || "—"}</Td>
                  <Td label="Von">{entry.auto ? "automatisch" : entry.createdBy?.username ?? "manuell"}</Td>
                  <Td label="Seit">{dateTime.format(new Date(entry.createdAt))}</Td>
                  <Td label="Aktion"><button type="button" disabled={busy} onClick={() => void unban(entry.ip)} className="btn btn-secondary btn-sm">Entsperren</button></Td>
                </tr>
              ))}
            </tbody>
          </table>
          {bans?.length === 0 && <Empty>Keine gesperrten IPs.</Empty>}
        </div>
      </section>
    </>
  );
}

function BanForm({ busy, onBan }: { busy: boolean; onBan: (ip: string, reason?: string) => Promise<boolean> }) {
  const [ip, setIp] = useState("");
  const [reason, setReason] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (await onBan(ip.trim(), reason.trim() || undefined)) { setIp(""); setReason(""); }
  }
  return (
    <form onSubmit={event => void submit(event)} className="card flex flex-wrap items-end gap-3 p-4" autoComplete="off">
      <div>
        <label className="label" htmlFor="ban-ip">IP-Adresse</label>
        <input id="ban-ip" required value={ip} onChange={event => setIp(event.target.value)} placeholder="203.0.113.7" className="input w-48" autoComplete="off" />
      </div>
      <div>
        <label className="label" htmlFor="ban-reason">Grund (optional)</label>
        <input id="ban-reason" value={reason} onChange={event => setReason(event.target.value)} maxLength={200} className="input w-56" autoComplete="off" />
      </div>
      <button type="submit" disabled={busy} className="btn btn-primary">IP sperren</button>
    </form>
  );
}

const TONES = {
  neutral: { color: "var(--text-muted)", backgroundColor: "var(--accent-soft)" },
  warning: { color: "var(--warning)", backgroundColor: "rgba(251,191,36,0.12)" },
  danger: { color: "var(--danger)", backgroundColor: "rgba(248,113,113,0.12)" },
};
function Badge({ children, tone = "neutral", title }: { children: ReactNode; tone?: keyof typeof TONES; title?: string }) {
  return <span title={title} className="whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-medium" style={TONES[tone]}>{children}</span>;
}
function Th({ children }: { children: ReactNode }) {
  return <th className="px-4 py-3 text-xs font-medium uppercase tracking-wide" style={{ color: "var(--text-subtle)" }}>{children}</th>;
}
function Td({ children, label }: { children: ReactNode; label: string }) {
  return <td data-label={label} className="px-4 py-3" style={{ color: "var(--text-muted)" }}>{children}</td>;
}
function Empty({ children }: { children: ReactNode }) {
  return <div className="p-8 text-center text-sm" style={{ color: "var(--text-subtle)" }}>{children}</div>;
}
