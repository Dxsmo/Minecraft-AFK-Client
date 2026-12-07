import { MAX_HOMES, isHomeName } from "./homes.js";

/** Website quick buttons: stored homes and TPA player names (JSON string lists). */
export const MAX_TPA_NAMES = 50;
/** Java names plus Bedrock/Floodgate prefixes such as "." or "*". */
export const TPA_NAME = /^[A-Za-z0-9_.*-]{1,32}$/;

/** Decodes a stored JSON list, dropping anything that is not a usable name. */
export function parseNameList(raw: string | null | undefined, kind: "home" | "tpa" = "home"): string[] {
  try {
    const value: unknown = JSON.parse(raw ?? "[]");
    if (!Array.isArray(value)) return [];
    const valid = kind === "home" ? isHomeName : (name: string) => TPA_NAME.test(name);
    const names = value.filter((entry): entry is string => typeof entry === "string" && valid(entry));
    return [...new Set(names)].slice(0, kind === "home" ? MAX_HOMES : MAX_TPA_NAMES);
  } catch {
    return [];
  }
}
