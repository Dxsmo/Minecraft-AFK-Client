import { createHash, randomBytes } from "node:crypto";
import type { User } from "@prisma/client";
import { prisma } from "../database/prisma.js";
import { forgetTrustedNetworks, listTrustedNetworks } from "./trustedNetworks.js";
import { base32, createTotpSecret, matchTotp, totpUri } from "./totp.js";

const RECOVERY_CODES = 10;
/** Recovery codes are long random strings, so a plain hash is enough. */
const hashRecoveryCode = (code: string) => createHash("sha256").update(code.toUpperCase().replace(/[^A-Z2-7]/g, "")).digest("hex");

function createRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODES }, () => base32(randomBytes(10)).slice(0, 12).replace(/(.{4})(?!$)/g, "$1-"));
}
const storedCodes = (user: Pick<User, "recoveryCodes">): string[] => JSON.parse(user.recoveryCodes) as string[];

export async function twoFactorStatus(userId: string): Promise<{ enabled: boolean; recoveryCodesLeft: number; verifiedIps: string[] }> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { totpEnabledAt: true, recoveryCodes: true } });
  return { enabled: !!user.totpEnabledAt, recoveryCodesLeft: user.totpEnabledAt ? storedCodes(user).length : 0,
    verifiedIps: user.totpEnabledAt ? await listTrustedNetworks(userId) : [] };
}

/** Creates a new secret. It protects nothing until a first code confirmed that the app has it. */
export async function startTwoFactor(user: Pick<User, "id" | "username">): Promise<{ secret: string; uri: string } | null> {
  const secret = createTotpSecret();
  const { count } = await prisma.user.updateMany({ where: { id: user.id, totpEnabledAt: null }, data: { totpSecret: secret, totpLastStep: null } });
  return count ? { secret, uri: totpUri(secret, user.username) } : null;
}

/** Switches 2FA on and returns the recovery codes, which are shown only this once. */
export async function enableTwoFactor(userId: string, code: string): Promise<string[] | null> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user?.totpSecret || user.totpEnabledAt) return null;
  const step = matchTotp(user.totpSecret, code);
  if (step === null) return null;
  const codes = createRecoveryCodes();
  const { count } = await prisma.user.updateMany({
    where: { id: userId, totpEnabledAt: null, totpSecret: user.totpSecret },
    data: { totpEnabledAt: new Date(), totpLastStep: step, recoveryCodes: JSON.stringify(codes.map(hashRecoveryCode)) },
  });
  return count ? codes : null;
}

// Guessing codes from many IP addresses gets nowhere: the limit counts per user.
const MAX_WRONG_CODES = 10;
const WRONG_CODE_WINDOW_MS = 15 * 60_000;
const wrongCodes = new Map<string, number[]>();

/** Accepts a current app code or an unused recovery code; refuses to check any more after too many wrong ones. */
export async function useSecondFactor(user: Pick<User, "id" | "totpSecret" | "totpEnabledAt" | "recoveryCodes">, input: string): Promise<boolean> {
  const now = Date.now();
  const recent = (wrongCodes.get(user.id) ?? []).filter(at => now - at < WRONG_CODE_WINDOW_MS);
  if (recent.length >= MAX_WRONG_CODES) throw Object.assign(new Error("Too many wrong codes. Please wait 15 minutes."), { statusCode: 429 });
  // Counted before checking, so that simultaneous guesses count as well.
  wrongCodes.set(user.id, [...recent, now]);
  const valid = await checkSecondFactor(user, input);
  if (valid) wrongCodes.delete(user.id);
  return valid;
}

/** Each code works only once, also for simultaneous requests. */
async function checkSecondFactor(user: Pick<User, "id" | "totpSecret" | "totpEnabledAt" | "recoveryCodes">, input: string): Promise<boolean> {
  if (!user.totpEnabledAt || !user.totpSecret) return false;
  const code = input.replace(/\s/g, "");
  const step = matchTotp(user.totpSecret, code);
  if (step !== null) {
    const { count } = await prisma.user.updateMany({
      where: { id: user.id, totpSecret: user.totpSecret, OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }] }, data: { totpLastStep: step },
    });
    return count === 1;
  }
  const codes = storedCodes(user), hash = hashRecoveryCode(code);
  if (!codes.includes(hash)) return false;
  const { count } = await prisma.user.updateMany({
    where: { id: user.id, recoveryCodes: user.recoveryCodes }, data: { recoveryCodes: JSON.stringify(codes.filter(entry => entry !== hash)) },
  });
  return count === 1;
}

export async function renewRecoveryCodes(userId: string): Promise<string[]> {
  const codes = createRecoveryCodes();
  await prisma.user.updateMany({ where: { id: userId, totpEnabledAt: { not: null } }, data: { recoveryCodes: JSON.stringify(codes.map(hashRecoveryCode)) } });
  return codes;
}

export async function disableTwoFactor(userId: string): Promise<void> {
  await prisma.user.update({ where: { id: userId }, data: { totpSecret: null, totpEnabledAt: null, totpLastStep: null, recoveryCodes: "[]" } });
  wrongCodes.delete(userId);
  await forgetTrustedNetworks(userId);
}
