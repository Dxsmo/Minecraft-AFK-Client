import { useState, type ReactNode } from "react";
import { api, ApiError } from "../lib/api";
import type { MinecraftAccount } from "../lib/types";
import { useAuth } from "../lib/useAuth";
import { useCompactLayout } from "../lib/useCompactLayout";
import { AccessUsernameInput, type AccessUser } from "./AccessUsernameInput";
import { AUTO_DETECT_VERSION } from "../lib/minecraftVersions";
import { MinecraftVersionSelect } from "./MinecraftVersionSelect";
import { SPAWNER_TYPES, getSpawnerType, spawnerItemTexture, type SpawnerAction } from "../lib/spawners";

export function AccountSettingsPanel({
  account,
  canManageAccess,
  currentUserId,
  onUpdated,
}: {
  account: MinecraftAccount;
  canManageAccess: boolean;
  currentUserId?: string;
  onUpdated: () => void;
}) {
  const { user } = useAuth();
  const compact = useCompactLayout();
  const [users, setUsers] = useState<AccessUser[]>(() => account.assignments.map((assignment) => assignment.user));
  const [crouchEnabled, setCrouchEnabled] = useState(account.crouchEnabled);
  const [autoButton, setAutoButton] = useState(account.autoButton ?? "OFF");
  const [displayName, setDisplayName] = useState(account.displayName ?? "");
  const [serverHost, setServerHost] = useState(account.serverHost);
  const [serverPort, setServerPort] = useState(account.serverPort);
  const [autoReconnect, setAutoReconnect] = useState(account.autoReconnect);
  const [autoSellEnabled, setAutoSellEnabled] = useState(account.autoSellEnabled);
  const [autoSellIntervalSeconds, setAutoSellIntervalSeconds] = useState(account.autoSellIntervalSeconds);
  const [spawnerType, setSpawnerType] = useState(account.spawnerType ?? "");
  const [spawnerActions, setSpawnerActions] = useState<Record<string, SpawnerAction>>(
    account.spawnerActions ?? {},
  );
  const [spawnerEnabled, setSpawnerEnabled] = useState(account.spawnerEnabled ?? false);
  const [spawnerMode, setSpawnerMode] = useState<"ONCE" | "INTERVAL">(account.spawnerMode === "INTERVAL" ? "INTERVAL" : "ONCE");
  const [spawnerIntervalMinutes, setSpawnerIntervalMinutes] = useState(account.spawnerIntervalMinutes ?? 15);
  const [autoPayEnabled, setAutoPayEnabled] = useState(account.autoPayEnabled ?? false);
  const [autoPayName, setAutoPayName] = useState(account.autoPayName ?? "");
  const [autoPayTimes, setAutoPayTimes] = useState<string[]>(account.autoPayTimes ?? ["00:00"]);
  const [paying, setPaying] = useState(false);
  const [payMessage, setPayMessage] = useState<string | null>(null);
  const [assigned, setAssigned] = useState<Set<string>>(new Set(account.assignments.map((a) => a.userId)));
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeCat, setActiveCat] = useState<string>("general");

  // Minecraft version has its own instantly-applied control, separate from the
  // general "Save settings" button.
  const [version, setVersion] = useState(account.minecraftVersion);
  const [versionSaving, setVersionSaving] = useState(false);
  const [versionMessage, setVersionMessage] = useState<string | null>(null);

  async function saveSettings() {
    // Stored the same way by the server.
    const payTimes = [...new Set(autoPayTimes)].sort();
    setAutoPayTimes(payTimes);
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      await api.patch(`/minecraft/accounts/${account.id}`, {
        displayName,
        crouchEnabled,
        autoButton,
        autoReconnect,
        serverHost,
        serverPort,
        autoSellEnabled,
        autoSellIntervalSeconds,
        autoSellCommand: "/sell",
        spawnerType,
        spawnerActions,
        spawnerEnabled,
        spawnerMode,
        spawnerIntervalMinutes,
        autoPayEnabled,
        autoPayName: autoPayName.trim(),
        autoPayTimes: payTimes,
      });
      if (canManageAccess) {
        await api.put(`/minecraft/accounts/${account.id}/assignments`, { userIds: Array.from(assigned) });
      }
      setMessage("Settings saved");
      onUpdated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to save settings");
    } finally {
      setSaving(false);
    }
  }

  /** Uses the saved name, never one that is still being typed. */
  async function payNow() {
    if (!confirm(`Pay the whole balance of ${account.displayName || account.name} to ${account.autoPayName} now?`)) return;
    setPaying(true);
    setPayMessage(null);
    try {
      await api.post(`/minecraft/accounts/${account.id}/auto-pay`);
      setPayMessage("Started. The result appears in the console.");
    } catch (err) {
      setPayMessage(err instanceof ApiError ? err.message : "The payment could not be started");
    } finally {
      setPaying(false);
    }
  }

  async function applyVersion(newVersion: string) {
    setVersion(newVersion);
    setVersionSaving(true);
    setVersionMessage(null);
    setError(null);
    try {
      await api.patch(`/minecraft/accounts/${account.id}`, { minecraftVersion: newVersion });
      setVersionMessage(newVersion === AUTO_DETECT_VERSION ? "Set to auto-detect" : `Version set to ${newVersion}`);
      onUpdated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to change version");
    } finally {
      setVersionSaving(false);
    }
  }

  function setSpawnerAction(itemId: string, action: SpawnerAction) {
    setSpawnerActions((prev) => ({ ...prev, [itemId]: action }));
  }

  function removeUser(userId: string) {
    setUsers((prev) => prev.filter((entry) => entry.id !== userId));
    setAssigned((prev) => {
      const next = new Set(prev);
      next.delete(userId);
      return next;
    });
  }

  const payNameValid = PAY_NAME.test(autoPayName.trim());
  const categories: { id: string; label: string; icon: CatIcon; meta?: string; on?: boolean }[] = [
    { id: "general", label: "General", icon: "user", meta: displayName.trim() || account.name },
    { id: "connection", label: "Connection", icon: "server", meta: `${serverHost}:${serverPort}` },
    {
      id: "behavior",
      label: "Behavior",
      icon: "activity",
      on: crouchEnabled,
    },
    { id: "autosell", label: "Auto-sell", icon: "tag", on: autoSellEnabled },
    { id: "autopay", label: "Auto Pay", icon: "coin", on: autoPayEnabled && payNameValid, meta: autoPayEnabled ? (payNameValid ? `${autoPayTimes.length > 1 ? `${autoPayTimes.length} times` : autoPayTimes[0]} to ${autoPayName.trim()}` : "Name missing") : "off" },
    { id: "autobutton", label: "Auto button", icon: "activity", on: autoButton !== "OFF" },
    {
      id: "spawner",
      label: "Spawner",
      icon: "cube",
      on: spawnerEnabled && spawnerType !== "",
      meta: spawnerEnabled
        ? [getSpawnerType(spawnerType)?.label, spawnerMode === "INTERVAL" ? `every ${formatMinutes(spawnerIntervalMinutes)}` : "manual"].filter(Boolean).join(" · ")
        : "off",
    },
    ...(canManageAccess ? [{ id: "users", label: "Access", icon: "users" as CatIcon, meta: `${assigned.size} assigned` }] : []),
  ];
  const visibleCategories = compact ? categories.filter(category => !["spawner", "users"].includes(category.id)) : categories;
  const active = visibleCategories.find((c) => c.id === activeCat) ?? visibleCategories[0];
  const selectedSpawner = getSpawnerType(spawnerType);

  return (
    <div className="account-settings card overflow-hidden p-0 text-sm">
      {/* Header */}
      <div className="flex items-start justify-between gap-3 border-b p-5 py-4" style={{ borderColor: "var(--border)" }}>
        <div>
          <h3 className="text-sm font-semibold" style={{ color: "var(--text)" }}>
            Settings
          </h3>
          <p className="mt-0.5 text-xs" style={{ color: "var(--text-subtle)" }}>
            {account.name}
          </p>
        </div>
        {account.createdBy && (
          <div className="desktop-only flex shrink-0 items-center gap-1.5 text-[11px]">
            <span style={{ color: "var(--text-subtle)" }}>Created by</span>
            <span
              className="rounded-full px-2 py-0.5 font-semibold"
              style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent)" }}
            >
              {account.createdBy.username}
            </span>
          </div>
        )}
      </div>

      {/* Master-detail: category list on the left, selected category on the right. */}
      <div className="grid md:grid-cols-[210px_1fr]">
        <nav
          className="flex gap-1 overflow-x-auto border-b p-3 md:flex-col md:overflow-visible md:border-b-0 md:border-r"
          style={{ borderColor: "var(--border)" }}
        >
          {visibleCategories.map((cat) => (
            <button
              key={cat.id}
              type="button"
              onClick={() => setActiveCat(cat.id)}
              data-active={active.id === cat.id}
              className="settings-nav-btn"
            >
              <CatGlyph name={cat.icon} />
              <span className="flex min-w-0 flex-1 flex-col text-left">
                <span className="truncate">{cat.label}</span>
                {cat.meta && (
                  <span className="truncate text-[11px] font-normal" style={{ color: "var(--text-subtle)" }}>
                    {cat.meta}
                  </span>
                )}
              </span>
              {cat.on && <span className="settings-nav-dot" aria-label="enabled" />}
              <svg
                className="settings-nav-chevron hidden shrink-0 md:block"
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <polyline points="9 6 15 12 9 18" />
              </svg>
            </button>
          ))}
        </nav>

        <div className="min-h-[340px] p-5">
          <div key={activeCat} className="tab-panel space-y-3.5">
            <div className="mb-1 flex items-center gap-2">
              <CatGlyph name={active.icon} />
              <h4 className="text-sm font-semibold" style={{ color: "var(--text)" }}>
                {active.label}
              </h4>
            </div>

            {active.id === "general" && (
              <div>
                <label className="label">Display name</label>
                <input
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder={account.name}
                  maxLength={48}
                  className="input"
                />
                <p className="mt-1 text-xs" style={{ color: "var(--text-subtle)" }}>
                  Website label only — does not change the Minecraft login name. Leave empty to use “{account.name}”.
                </p>
              </div>
            )}

            {active.id === "connection" && (
              <>
                <Field label="Minecraft version" hint={versionMessage ?? undefined}>
                  <MinecraftVersionSelect
                    edition={account.edition}
                    value={version}
                    disabled={versionSaving}
                    onChange={(value) => void applyVersion(value)}
                  />
                </Field>
                <div>
                  <label className="label">Server host</label>
                  <input
                    value={serverHost}
                    onChange={(e) => setServerHost(e.target.value)}
                    placeholder="play.example.com"
                    className="input"
                  />
                </div>
                <Field label="Server port">
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={serverPort}
                    onChange={(e) => setServerPort(Number(e.target.value))}
                    className="input w-24 text-right"
                  />
                </Field>
                <p className="text-xs" style={{ color: "var(--text-subtle)" }}>
                  Restart the account to connect to a new server.
                </p>
              </>
            )}

            {active.id === "behavior" && (
              <>
                <Toggle label="Crouch" description="Continuously sneak while connected." checked={crouchEnabled} onChange={setCrouchEnabled} />
                <Toggle label="Auto-reconnect" checked={autoReconnect} onChange={setAutoReconnect} />
              </>
            )}

            {active.id === "autobutton" && (
              <fieldset className="space-y-3">
                <legend className="label">Hold a mouse button</legend>
                <p className="text-xs" style={{ color: "var(--text-subtle)" }}>
                  Stays active after teleports, world changes and reconnects.
                </p>
                <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Auto button">
                  {([
                    ["OFF", "Off"],
                    ["RIGHT", "Right click"],
                    ["LEFT", "Left click"],
                  ] as const).map(([value, label]) => (
                    <label key={value} className="cursor-pointer rounded-lg border px-3 py-3 text-center text-sm focus-within:ring-2"
                      style={{ borderColor: autoButton === value ? "var(--accent)" : "var(--border)",
                        backgroundColor: autoButton === value ? "var(--accent-soft)" : "transparent",
                        color: autoButton === value ? "var(--accent)" : "var(--text)" }}>
                      <input type="radio" name="auto-button" value={value} checked={autoButton === value}
                        onChange={() => setAutoButton(value)} className="sr-only" />
                      {label}
                    </label>
                  ))}
                </div>
              </fieldset>
            )}

            {active.id === "autosell" && (
              <>
                <Toggle
                  label="Enabled"
                  description="Opens /sell and keeps the menu open. All items are moved in as fast as possible; the interval sets how often the sell button is pressed. A full menu is sold right away. A command waits for the running sale, then selling continues."
                  checked={autoSellEnabled}
                  onChange={setAutoSellEnabled}
                />
                <p className="text-xs" style={{ color: "var(--text-muted)" }}>Auto-sell only uses /sell.</p>
                <Field label="Press sell button every">
                  <NumberInput value={autoSellIntervalSeconds} onChange={setAutoSellIntervalSeconds} min={0.25} max={3600} step={0.05} suffix="s" />
                </Field>
              </>
            )}

            {active.id === "autopay" && (
              <>
                <Toggle
                  label="Enable Auto Pay"
                  description="Pays all the money of this account every day at the times below. Auto-sell, spawner and auto button pause for a few seconds. If the account is offline at that time, it is skipped."
                  checked={autoPayEnabled}
                  onChange={setAutoPayEnabled}
                />
                <div>
                  <label className="label" htmlFor="auto-pay-name">Minecraft name of the receiver</label>
                  <input
                    id="auto-pay-name"
                    value={autoPayName}
                    onChange={(e) => setAutoPayName(e.target.value)}
                    placeholder="e.g. Desmo or .BedrockName"
                    maxLength={32}
                    autoComplete="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    className="input"
                  />
                  {autoPayName.trim() !== "" && !payNameValid ? (
                    <p className="mt-1 text-xs" style={{ color: "var(--danger)" }}>Only letters, numbers, _ and - (Bedrock names start with a dot), no spaces.</p>
                  ) : autoPayEnabled && !payNameValid ? (
                    <p className="mt-1 text-xs" style={{ color: "var(--text-subtle)" }}>Nothing is paid without a name.</p>
                  ) : null}
                </div>
                <PayTimes times={autoPayTimes} onChange={setAutoPayTimes} />
                <div className="text-xs" style={{ color: "var(--text-subtle)" }}>
                  <p className="mb-1">What happens:</p>
                  <ol className="list-decimal space-y-0.5 pl-5" style={{ color: "var(--text-muted)" }}>
                    <li><span className="font-mono">/bal</span> reads the balance</li>
                    <li><span className="font-mono">/pay {payNameValid ? autoPayName.trim() : "name"} amount confirm</span>, twice in a row</li>
                    <li><span className="font-mono">/bal</span> checks the result. If more than $10,000 is left, step 2 runs again, 3 times at most.</li>
                  </ol>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <button type="button" className="btn btn-secondary btn-sm" disabled={!account.autoPayName || paying} onClick={() => void payNow()}>
                    {paying ? "Starting…" : "Pay now"}
                  </button>
                  <span className="text-xs" role="status" style={{ color: "var(--text-subtle)" }}>
                    {payMessage ?? (account.autoPayName ? `Pays everything to ${account.autoPayName} right away.` : "Save a name first to pay right away.")}
                  </span>
                </div>
              </>
            )}

            {active.id === "spawner" && (
              <>
                <Toggle label="Enable spawner emptier" checked={spawnerEnabled} onChange={setSpawnerEnabled} />

                {/* Everything below only takes effect while the emptier is switched on. */}
                <fieldset disabled={!spawnerEnabled} className="space-y-4" style={{ opacity: spawnerEnabled ? 1 : 0.45, transition: "opacity 0.15s ease" }}>
                <fieldset className="space-y-2">
                  <legend className="label">Emptying</legend>
                  <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Spawner emptying">
                    {([
                      ["INTERVAL", "At an interval"],
                      ["ONCE", "Manually by button"],
                    ] as const).map(([value, label]) => (
                      <label key={value} className="cursor-pointer rounded-lg border px-3 py-3 text-sm focus-within:ring-2"
                        style={{ borderColor: spawnerMode === value ? "var(--accent)" : "var(--border)",
                          backgroundColor: spawnerMode === value ? "var(--accent-soft)" : "transparent",
                          color: spawnerMode === value ? "var(--accent)" : "var(--text)" }}>
                        <input type="radio" name="spawner-mode" value={value} checked={spawnerMode === value}
                          onChange={() => setSpawnerMode(value)} className="sr-only" />
                        <span className="block font-medium">{label}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>

                {spawnerMode === "INTERVAL" && (
                  <div className="space-y-2">
                    <Field label="Interval">
                      <NumberInput value={spawnerIntervalMinutes} onChange={(v) => setSpawnerIntervalMinutes(clampMinutes(v))} min={1} max={SPAWNER_INTERVAL_MAX_MINUTES} step={1} suffix="min" />
                    </Field>
                    <input
                      type="range"
                      className="slider"
                      min={1}
                      max={SPAWNER_INTERVAL_MAX_MINUTES}
                      step={1}
                      value={spawnerIntervalMinutes}
                      onChange={(e) => setSpawnerIntervalMinutes(clampMinutes(Number(e.target.value)))}
                      aria-label="Interval in minutes"
                    />
                    <div className="flex justify-between text-xs" style={{ color: "var(--text-muted)" }}>
                      <span>1 min</span>
                      <span style={{ color: "var(--accent)" }}>every {formatMinutes(spawnerIntervalMinutes)}</span>
                      <span>24 h</span>
                    </div>
                  </div>
                )}

                <div>
                  <label className="label">Spawner type</label>
                  <div className="spawner-grid">
                    {SPAWNER_TYPES.map((type) => {
                      const selected = spawnerType === type.id;
                      return (
                        <button
                          key={type.id}
                          type="button"
                          onClick={() => setSpawnerType(selected ? "" : type.id)}
                          className={`spawner-chip${selected ? " spawner-chip-active" : ""}`}
                          aria-pressed={selected}
                        >
                          <span className="spawner-chip-emoji">{type.emoji}</span>
                          <span className="spawner-chip-label">{type.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Per-item drop/sell picker, revealed once a type is chosen. */}
                {selectedSpawner && (
                  <div className="spawner-items">
                    <label className="label">Items in the {selectedSpawner.label} spawner</label>
                    <div className="space-y-2">
                      {selectedSpawner.items.map((item) => {
                        const action = spawnerActions[item.id] ?? "keep";
                        return (
                          <div key={item.id} className="spawner-item-row">
                            <div className="flex min-w-0 items-center gap-2">
                              <img
                                src={spawnerItemTexture(item.id)}
                                alt=""
                                aria-hidden
                                className="spawner-item-icon"
                                onError={(e) => (e.currentTarget.style.visibility = "hidden")}
                              />
                              <span className="truncate text-xs font-medium" style={{ color: "var(--text)" }}>
                                {item.label}
                              </span>
                            </div>
                            <div className="spawner-actions">
                              {(["keep", "drop", "sell"] as SpawnerAction[]).map((value) => (
                                <button
                                  key={value}
                                  type="button"
                                  onClick={() => setSpawnerAction(item.id, value)}
                                  className={`spawner-action${action === value ? ` spawner-action-${value}` : ""}`}
                                  aria-pressed={action === value}
                                >
                                  {value === "keep" ? "Keep" : value === "drop" ? "Drop" : "Sell"}
                                </button>
                              ))}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
                </fieldset>
              </>
            )}

            {active.id === "users" && canManageAccess && (
              <>
                <p className="mb-2 text-xs" style={{ color: "var(--text-subtle)" }}>
                  Enter a username to give access to this account. Admins always have access.
                </p>
                <AccessUsernameInput endpoint={`/minecraft/accounts/${account.id}/assignments/lookup`} disabled={saving} onAdd={(entry) => {
                  if (users.some((existing) => existing.id === entry.id)) return "This user already has access.";
                  setUsers((prev) => [...prev, entry]);
                  setAssigned((prev) => new Set([...prev, entry.id]));
                }} />
                {users.length === 0 && (
                  <p className="text-xs" style={{ color: "var(--text-subtle)" }}>
                    Not shared with anyone yet.
                  </p>
                )}
                <div className="max-h-64 space-y-1.5 overflow-y-auto">
                  {users.map((u) => {
                    const isSelf = u.id === currentUserId;
                    // A non-admin creator retains their own access. Admins may
                    // remove any explicit assignment.
                    const locked = isSelf && user?.role !== "ADMIN";
                    return (
                      <div
                        key={u.id}
                        className="flex items-center justify-between gap-2 py-1"
                        style={{ color: "var(--text-muted)" }}
                      >
                        <span className="min-w-0 truncate">{u.username}</span>
                        {isSelf && (
                          <span className="text-[10px]" style={{ color: "var(--text-subtle)" }}>
                            · you
                          </span>
                        )}
                        {!locked && <button type="button" className="btn btn-ghost text-xs" aria-label={`Remove access for ${u.username}`} disabled={saving} onClick={() => removeUser(u.id)}>Remove</button>}
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Footer: save + status. */}
      <div className="border-t p-4" style={{ borderColor: "var(--border)" }}>
        {error && <p className="alert-error mb-3">{error}</p>}
        {message && <p className="alert-success mb-3">{message}</p>}
        <button onClick={() => void saveSettings()} disabled={saving} className="btn btn-primary w-full">
          {saving ? "Saving…" : "Save settings"}
        </button>
      </div>
    </div>
  );
}

type CatIcon =
  | "user"
  | "server"
  | "activity"
  | "tag"
  | "coin"
  | "users"
  | "cube";

/** Small line icon used in the settings category navigation. */
function CatGlyph({ name }: { name: CatIcon }) {
  const common = {
    width: 16,
    height: 16,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    className: "shrink-0",
  };
  switch (name) {
    case "user":
      return (
        <svg {...common}>
          <circle cx="12" cy="8" r="4" />
          <path d="M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1" />
        </svg>
      );
    case "server":
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="7" rx="2" />
          <rect x="3" y="13" width="18" height="7" rx="2" />
          <line x1="7" y1="7.5" x2="7" y2="7.5" />
          <line x1="7" y1="16.5" x2="7" y2="16.5" />
        </svg>
      );
    case "activity":
      return (
        <svg {...common}>
          <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
        </svg>
      );
    case "tag":
      return (
        <svg {...common}>
          <path d="M20.5 12.5 12 21l-9-9V4a1 1 0 0 1 1-1h8z" />
          <line x1="7.5" y1="7.5" x2="7.5" y2="7.5" />
        </svg>
      );
    case "coin":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="9" />
          <path d="M15 9a3.5 3.5 0 1 0 0 6" />
        </svg>
      );
    case "cube":
      return (
        <svg {...common}>
          <path d="M12 2.8 20.5 7v10L12 21.2 3.5 17V7z" />
          <path d="M3.5 7 12 11.5 20.5 7" />
          <line x1="12" y1="11.5" x2="12" y2="21.2" />
        </svg>
      );
    case "users":
      return (
        <svg {...common}>
          <circle cx="9" cy="8" r="3.5" />
          <path d="M2.5 20v-1a5 5 0 0 1 5-5h3a5 5 0 0 1 5 5v1" />
          <path d="M16 4.5a3.5 3.5 0 0 1 0 7" />
          <path d="M17 14.2a5 5 0 0 1 4.5 4.8v1" />
        </svg>
      );
  }
}

/** A label + control row, with an optional hint line below. */
/** Java names plus Bedrock prefixes such as "."; the same rule as the backend. */
const PAY_NAME = /^[A-Za-z0-9_.*-]{1,32}$/;
const SPAWNER_INTERVAL_MAX_MINUTES = 24 * 60;
const clampMinutes = (value: number) => Math.min(SPAWNER_INTERVAL_MAX_MINUTES, Math.max(1, Math.round(Number.isFinite(value) ? value : 15)));
/** "15 min", "2 h", "2 h 30 min". */
function formatMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60), m = minutes % 60;
  return h ? (m ? `${h} h ${m} min` : `${h} h`) : `${m} min`;
}

const MAX_PAY_TIMES = 12;
const numbers = (count: number) => Array.from({ length: count }, (_, value) => String(value).padStart(2, "0"));
const HOURS = numbers(24), MINUTES = numbers(60);
/** One or more times of the day at which Auto Pay runs. Own 24-hour fields, because the browser's time field may show AM/PM. */
function PayTimes({ times, onChange }: { times: string[]; onChange: (times: string[]) => void }) {
  const set = (index: number, time: string) => onChange(times.map((entry, at) => at === index ? time : entry));
  function add() {
    onChange([...times, ["12", "18", "06", ...HOURS].map(hour => `${hour}:00`).find(time => !times.includes(time))!]);
  }
  return (
    <fieldset>
      <legend className="label">Pay every day at (German time)</legend>
      <div className="pay-times">
        {times.map((time, index) => (
          <span key={index} className="pay-time">
            <select value={time.slice(0, 2)} aria-label={`Time ${index + 1}, hour`} onChange={event => set(index, event.target.value + time.slice(2))}>
              {HOURS.map(hour => <option key={hour}>{hour}</option>)}
            </select>
            :
            <select value={time.slice(3)} aria-label={`Time ${index + 1}, minute`} onChange={event => set(index, time.slice(0, 3) + event.target.value)}>
              {MINUTES.map(minute => <option key={minute}>{minute}</option>)}
            </select>
            {times.length > 1 && <button type="button" className="pay-time-remove" aria-label={`Remove ${time}`} title="Remove"
              onClick={() => onChange(times.filter((_, at) => at !== index))}>×</button>}
          </span>
        ))}
        {times.length < MAX_PAY_TIMES && <button type="button" className="btn btn-secondary" onClick={add}>+ Add time</button>}
      </div>
    </fieldset>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <span style={{ color: "var(--text-muted)" }}>{label}</span>
        {children}
      </div>
      {hint && (
        <p className="mt-1 text-right text-xs" style={{ color: "var(--accent)" }}>
          {hint}
        </p>
      )}
    </div>
  );
}

/** A compact number input with a trailing unit suffix. */
function NumberInput({
  value,
  onChange,
  min,
  max,
  step = 1,
  suffix,
}: {
  value: number;
  onChange: (v: number) => void;
  min: number;
  max: number;
  step?: number;
  suffix?: string;
}) {
  return (
    <span className="flex items-center gap-1.5">
      <input
        type="number"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="input w-20 text-right"
      />
      {suffix && (
        <span className="text-xs" style={{ color: "var(--text-subtle)" }}>
          {suffix}
        </span>
      )}
    </span>
  );
}

/** A labelled toggle switch with an optional description line. */
function Toggle({
  label,
  description,
  checked,
  onChange,
}: {
  label: string;
  description?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div>
      <label className="flex cursor-pointer items-center justify-between">
        <span style={{ color: "var(--text-muted)" }}>{label}</span>
        <input
          type="checkbox"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
          className="accent-[var(--accent)]"
        />
      </label>
      {description && (
        <p className="mt-1 text-xs" style={{ color: "var(--text-subtle)" }}>
          {description}
        </p>
      )}
    </div>
  );
}
