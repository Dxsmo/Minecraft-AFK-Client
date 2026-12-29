import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useDeaths, type AccountDeath } from "../lib/useDeaths";

const VISIBLE = 3;

/** "04:12" today, "Yesterday 23:40", otherwise "27 Dec, 04:12". */
function when(iso: string): string {
  const at = new Date(iso), today = new Date(); today.setHours(0, 0, 0, 0);
  const time = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (at >= today) return time;
  if (at.getTime() >= today.getTime() - 86_400_000) return `Yesterday ${time}`;
  return `${at.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}, ${time}`;
}

/** Deaths of the user's accounts, top right on every page until each one is clicked. */
export function DeathAlerts() {
  const { deaths, open } = useDeaths();
  const navigate = useNavigate();
  const [all, setAll] = useState(false);
  if (!deaths.length) return null;
  const shown = all ? deaths : deaths.slice(0, VISIBLE);
  function show(death: AccountDeath) {
    open(death);
    navigate(`/accounts/${death.accountId}`);
  }
  return (
    <section className="death-alerts" aria-label="Deaths" aria-live="polite">
      {shown.map(death => (
        <button key={death.accountId} type="button" className="death-alert" onClick={() => show(death)}>
          <span className="death-heart" aria-hidden="true" />
          <span className="death-text">
            <span className="death-top">
              <span className="death-name">{death.name}</span>
              {death.count > 1 && <span className="death-count">×{death.count}</span>}
              <time dateTime={death.at}>{when(death.at)}</time>
            </span>
            <span className="death-message">{death.message}</span>
          </span>
        </button>
      ))}
      {deaths.length > shown.length && <button type="button" className="death-more" onClick={() => setAll(true)}>+{deaths.length - shown.length}</button>}
    </section>
  );
}
