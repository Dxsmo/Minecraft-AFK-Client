import { useEffect, useRef, useState } from "react";
import { applyColor, COLOR_PRESETS, DEFAULT_SWATCH } from "../lib/theme";
import { useAuth } from "../lib/useAuth";

/** Every user picks a colour for their own view; it is saved on the server and applies on all their devices. */
export function ColorSettings() {
  const { dashboardProfile } = useAuth();
  const { preferences, update, error, retry } = dashboardProfile;
  const saved = preferences?.color ?? null;
  // While the colour picker is being dragged, only the last colour is saved.
  const [draft, setDraft] = useState<string | null>(null);
  const waiting = useRef<{ timer: number; save: () => void } | null>(null);
  const updateRef = useRef(update);
  useEffect(() => { updateRef.current = update; });
  useEffect(() => () => { if (waiting.current) { clearTimeout(waiting.current.timer); waiting.current.save(); } }, []);

  const color = draft ?? saved;
  const custom = color !== null && !COLOR_PRESETS.some(preset => preset.value === color);

  function choose(value: string | null) {
    if (waiting.current) { clearTimeout(waiting.current.timer); waiting.current = null; }
    setDraft(null);
    if (value !== saved) update({ color: value }); else applyColor(value);
  }
  function chooseCustom(value: string) {
    if (waiting.current) clearTimeout(waiting.current.timer);
    setDraft(value);
    applyColor(value);
    const save = () => { waiting.current = null; updateRef.current({ color: value }); };
    waiting.current = { save, timer: window.setTimeout(() => { save(); setDraft(null); }, 400) };
  }

  return (
    <section className="card space-y-3 p-5" aria-labelledby="color-title">
      <div>
        <h2 id="color-title" className="text-sm font-semibold" style={{ color: "var(--text)" }}>Color</h2>
        <p className="mt-1 text-sm" style={{ color: "var(--text-muted)" }}>Only changes your own view, on all your devices.</p>
      </div>
      <fieldset className="color-options" disabled={!preferences} aria-labelledby="color-title">
        {COLOR_PRESETS.map(preset => <label key={preset.name} className="color-option" data-selected={color === preset.value}>
          <input type="radio" name="color" checked={color === preset.value} onChange={() => choose(preset.value)} />
          <span className="color-swatch" style={{ background: preset.value ?? DEFAULT_SWATCH }} />
          {preset.name}
        </label>)}
        <label className="color-option" data-selected={custom}>
          <input type="color" value={color ?? "#dc8a5c"} onChange={event => chooseCustom(event.target.value)} />
          <span className="color-swatch" style={{ background: custom ? color : "conic-gradient(#ee7d78, #d9b13b, #6cc07a, #3fbfb8, #6fa3f5, #a98bf0, #e57fb4, #ee7d78)" }} />
          Custom
        </label>
      </fieldset>
      {error && <p className="alert-error" role="alert">{error} <button type="button" className="underline" onClick={retry}>Try again</button></p>}
    </section>
  );
}
