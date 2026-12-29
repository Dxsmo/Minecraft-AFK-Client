import type { SpawnerAction } from "./spawners";

export type Role = "ADMIN" | "USER";
export type UserStatus = "ACTIVE" | "DISABLED";
export type AuthType = "OFFLINE" | "MICROSOFT";
export type Edition = "JAVA" | "BEDROCK";
export type ClientStatus =
  | "OFFLINE"
  | "CONNECTING"
  | "ONLINE"
  | "DISCONNECTING"
  | "RECONNECTING"
  | "ERROR";
export type ConsoleLogType =
  | "SYSTEM"
  | "CHAT"
  | "SERVER_MESSAGE"
  | "USER_COMMAND"
  | "ERROR"
  | "WARNING";

export interface CurrentUser {
  id: string;
  username: string;
  role: Role;
  status: UserStatus;
  /** Sent with the login, so the website opens in the user's colour right away. */
  color?: string | null;
}

export interface ManagedUser {
  id: string;
  username: string;
  minecraftUsername: string | null;
  role: Role;
  status: UserStatus;
  createdAt: string;
  lastLoginAt: string | null;
  /** Set while two-factor authentication is on. */
  totpEnabledAt: string | null;
}

export interface DashboardPreferences {
  color: string | null;
  accountOrder: string[];
  blurredAccountIds: string[];
  uploaderOrder: string[];
  collapsedUploaderIds: string[];
}

export interface BannedIp {
  ip: string;
  reason: string | null;
  auto: boolean;
  createdAt: string;
  createdBy: { id: string; username: string } | null;
}

export interface MsaSignInPrompt {
  verificationUri: string;
  userCode: string;
  message: string;
  expiresAt: string;
}

export interface LiveStatus {
  id: string;
  name: string;
  status: ClientStatus;
  serverHost: string;
  serverPort: number;
  position?: { x: number; y: number; z: number };
  lastError?: string;
  connectedSince?: string;
  msaSignIn?: MsaSignInPrompt;
  authenticated?: boolean;
  /** Homes from the last "/homes" answer. */
  homes?: string[];
}

export interface MinecraftAccount {
  id: string;
  imageUrl: string | null;
  name: string;
  displayName: string;
  minecraftVersion: string;
  serverHost: string;
  serverPort: number;
  edition: Edition;
  authType: AuthType;
  crouchEnabled: boolean;
  autoButton: "OFF" | "LEFT" | "RIGHT";
  autoReconnect: boolean;
  notes: string;
  autoSellEnabled: boolean;
  autoSellIntervalSeconds: number;
  autoSellCommand: string;
  lastSellAt: string | null;
  spawnerType: string;
  spawnerActions: Record<string, SpawnerAction>;
  /** Master switch of the spawner emptier: nothing spawner-related runs while false. */
  spawnerEnabled: boolean;
  /** "ONCE": manual via the Clean-spawner button; "INTERVAL": also every spawnerIntervalMinutes. */
  spawnerMode: "ONCE" | "INTERVAL";
  spawnerIntervalMinutes: number;
  /** Players with a PAY quick button. */
  payNames: string[];
  /** Splits the whole balance between `autoPayReceivers` (percent, together 100) every day at each of `autoPayTimes` ("HH:MM", German time). */
  autoPayEnabled: boolean;
  autoPayReceivers: { name: string; percent: number }[];
  autoPayTimes: string[];
  /** Homes from the last "/homes" answer (quick buttons). */
  homes: string[];
  /** Player names for the TPA / TPAHERE quick buttons. */
  tpaNames: string[];
  dashboardOrder: number;
  status: ClientStatus;
  createdAt: string;
  updatedAt: string;
  createdBy: { id: string; username: string; minecraftUsername: string | null } | null;
  assignments: { userId: string; user: { id: string; username: string } }[];
  live?: LiveStatus;
}

export type DashboardAccount = Pick<MinecraftAccount,
  "id" | "name" | "displayName" | "minecraftVersion" | "serverHost" | "serverPort" |
  "edition" | "notes" | "status" | "lastSellAt" | "imageUrl" | "createdBy" | "live">;

export interface ConsoleLogEntry {
  id: string;
  minecraftAccountId: string;
  type: ConsoleLogType;
  message: string;
  createdAt: string;
}

export interface EarningsHistory {
  range: "30m" | "1h" | "6h" | "24h";
  start: string;
  end: string;
  bucketMs: number;
  total: number;
  points: { at: string; amount: number }[];
}

export interface SystemProcess {
  /** null for the website's own process. */
  id: string | null;
  name: string;
  owner: string | null;
  edition: Edition | null;
  /** Share of the whole Pi (all cores together). */
  cpuPercent: number | null;
  memoryBytes: number;
}

export interface SystemSnapshot {
  at: number;
  model: string | null;
  uptimeSeconds: number;
  cpu: { percent: number | null; cores: (number | null)[]; loadAverage: number[]; frequencyMhz: number | null };
  memory: { totalBytes: number; usedBytes: number; swapTotalBytes: number; swapUsedBytes: number } | null;
  temperatureCelsius: number | null;
  fanRpm: number | null;
  undervoltage: boolean | null;
  storage: { totalBytes: number; usedBytes: number } | null;
  disk: { readBytesPerSecond: number; writeBytesPerSecond: number } | null;
  network: { receiveBytesPerSecond: number; sendBytesPerSecond: number } | null;
  processes: SystemProcess[];
}

export interface SystemHistoryPoint { at: number; cpu: number | null; memory: number | null; temperature: number | null }

export interface LoginEntry {
  id: string;
  /** null when the typed name matched no user. */
  username: string | null;
  user: { id: string; username: string; status: UserStatus } | null;
  ip: string;
  network: string;
  userAgent: string | null;
  success: boolean;
  newNetwork: boolean;
  banned: boolean;
  own: boolean;
  local: boolean;
  createdAt: string;
}

export interface BackupStatus {
  backups: { name: string; createdAt: string; sizeBytes: number }[];
  keep: number;
  running: boolean;
  error: string | null;
  /** The backups are on the same disk as the data. */
  sameDisk: boolean;
}
