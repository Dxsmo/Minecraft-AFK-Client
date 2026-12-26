import { useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../lib/useAuth";
import { ApiError } from "../lib/api";
import { rememberedUsername, rememberUsername, restoreBrowserPassword, storeBrowserPassword } from "../lib/rememberLogin";
import { loadDashboardPage } from "../lib/pageLoaders";

export function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const [savedUsername] = useState(rememberedUsername);
  const [username, setUsername] = useState(savedUsername ?? "");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(savedUsername !== null);
  const edited = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  /** The password was right and the account asks for its second factor. */
  const [needsCode, setNeedsCode] = useState(false);
  const [code, setCode] = useState("");

  useEffect(() => {
    if (!remember || !savedUsername) return;
    const controller = new AbortController();
    void restoreBrowserPassword(savedUsername, controller.signal).then((stored) => {
      if (stored !== null && !controller.signal.aborted && !edited.current) setPassword(stored);
    });
    return () => controller.abort();
  }, [remember, savedUsername]);

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting) return;
    // Read the form itself: password managers may fill fields without a React
    // change event, and the visible credentials must still be submitted.
    const values = new FormData(e.currentTarget);
    const enteredUsername = String(values.get("username") ?? "").trim();
    const enteredPassword = String(values.get("password") ?? "");
    setError(null);
    setSubmitting(true);
    void loadDashboardPage().catch(() => {});
    try {
      await login(enteredUsername, enteredPassword, needsCode ? String(values.get("code") ?? "").trim() : undefined);
      rememberUsername(remember ? enteredUsername : null);
      if (remember) void storeBrowserPassword(enteredUsername, enteredPassword);
      navigate("/dashboard", { replace: true });
    } catch (err) {
      if (err instanceof ApiError && (err.details as { twoFactorRequired?: boolean } | undefined)?.twoFactorRequired) {
        // The first answer only asks for the code; a second one means it was wrong.
        if (needsCode) setError(err.message);
        setNeedsCode(true);
        setCode("");
      } else setError(err instanceof ApiError ? err.message : "Login failed. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="app-aurora relative flex min-h-screen items-center justify-center px-4">
      <div className="relative w-full max-w-sm animate-fadein">
        <div className="mb-7 flex flex-col items-center text-center">
          <span
            className="brand-mark glow-ring flex h-14 w-14 items-center justify-center rounded-xl p-2.5"
          >
            <img src="/desmodus-head.svg" alt="" className="h-full w-full object-contain" />
          </span>
          <h1 className="mt-3 text-base font-semibold" style={{ color: "var(--text)" }}>
            Minecraft AFK
          </h1>
          <p className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: "var(--accent)" }}>
            Hosted by Desmo
          </p>
        </div>

        <div className="card p-7">
          <h2 className="text-lg font-semibold" style={{ color: "var(--text)" }}>
            {needsCode ? "Two-factor code" : "Welcome back"}
          </h2>
          <p className="mt-1 text-sm" style={{ color: "var(--text-muted)" }}>
            {needsCode ? "Enter the 6-digit code from your authenticator app, or one of your recovery codes." : "Sign in to manage your bots."}
          </p>

          <form onSubmit={handleSubmit} autoComplete={remember ? "on" : "off"} className="mt-6 space-y-4">
            {needsCode && <div>
              <label htmlFor="login-code" className="label">Code</label>
              <input id="login-code" name="code" autoComplete="one-time-code" autoCapitalize="characters" autoCorrect="off" spellCheck={false}
                autoFocus value={code} onChange={(e) => setCode(e.target.value)} className="input tabular-nums tracking-widest" required maxLength={32} />
            </div>}
            <div hidden={needsCode}>
              <label htmlFor="login-username" className="label">Username</label>
              <input id="login-username" name="username" autoComplete={remember ? "username" : "off"} autoCapitalize="none" spellCheck={false}
                autoFocus value={username} onChange={(e) => { edited.current = true; setUsername(e.target.value); }} className="input" required maxLength={64} />
            </div>
            <div hidden={needsCode}>
              <label htmlFor="login-password" className="label">Password</label>
              <input
                id="login-password" name="password" autoComplete={remember ? "current-password" : "off"}
                type="password"
                value={password}
                onChange={(e) => { edited.current = true; setPassword(e.target.value); }}
                className="input"
                required
              />
            </div>

            {!needsCode && <label className="flex cursor-pointer items-center gap-2 text-xs" style={{ color: "var(--text-muted)" }}>
              <input type="checkbox" checked={remember} className="accent-[var(--accent)]" disabled={submitting} onChange={(e) => {
                setRemember(e.target.checked);
                if (!e.target.checked) { rememberUsername(null); edited.current = true; }
              }} />
              Remember login
            </label>}
            {remember && !needsCode && <p className="text-[11px]" style={{ color: "var(--text-subtle)" }}>Your browser's password manager saves the password.</p>}

            {error && <p className="alert-error">{error}</p>}

            <button type="submit" disabled={submitting} className="btn btn-primary w-full">
              {submitting ? "Signing in…" : "Sign in"}
            </button>
            {needsCode && <button type="button" className="btn btn-ghost w-full" disabled={submitting}
              onClick={() => { setNeedsCode(false); setCode(""); setError(null); }}>Back</button>}
          </form>
        </div>

      </div>
    </div>
  );
}
