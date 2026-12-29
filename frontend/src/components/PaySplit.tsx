import { useRef, type CSSProperties } from "react";

export interface PayReceiver { name: string; percent: number }

/** Java names plus Bedrock prefixes such as "."; the same rule as the backend. */
export const PAY_NAME = /^[A-Za-z0-9_.*-]{1,32}$/;
const MAX_RECEIVERS = 8;
/** Lightness of each share: neighbours always differ clearly, whatever colour the user chose. */
const TONES = [0.74, 0.52, 0.39, 0.64, 0.46, 0.34, 0.69, 0.56];

function evenly(count: number): number[] {
  const share = Math.floor(100 / count), rest = 100 - share * count;
  return Array.from({ length: count }, (_, index) => share + (index < rest ? 1 : 0));
}
const isEven = (receivers: PayReceiver[]) => {
  const all = receivers.map(entry => entry.percent);
  return Math.max(...all) - Math.min(...all) <= 1;
};
const withShares = (receivers: PayReceiver[], shares: number[]) => receivers.map((entry, index) => ({ ...entry, percent: shares[index] }));

/** Sets one share; the ones below (then above) give or take the difference, so the total stays 100. */
function setShare(receivers: PayReceiver[], index: number, value: number): PayReceiver[] {
  const shares = receivers.map(entry => entry.percent);
  const wanted = Math.min(100 - (shares.length - 1), Math.max(1, Math.round(value)));
  const others = [...shares.keys()].slice(index + 1).concat([...shares.keys()].slice(0, index).reverse());
  let missing = wanted - shares[index];
  shares[index] = wanted;
  if (missing < 0) shares[others[0]] -= missing;
  else for (const other of others) {
    const taken = Math.min(missing, shares[other] - 1);
    shares[other] -= taken; missing -= taken;
  }
  return withShares(receivers, shares);
}

/** Who gets how much: one bar that is always full, with a handle between two receivers. */
export function PaySplit({ receivers, onChange }: { receivers: PayReceiver[]; onChange: (receivers: PayReceiver[]) => void }) {
  const bar = useRef<HTMLDivElement>(null);
  const several = receivers.length > 1;

  function add() {
    if (isEven(receivers)) { onChange(withShares([...receivers, { name: "", percent: 0 }], evenly(receivers.length + 1))); return; }
    // The largest share gives half of itself.
    const largest = receivers.reduce((best, entry, index) => entry.percent > receivers[best].percent ? index : best, 0);
    const half = Math.floor(receivers[largest].percent / 2);
    onChange([...receivers.map((entry, index) => index === largest ? { ...entry, percent: entry.percent - half } : entry), { name: "", percent: half }]);
  }
  function remove(index: number) {
    const left = receivers.filter((_, at) => at !== index);
    if (isEven(receivers)) { onChange(withShares(left, evenly(left.length))); return; }
    const heir = Math.min(index, left.length - 1);
    onChange(left.map((entry, at) => at === heir ? { ...entry, percent: entry.percent + receivers[index].percent } : entry));
  }
  /** Moves the border between `index` and the next receiver to `position` (0-100). */
  function moveBorder(index: number, position: number) {
    const start = receivers.slice(0, index).reduce((sum, entry) => sum + entry.percent, 0);
    const pair = receivers[index].percent + receivers[index + 1].percent;
    const share = Math.min(pair - 1, Math.max(1, Math.round(position - start)));
    if (share === receivers[index].percent) return;
    onChange(receivers.map((entry, at) => at === index ? { ...entry, percent: share } : at === index + 1 ? { ...entry, percent: pair - share } : entry));
  }
  function drag(index: number, event: React.PointerEvent) {
    if (event.currentTarget.closest("fieldset:disabled")) return;
    if (!event.currentTarget.hasPointerCapture(event.pointerId) || !bar.current) return;
    const box = bar.current.getBoundingClientRect();
    moveBorder(index, (event.clientX - box.left) / box.width * 100);
  }

  let end = 0;
  return (
    <div className="pay-split">
      <div ref={bar} className="pay-split-bar">
        {receivers.map((entry, index) => {
          end += entry.percent;
          const border = end;
          return (
            <div key={index} className="pay-split-part" data-light={TONES[index] > 0.58} style={{ flexGrow: entry.percent, "--tone": TONES[index] } as CSSProperties}
              title={`${entry.name || "?"} ${entry.percent} %`}>
              <span className="pay-split-label">
                <span className="pay-split-value">{entry.percent}%</span>
                <span className="pay-split-name">{entry.name}</span>
              </span>
              {index < receivers.length - 1 && (
                <span className="pay-split-handle" role="slider" tabIndex={0} aria-label={`Share of ${entry.name || `receiver ${index + 1}`}`}
                  aria-valuemin={1} aria-valuemax={99} aria-valuenow={entry.percent}
                  onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); }}
                  onPointerMove={event => drag(index, event)}
                  onKeyDown={event => {
                    const step = event.key === "ArrowRight" || event.key === "ArrowUp" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowDown" ? -1 : 0;
                    if (step && !event.currentTarget.closest("fieldset:disabled")) { event.preventDefault(); moveBorder(index, border + step); }
                  }} />
              )}
            </div>
          );
        })}
      </div>
      <ul className="pay-split-list">
        {receivers.map((entry, index) => {
          const invalid = entry.name.trim() !== "" && !PAY_NAME.test(entry.name.trim());
          return (
            <li key={index} style={{ "--tone": TONES[index] } as CSSProperties}>
              <span className="pay-split-dot" aria-hidden="true" />
              <input className="input" value={entry.name} placeholder="Player…" aria-label={`Receiver ${index + 1}`} aria-invalid={invalid} maxLength={32}
                autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
                onChange={event => onChange(receivers.map((other, at) => at === index ? { ...other, name: event.target.value } : other))} />
              <label className="pay-split-percent">
                <input inputMode="numeric" value={entry.percent} disabled={!several} aria-label={`Percent for ${entry.name || `receiver ${index + 1}`}`}
                  onFocus={event => event.target.select()}
                  onChange={event => {
                    const value = Number(event.target.value.replace(/\D/g, "").slice(0, 3));
                    if (value) onChange(setShare(receivers, index, value));
                  }} />%
              </label>
              <button type="button" className="quick-remove" aria-label={`Remove ${entry.name || `receiver ${index + 1}`}`} title="Remove"
                style={several ? undefined : { visibility: "hidden" }} onClick={() => remove(index)}>×</button>
            </li>
          );
        })}
      </ul>
      {receivers.length < MAX_RECEIVERS && <button type="button" className="btn btn-secondary btn-sm" onClick={add}>+ Add player</button>}
    </div>
  );
}
