import { useEffect, useMemo, useState, type FormEvent } from "react";
import qrcode from "qrcode-generator";
import { api, ApiError } from "../lib/api";
import { useAuth } from "../lib/useAuth";

type Status = { enabled: boolean; recoveryCodesLeft: number; /** No code is asked for here. */ verifiedIps: string[] };
type Setup = { secret: string; uri: string };
/** What the form below is asking for right now. */
type Step = "idle" | "password" | "scan" | "codes" | "disable" | "renew";

export function TwoFactorSettings() {
  const { user } = useAuth();
  const [status, setStatus] = useState<Status | null>(null);
  const [step, setStep] = useState<Step>("idle");
  const [setup, setSetup] = useState<Setup | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    api.get<Status>("/auth/2fa").then(value => { if (active) setStatus(value); }, () => { if (active) setError("The two-factor status could not be loaded"); });
    return () => { active = false; };
  }, []);

  function open(next: Step) { setStep(next); setPassword(""); setCode(""); setError(null); }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setError(null);
    try {
      if (step === "password") {
        setSetup(await api.post<Setup>("/auth/2fa/setup", { password }));
        open("scan");
      } else if (step === "scan" || step === "renew") {
        const result = await api.post<{ recoveryCodes: string[] }>(step === "scan" ? "/auth/2fa/enable" : "/auth/2fa/recovery-codes", step === "scan" ? { code } : { password, code });
        setRecoveryCodes(result.recoveryCodes); setSetup(null);
        setStatus(await api.get<Status>("/auth/2fa"));
        open("codes");
      } else if (step === "disable") {
        await api.post("/auth/2fa/disable", { password, code });
        setStatus({ enabled: false, recoveryCodesLeft: 0, verifiedIps: [] });
        open("idle");
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "That did not work. Please try again.");
    } finally { setBusy(false); }
  }

  async function forgetIps() {
    setBusy(true); setError(null);
    try { setStatus(await api.delete<Status>("/auth/2fa/verified-ips")); }
    catch (err) { setError(err instanceof ApiError ? err.message : "The IP addresses could not be removed"); }
    finally { setBusy(false); }
  }

  function saveCodes() {
    const text = `Minecraft AFK recovery codes for ${user?.username}\nEach code works once instead of the 6-digit code.\n\n${recoveryCodes.join("\n")}\n`;
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    Object.assign(document.createElement("a"), { href: url, download: "minecraft-afk-recovery-codes.txt" }).click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  const muted = { color: "var(--text-muted)" }, subtle = { color: "var(--text-subtle)" };
  return (
    <section className="card space-y-3 p-5" aria-labelledby="two-factor-title">
      <div className="flex items-center justify-between gap-3">
        <h2 id="two-factor-title" className="text-sm font-semibold" style={{ color: "var(--text)" }}>Two-factor authentication (2FA)</h2>
        {status && <span className="text-xs font-medium" style={{ color: status.enabled ? "#38bdf8" : "var(--text-subtle)" }}>{status.enabled ? "On" : "Off"}</span>}
      </div>

      {step === "idle" && status && (status.enabled ? <>
        <p className="text-sm" style={muted}>Signing in from a new IP address asks for a code from your authenticator app. Verified addresses need only the password until they are unused for 30 days. {status.recoveryCodesLeft} of 10 recovery codes are left.</p>
        {status.verifiedIps.length > 0 && <div>
          <p className="label">Verified IP addresses</p>
          <ul className="max-h-24 space-y-1 overflow-y-auto font-mono text-xs" style={muted}>{status.verifiedIps.map(ip => <li key={ip} className="break-all">{ip.endsWith("::") ? `${ip}/64` : ip}</li>)}</ul>
        </div>}
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => open("renew")}>New recovery codes</button>
          {status.verifiedIps.length > 0 && <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void forgetIps()}>Forget all IPs</button>}
          <button type="button" className="btn btn-danger btn-sm" onClick={() => open("disable")}>Turn off</button>
        </div>
      </> : <>
        <p className="text-sm" style={muted}>Protects your login with a 6-digit code in addition to the password. Works with Apple Passwords, Authy, Google Authenticator and other authenticator apps.</p>
        <button type="button" className="btn btn-primary w-full" onClick={() => open("password")}>Set up 2FA</button>
      </>)}

      {step === "codes" && <>
        <p className="text-sm" style={muted}>2FA is on. Keep these recovery codes somewhere safe: each one signs you in once if you lose your phone. They are shown only now.</p>
        <ul className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-lg p-3 font-mono text-sm" style={{ backgroundColor: "var(--surface)", color: "var(--text)" }}>
          {recoveryCodes.map(entry => <li key={entry}>{entry}</li>)}
        </ul>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn btn-secondary btn-sm" onClick={saveCodes}>Download</button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void navigator.clipboard?.writeText(recoveryCodes.join("\n"))}>Copy</button>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => { setRecoveryCodes([]); open("idle"); }}>I saved them</button>
        </div>
      </>}

      {(step === "password" || step === "scan" || step === "disable" || step === "renew") && (
        <form onSubmit={event => void submit(event)} className="space-y-2.5">
          {step === "scan" && setup && <>
            <p className="text-sm" style={muted}>Scan this code with your authenticator app or the iPhone camera.</p>
            <QrCode text={setup.uri} />
            <p className="text-sm" style={muted}>
              On this device: <a href={setup.uri} className="font-medium underline" style={{ color: "var(--accent)" }}>open in an app</a>
            </p>
            <p className="text-xs" style={subtle}>Or enter this key by hand: <span className="select-all break-all font-mono" style={muted}>{setup.secret.replace(/(.{4})(?!$)/g, "$1 ")}</span></p>
          </>}
          {step !== "scan" && <div>
            <label className="label" htmlFor="two-factor-password">Current password</label>
            <input id="two-factor-password" type="password" required autoFocus autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} className="input" />
          </div>}
          {step !== "password" && <div>
            <label className="label" htmlFor="two-factor-code">{step === "scan" ? "6-digit code from the app" : "6-digit code or recovery code"}</label>
            <input id="two-factor-code" required autoComplete="one-time-code" autoCorrect="off" spellCheck={false} maxLength={32} inputMode={step === "scan" ? "numeric" : undefined}
              value={code} onChange={event => setCode(event.target.value)} className="input tabular-nums tracking-widest" />
          </div>}
          {error && <p className="alert-error" role="alert">{error}</p>}
          <div className="flex gap-2">
            <button type="submit" disabled={busy} className={`btn flex-1 ${step === "disable" ? "btn-danger" : "btn-primary"}`}>
              {busy ? "Checking…" : step === "password" ? "Continue" : step === "scan" ? "Turn on" : step === "disable" ? "Turn off" : "Create new codes"}
            </button>
            <button type="button" disabled={busy} className="btn btn-ghost" onClick={() => { setSetup(null); open("idle"); }}>Cancel</button>
          </div>
        </form>
      )}
      {step === "idle" && error && <p className="alert-error" role="alert">{error}</p>}
    </section>
  );
}

/** Drawn as one path in the page itself: the secret never leaves the browser. Dark on white, so every camera reads it. */
function QrCode({ text }: { text: string }) {
  const { size, path } = useMemo(() => {
    const code = qrcode(0, "M");
    code.addData(text); code.make();
    const count = code.getModuleCount();
    let modules = "";
    for (let row = 0; row < count; row++) for (let column = 0; column < count; column++) if (code.isDark(row, column)) modules += `M${column + 4} ${row + 4}h1v1h-1z`;
    return { size: count + 8, path: modules };
  }, [text]);
  return (
    <svg viewBox={`0 0 ${size} ${size}`} role="img" aria-label="QR code for your authenticator app" shapeRendering="crispEdges" className="mx-auto block w-40 max-w-full rounded-lg">
      <rect width={size} height={size} fill="#fff" /><path d={path} fill="#000" />
    </svg>
  );
}
