import { prisma } from "../database/prisma.js";
import { hashPassword } from "../auth/password.js";
import { forgetTrustedNetworks } from "../auth/trustedNetworks.js";
import { destroyAllUserSessions } from "../auth/session.js";
import type { CreateUserInput, UpdateUserInput } from "./schemas.js";
import { Prisma } from "@prisma/client";
import { findUsernameMatches } from "./username.js";

const publicUserSelect = {
  id: true,
  username: true,
  minecraftUsername: true,
  role: true,
  status: true,
  createdAt: true,
  lastLoginAt: true,
  totpEnabledAt: true,
} as const;

export async function listUsers() {
  // Active users first, disabled ones at the bottom ("ACTIVE" < "DISABLED").
  return prisma.user.findMany({ select: publicUserSelect, orderBy: [{ status: "asc" }, { createdAt: "asc" }] });
}

export async function getUserById(id: string) {
  return prisma.user.findUnique({ where: { id }, select: publicUserSelect });
}

export async function createUser(input: CreateUserInput) {
  const passwordHash = await hashPassword(input.password);
  return prisma.$transaction(async (tx) => {
    if ((await findUsernameMatches(input.username, tx)).length) {
      throw new Prisma.PrismaClientKnownRequestError("Username already exists", {
        code: "P2002", clientVersion: Prisma.prismaVersion.client, meta: { target: ["username"] },
      });
    }
    return tx.user.create({
      data: { username: input.username, passwordHash, role: input.role, minecraftUsername: input.minecraftUsername },
      select: publicUserSelect,
    });
  });
}

export async function updateUser(id: string, input: UpdateUserInput) {
  const data: Record<string, unknown> = {};
  if (input.password) data.passwordHash = await hashPassword(input.password);
  if (input.role) data.role = input.role;
  if (input.status) data.status = input.status;
  if (input.minecraftUsername !== undefined) data.minecraftUsername = input.minecraftUsername;

  const user = await prisma.user.update({ where: { id }, data, select: publicUserSelect });

  // Force re-login if the account was disabled, role changed, or password reset.
  if (input.status === "DISABLED" || input.role || input.password) {
    await destroyAllUserSessions(id);
  }
  // With a new password the known IP addresses have to confirm themselves again.
  if (input.password) await forgetTrustedNetworks(id);
  return user;
}

export async function deleteUser(id: string) {
  await destroyAllUserSessions(id);
  await prisma.user.delete({ where: { id } });
}

export async function countAdmins(): Promise<number> {
  return prisma.user.count({ where: { role: "ADMIN", status: "ACTIVE" } });
}
