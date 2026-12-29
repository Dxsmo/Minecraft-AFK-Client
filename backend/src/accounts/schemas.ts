import { z } from "zod";
import { isSlashCommand } from "../minecraft/slashCommands.js";
import { SPAWNER_INTERVAL_MAX_MINUTES, SPAWNER_TYPE_IDS } from "../minecraft/spawners.js";
import { arePayShares, DEFAULT_PAY_TIME, isPayName, MAX_PAY_SHARES, MAX_PAY_TIMES, PAY_TIME } from "../minecraft/autoPay.js";
import { MAX_TPA_NAMES, TPA_NAME } from "../minecraft/quickActions.js";

/** Who gets how much of the balance; none, or exactly 100 % together. */
const autoPayReceivers = z.array(z.object({
  name: z.string().trim().refine(isPayName, { message: "Every player needs a valid Minecraft name" }),
  percent: z.number().int().min(1).max(100),
})).max(MAX_PAY_SHARES).refine(shares => !shares.length || arePayShares(shares), { message: "Every player may appear once, and the shares must be 100 % together" });

/**
 * The website's own name of an account. Anything readable is fine, also
 * ".Name", spaces and special characters: the Minecraft login uses the
 * Microsoft account, never this name.
 */
const accountName = z.string().trim().min(1, "Enter an account name").max(32).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u, "This name contains invisible characters");

/** When Auto Pay runs; stored sorted and without duplicates. */
const autoPayTimes = z.array(z.string().regex(PAY_TIME, "Times look like 00:00")).min(1).max(MAX_PAY_TIMES);
const storeTimes = (times: string[]) => [...new Set(times)].sort().join(",");

/** Per-item spawner handling: what to do with each item type the spawner makes. */
const spawnerActions = z
  .record(z.string().max(64), z.enum(["keep", "drop", "sell"]))
  .refine((v) => Object.keys(v).length <= 16, { message: "Too many spawner items" });

/**
 * Fields accepted when CREATING an account. `credentialsSecret` (the Microsoft
 * account email) is only ever settable here — see `updateAccountSchema` below,
 * which deliberately omits it so it can never be changed afterwards via the API.
 *
 * All accounts are Microsoft accounts: sign-in happens once via the interactive
 * device-code link at creation time, after which only the refresh token cached
 * on disk is used. No Minecraft password is ever collected or stored.
 */
export const createAccountSchema = z
  .object({
    // The display name shown on the website.
    name: accountName,
    // Optional cosmetic label shown on the website (may contain spaces). Empty
    // falls back to `name`. Never sent to the Minecraft server.
    displayName: z.string().max(48).default(""),
    // Empty string means "auto-detect" (the bot negotiates the protocol version
    // with the server) — see MinecraftClient.ts.
    minecraftVersion: z.string().max(16).default(""),
    serverHost: z.string().min(1).max(255),
    serverPort: z.coerce.number().int().min(1).max(65535).default(25565),
    // Select the matching Java or Bedrock engine.
    edition: z.enum(["JAVA", "BEDROCK"]).default("JAVA"),
    // Microsoft account email. Used as the identity for the device-code sign-in
    // and its on-disk token cache. Required for every account. Never exposed
    // back to the frontend.
    credentialsSecret: z.string().trim().email().max(320),
    crouchEnabled: z.boolean().default(false),
    autoButton: z.enum(["OFF", "LEFT", "RIGHT"]).default("OFF"),
    autoReconnect: z.boolean().default(true),
    notes: z.string().max(50).default(""),
    autoSellEnabled: z.boolean().default(false),
    autoSellIntervalSeconds: z.coerce.number().min(0.25).max(3600).default(60),
    autoSellCommand: z.literal("/sell").default("/sell"),
    spawnerType: z.enum(["", ...SPAWNER_TYPE_IDS] as [string, ...string[]]).default(""),
    spawnerActions: spawnerActions.default({}).transform((v) => JSON.stringify(v)),
    spawnerEnabled: z.boolean().default(false),
    spawnerMode: z.enum(["ONCE", "INTERVAL"]).default("ONCE"),
    spawnerIntervalMinutes: z.coerce.number().int().min(1).max(SPAWNER_INTERVAL_MAX_MINUTES).default(15),
    autoPayEnabled: z.boolean().default(false),
    autoPayReceivers: autoPayReceivers.default([]).transform((v) => JSON.stringify(v)),
    autoPayTimes: autoPayTimes.default([DEFAULT_PAY_TIME]).transform(storeTimes),
  });

/**
 * Fields accepted when UPDATING an account. Intentionally does NOT include
 * `authType`, `credentialsSecret`, or `credentialsPassword` — those are
 * write-once at creation time and enforced immutable here (any such fields
 * sent by a client are silently ignored by zod rather than erroring, since
 * they're simply not part of this schema).
 */
export const updateAccountSchema = z.object({
  name: accountName.optional(),
  displayName: z.string().max(48).optional(),
  minecraftVersion: z.string().max(16).optional(),
  serverHost: z.string().min(1).max(255).optional(),
  serverPort: z.coerce.number().int().min(1).max(65535).optional(),
  crouchEnabled: z.boolean().optional(),
  autoButton: z.enum(["OFF", "LEFT", "RIGHT"]).optional(),
  autoReconnect: z.boolean().optional(),
  notes: z.string().max(50).optional(),
  autoSellEnabled: z.boolean().optional(),
  autoSellIntervalSeconds: z.coerce.number().min(0.25).max(3600).optional(),
  autoSellCommand: z.literal("/sell").optional(),
  spawnerType: z.enum(["", ...SPAWNER_TYPE_IDS] as [string, ...string[]]).optional(),
  spawnerActions: spawnerActions.optional().transform((v) => (v ? JSON.stringify(v) : undefined)),
  spawnerEnabled: z.boolean().optional(),
  spawnerMode: z.enum(["ONCE", "INTERVAL"]).optional(),
  spawnerIntervalMinutes: z.coerce.number().int().min(1).max(SPAWNER_INTERVAL_MAX_MINUTES).optional(),
  autoPayEnabled: z.boolean().optional(),
  autoPayReceivers: autoPayReceivers.optional().transform((v) => (v ? JSON.stringify(v) : undefined)),
  autoPayTimes: autoPayTimes.optional().transform((v) => (v ? storeTimes(v) : undefined)),
});

/** Replaces a quick-button name list (TPA or PAY) of an account. */
export const quickNamesSchema = z.object({
  names: z.array(z.string().regex(TPA_NAME)).max(MAX_TPA_NAMES),
});

/** One of the saved PAY names. */
export const payToSchema = z.object({ name: z.string().regex(TPA_NAME) });

export const assignUsersSchema = z.object({
  userIds: z.array(z.string().min(1).max(160)).max(10000),
});

export const reorderAccountsSchema = z.object({
  accountIds: z.array(z.string().min(1).max(160)).min(1).max(10000),
});

export const commandSchema = z.object({
  command: z.string().min(1).max(256).refine(isSlashCommand, "Only slash commands beginning with / are allowed"),
});

export type CreateAccountInput = z.infer<typeof createAccountSchema>;
export type UpdateAccountInput = z.infer<typeof updateAccountSchema>;
