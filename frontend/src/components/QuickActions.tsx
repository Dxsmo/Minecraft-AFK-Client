import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "../lib/api";

/** Same rule as the backend: Java names plus Bedrock/Floodgate prefixes. */
const TPA_NAME = /^[A-Za-z0-9_.*-]{1,32}$/;
const MAX_TPA_NAMES = 50;

interface Props {
  accountId: string;
  /** Homes from the last "/homes" answer (queried 5s after every join). */
  homes: string[];
  tpaNames: string[];
  online: boolean;
  /** Sends a slash command through the console; resolves to whether it was accepted. */
  onCommand: (command: string) => Promise<boolean>;
}

/** Quick buttons next to the console: homes, TPA and TPAHERE. */
export function QuickActions({ accountId, homes, tpaNames, online, onCommand }: Props) {
  const [names, setNames] = useState(tpaNames);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const sentTimer = useRef<number | undefined>(undefined);
  const saveQueue = useRef(Promise.resolve());

  useEffect(() => { setNames(tpaNames); setError(null); setDraft(""); }, [accountId, tpaNames]);
  useEffect(() => () => window.clearTimeout(sentTimer.current), []);

  async function run(command: string, key: string) {
    if (!online) return;
    setError(null);
    if (await onCommand(command)) {
      setSent(key);
      window.clearTimeout(sentTimer.current);
      sentTimer.current = window.setTimeout(() => setSent(null), 900);
    }
  }

  /** Saves in order; on failure the server's list is restored. */
  function save(next: string[], previous: string[]) {
    setNames(next);
    saveQueue.current = saveQueue.current.then(async () => {
      try {
        const result = await api.put<{ names: string[] }>(`/minecraft/accounts/${accountId}/tpa-names`, { names: next });
        setNames(result.names);
      } catch (err) {
        setNames(previous);
        setError(err instanceof ApiError ? `Liste konnte nicht gespeichert werden: ${err.message}` : "Liste konnte nicht gespeichert werden.");
      }
    });
  }

  function add(event: React.FormEvent) {
    event.preventDefault();
    const name = draft.trim();
    if (!name) return;
    if (!TPA_NAME.test(name)) { setError("Ungültiger Spielername (nur Buchstaben, Zahlen, _ . * -; max. 32 Zeichen)."); return; }
    setError(null);
    setDraft("");
    if (names.some(existing => existing.toLowerCase() === name.toLowerCase())) return;
    if (names.length >= MAX_TPA_NAMES) { setError(`Maximal ${MAX_TPA_NAMES} Spieler.`); return; }
    save([...names, name], names);
  }

  return (
    <aside className="quick-actions" aria-label="Schnellbefehle">
      <section className="quick-section" aria-labelledby="quick-homes">
        <h2 id="quick-homes" className="quick-heading"><QuickIcon name="home" />Homes</h2>
        {homes.length > 0 ? (
          <ul className="quick-list">
            {homes.map(home => (
              <li key={home}>
                <button type="button" className="quick-home" data-sent={sent === `home:${home}`} disabled={!online}
                  title={`/home ${home}`} onClick={() => void run(`/home ${home}`, `home:${home}`)}>
                  <span className="truncate">{home}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="quick-empty">{online ? "Homes werden nach dem Join per /homes geladen." : "Noch keine Homes bekannt. Sie werden beim nächsten Start geladen."}</p>
        )}
      </section>

      <section className="quick-section" aria-labelledby="quick-tpa">
        <h2 id="quick-tpa" className="quick-heading"><QuickIcon name="users" />TPA</h2>
        <form className="quick-add" onSubmit={add}>
          <input value={draft} onChange={event => setDraft(event.target.value)} className="input" placeholder="Spieler…"
            aria-label="Spielername hinzufügen" maxLength={32} autoCapitalize="none" autoCorrect="off" spellCheck={false} />
          <button type="submit" className="quick-add-button" aria-label="Spieler hinzufügen" disabled={!draft.trim()}>+</button>
        </form>
        {error && <p role="alert" className="quick-error">{error}</p>}
        {names.length > 0 && (
          <ul className="quick-list">
            {names.map(name => (
              <li key={name} className="quick-player">
                <button type="button" className="quick-remove" aria-label={`${name} entfernen`} title="Aus der Liste entfernen"
                  onClick={() => save(names.filter(entry => entry !== name), names)}>−</button>
                <span className="quick-name" title={name}>{name}</span>
                <button type="button" className="quick-chip" data-sent={sent === `tpa:${name}`} disabled={!online}
                  title={`/tpa ${name}`} onClick={() => void run(`/tpa ${name}`, `tpa:${name}`)}>TPA</button>
                <button type="button" className="quick-chip" data-sent={sent === `tpahere:${name}`} disabled={!online}
                  title={`/tpahere ${name}`} onClick={() => void run(`/tpahere ${name}`, `tpahere:${name}`)}>TPAHERE</button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </aside>
  );
}

function QuickIcon({ name }: { name: "home" | "users" }) {
  const common = { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2,
    strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
  return name === "home" ? (
    <svg {...common}><path d="M3 10.5 12 3l9 7.5" /><path d="M5 9.5V21h14V9.5" /><path d="M10 21v-6h4v6" /></svg>
  ) : (
    <svg {...common}><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M22 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></svg>
  );
}
