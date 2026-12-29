/**
 * Public status values for a Minecraft client, mirrored 1:1 with the
 * `ClientStatus` enum in prisma/schema.prisma.
 */
export type ClientStatus =
  | "OFFLINE"
  | "CONNECTING"
  | "ONLINE"
  | "DISCONNECTING"
  | "RECONNECTING"
  | "ERROR";

export type ConsoleEventType =
  | "SYSTEM"
  | "CHAT"
  | "SERVER_MESSAGE"
  | "USER_COMMAND"
  | "ERROR"
  | "WARNING";

export interface ConsoleEvent {
  id?: string;
  minecraftAccountId: string;
  type: ConsoleEventType;
  message: string;
  timestamp: string;
}

/** Emitted once the engine resolves the real Minecraft profile (username/uuid). */
export interface ProfileEvent {
  minecraftAccountId: string;
  username: string;
  uuid: string;
}

export interface ClientRuntimeConfig {
  id: string;
  name: string;
  minecraftVersion: string;
  serverHost: string;
  serverPort: number;
  /** Selects the Mineflayer or Bedrock process. */
  edition: "JAVA" | "BEDROCK";
  authType: "OFFLINE" | "MICROSOFT";
  /** Microsoft account email, only relevant when authType === "MICROSOFT". Never exposed to the frontend. */
  credentialsSecret: string | null;
  /** Microsoft account password, only relevant when authType === "MICROSOFT". Never exposed to the frontend. */
  credentialsPassword: string | null;
  crouchEnabled: boolean;
  autoButton: "OFF" | "LEFT" | "RIGHT";
  autoReconnect: boolean;
  /** Periodically run the sell command and move all items into the sell menu. */
  autoSellEnabled: boolean;
  autoSellIntervalSeconds: number;
  /** Configured spawner type id ("" = unconfigured, uses the legacy clear-all). */
  spawnerType: string;
  /** Item ids to throw out of the spawner when it is cleared. */
  spawnerDropItems: string[];
  /** Item ids to sell via the spawner's own sell button when it is cleared. */
  spawnerSellItems: string[];
  /** Master switch: the spawner emptier does nothing while false. */
  spawnerEnabled: boolean;
  /** "ONCE": only the Clean-Spawner button; "INTERVAL": also every `spawnerIntervalMinutes`. */
  spawnerMode: "ONCE" | "INTERVAL";
  spawnerIntervalMinutes: number;
  /** Splits the whole balance between `autoPayReceivers` every day at each of `autoPayTimes` ("HH:MM", German time). */
  autoPayEnabled?: boolean;
  /** Complete (100 % together) or empty. */
  autoPayReceivers?: { name: string; percent: number }[];
  autoPayTimes?: string[];
  /** Last known homes from "/homes" (persisted in homesJson). */
  homes?: string[];
}

/** Microsoft device-code sign-in details, shown live in the account console/UI. */
export interface MsaSignInPrompt {
  verificationUri: string;
  userCode: string;
  message: string;
  expiresAt: string;
}

export interface ClientStatusSnapshot {
  id: string;
  name: string;
  status: ClientStatus;
  serverHost: string;
  serverPort: number;
  position?: { x: number; y: number; z: number };
  lastError?: string;
  connectedSince?: string;
  msaSignIn?: MsaSignInPrompt;
  /** True once the Microsoft profile has been resolved (device-code sign-in completed). */
  authenticated?: boolean;
  /** Homes from the last "/homes" answer, for the website quick buttons. */
  homes?: string[];
}
