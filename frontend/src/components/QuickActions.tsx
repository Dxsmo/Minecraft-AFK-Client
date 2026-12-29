import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { api, ApiError } from "../lib/api";

/** Same rule as the backend: Java names plus Bedrock/Floodgate prefixes. */
const PLAYER_NAME = /^[A-Za-z0-9_.*-]{1,32}$/;
const MAX_NAMES = 50;

interface Props {
  accountId: string;
  /** Homes from the last "/homes" answer. */
  homes: string[];
  tpaNames: string[];
  payNames: string[];
  online: boolean;
  /** Sends a slash command through the console; resolves to whether it was accepted. */
  onCommand: (command: string) => Promise<boolean>;
}

/** Quick buttons next to the console: homes, TPA, TPAHERE and PAY. */
export function QuickActions({ accountId, homes, tpaNames, payNames, online, onCommand }: Props) {
  const [sent, setSent] = useState<string | null>(null);
  const [payError, setPayError] = useState<string | null>(null);
  const sentTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(sentTimer.current), []);
  useEffect(() => setPayError(null), [accountId]);

  function flash(key: string, ms = 900) {
    setSent(key);
    window.clearTimeout(sentTimer.current);
    sentTimer.current = window.setTimeout(() => setSent(null), ms);
  }
  async function run(command: string, key: string) {
    if (online && await onCommand(command)) flash(key);
  }
  /** The bot asks for the balance, pays all of it and checks that it is gone. */
  async function pay(name: string) {
    setPayError(null);
    try {
      await api.post(`/minecraft/accounts/${accountId}/pay`, { name });
      flash(`pay:${name}`, 2500);
    } catch (err) {
      setPayError(err instanceof ApiError ? err.message : "The payment could not be started.");
    }
  }

  return (
    <aside className="quick-actions" aria-label="Quick commands">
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
          <p className="quick-empty">{online ? "Homes are loaded with /homes after joining." : "No homes known yet. They are loaded at the next start."}</p>
        )}
      </section>

      <PlayerList accountId={accountId} title="TPA" icon="users" path="tpa-names" saved={tpaNames}>
        {name => <>
          <button type="button" className="quick-chip" data-sent={sent === `tpa:${name}`} disabled={!online}
            title={`/tpa ${name}`} onClick={() => void run(`/tpa ${name}`, `tpa:${name}`)}>TPA</button>
          <button type="button" className="quick-chip" data-sent={sent === `tpahere:${name}`} disabled={!online}
            title={`/tpahere ${name}`} onClick={() => void run(`/tpahere ${name}`, `tpahere:${name}`)}>TPAHERE</button>
        </>}
      </PlayerList>

      <PlayerList accountId={accountId} title="PAY" icon="coin" path="pay-names" saved={payNames} error={payError}>
        {name => <button type="button" className="quick-chip quick-pay" data-sent={sent === `pay:${name}`} disabled={!online || sent?.startsWith("pay:")}
          title={`Pay everything to ${name}`} onClick={() => void pay(name)}>PAY</button>}
      </PlayerList>
    </aside>
  );
}

/** A saved list of player names, each with its own buttons. */
function PlayerList({ accountId, title, icon, path, saved, error: outerError, children }: {
  accountId: string; title: string; icon: "users" | "coin"; path: string; saved: string[]; error?: string | null; children: (name: string) => ReactNode;
}) {
  const [names, setNames] = useState(saved);
  const [draft, setDraft] = useState("");
  const [ownError, setError] = useState<string | null>(null);
  const saveQueue = useRef(Promise.resolve());
  const error = ownError ?? outerError;
  useEffect(() => { setNames(saved); setError(null); setDraft(""); }, [accountId, saved]);

  /** Saves in order; on failure the server's list is restored. */
  function save(next: string[], previous: string[]) {
    setNames(next);
    saveQueue.current = saveQueue.current.then(async () => {
      try {
        setNames((await api.put<{ names: string[] }>(`/minecraft/accounts/${accountId}/${path}`, { names: next })).names);
      } catch (err) {
        setNames(previous);
        setError(err instanceof ApiError ? `The list could not be saved: ${err.message}` : "The list could not be saved.");
      }
    });
  }

  function add(event: FormEvent) {
    event.preventDefault();
    const name = draft.trim();
    if (!name) return;
    if (!PLAYER_NAME.test(name)) { setError("Invalid player name (only letters, numbers, _ . * -; at most 32 characters)."); return; }
    setError(null);
    setDraft("");
    if (names.some(existing => existing.toLowerCase() === name.toLowerCase())) return;
    if (names.length >= MAX_NAMES) { setError(`At most ${MAX_NAMES} players.`); return; }
    save([...names, name], names);
  }

  return (
    <section className="quick-section" aria-labelledby={`quick-${path}`}>
      <h2 id={`quick-${path}`} className="quick-heading"><QuickIcon name={icon} />{title}</h2>
      <form className="quick-add" onSubmit={add}>
        <input value={draft} onChange={event => setDraft(event.target.value)} className="input" placeholder="Player…"
          aria-label={`Add player name (${title})`} maxLength={32} autoCapitalize="none" autoCorrect="off" spellCheck={false} />
        <button type="submit" className="quick-add-button" aria-label={`Add player (${title})`} disabled={!draft.trim()}>+</button>
      </form>
      {error && <p role="alert" className="quick-error">{error}</p>}
      {names.length > 0 && (
        <ul className="quick-list">
          {names.map(name => (
            <li key={name} className="quick-player">
              <button type="button" className="quick-remove" aria-label={`Remove ${name}`} title="Remove from the list"
                onClick={() => save(names.filter(entry => entry !== name), names)}>−</button>
              <span className="quick-name" title={name}>{name}</span>
              {children(name)}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function QuickIcon({ name }: { name: "home" | "users" | "coin" }) {
  const common = { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2,
    strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
  return name === "home" ? (
    <svg {...common}><path d="M3 10.5 12 3l9 7.5" /><path d="M5 9.5V21h14V9.5" /><path d="M10 21v-6h4v6" /></svg>
  ) : name === "coin" ? (
    <svg {...common}><circle cx="12" cy="12" r="9" /><path d="M14.8 9.2A3 2.2 0 0 0 12 7.8c-1.7 0-3 .8-3 2.1 0 3 6 1.2 6 4.2 0 1.3-1.3 2.1-3 2.1a3 2.2 0 0 1-2.800-1.4M12 6v12" /></svg>
  ) : (
    <svg {...common}><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M22 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></svg>
  );
}
