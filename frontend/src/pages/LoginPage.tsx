import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../lib/useAuth";
import { ApiError } from "../lib/api";
import { loadDashboardPage } from "../lib/pageLoaders";

export function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  /** The password was right and the account asks for its second factor. */
  const [needsCode, setNeedsCode] = useState(false);
  const [code, setCode] = useState("");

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
    <div className="login-scene">
      <div className="login-center">
        <div className="card login-card">
          <div className="login-title">
            <h1>Minecraft AFK</h1>
            <p>Hosted by Desmo</p>
          </div>
          {needsCode && <p className="mt-5 text-center text-sm" style={{ color: "var(--text-muted)" }}>
            Enter the 6-digit code from your authenticator app, or one of your recovery codes.
          </p>}

          <form onSubmit={handleSubmit} className="mt-6 space-y-4">
            {needsCode && <div>
              <label htmlFor="login-code" className="label">Code</label>
              <input id="login-code" name="code" autoComplete="one-time-code" autoCapitalize="characters" autoCorrect="off" spellCheck={false}
                autoFocus value={code} onChange={(e) => setCode(e.target.value)} className="input tabular-nums tracking-widest" required maxLength={32} />
            </div>}
            <div hidden={needsCode}>
              <label htmlFor="login-username" className="label">Username</label>
              <input id="login-username" name="username" autoComplete="username" autoCapitalize="none" spellCheck={false}
                autoFocus value={username} onChange={(e) => setUsername(e.target.value)} className="input" required maxLength={64} />
            </div>
            <div hidden={needsCode}>
              <label htmlFor="login-password" className="label">Password</label>
              <input
                id="login-password" name="password" autoComplete="current-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="input"
                required
              />
            </div>

            {error && <p className="alert-error">{error}</p>}

            <button type="submit" disabled={submitting} className="btn btn-primary w-full">
              {submitting ? "Signing in…" : "Sign in"}
            </button>
            {needsCode && <button type="button" className="btn btn-ghost w-full" disabled={submitting}
              onClick={() => { setNeedsCode(false); setCode(""); setError(null); }}>Back</button>}
          </form>
        </div>
        <picture>
          <source media="(max-width: 63.99rem)" srcSet="/welcome/desmodus-phone-2160.webp" />
          {/* 36 of the CSS units --u wide; large and high-resolution screens load the bigger file. */}
          <img src="/welcome/desmodus-1944.webp" srcSet="/welcome/desmodus-1944.webp 1944w, /welcome/desmodus-3888.webp 3888w" sizes="min(81vw, 1944px)"
            alt="" className="login-figure" fetchPriority="high" />
        </picture>
      </div>
    </div>
  );
}
