/** Emergency exit on the server itself: node dist/auth/resetTwoFactor.js <username> */
import { disconnectDatabase, prisma } from "../database/prisma.js";
import { destroyAllUserSessions } from "./session.js";
import { disableTwoFactor } from "./twoFactor.js";
import { findUsernameMatches } from "../users/username.js";

const username = process.argv[2]?.trim() ?? "";
const matches = username ? await findUsernameMatches(username) : [];
if (matches.length !== 1) {
  console.error(username ? `User not found: ${username}` : "Usage: resetTwoFactor <username>");
  process.exitCode = 1;
} else {
  await disableTwoFactor(matches[0].id);
  await destroyAllUserSessions(matches[0].id);
  await prisma.auditLog.create({ data: { action: "USER_2FA_RESET", targetType: "User", targetId: matches[0].id, details: JSON.stringify({ via: "server" }) } });
  console.log(`Two-factor authentication is off for ${username}. Sign in with the password only.`);
}
await disconnectDatabase();
