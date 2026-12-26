import { prisma } from "../database/prisma.js";

// Change this ID ONLY when the owner explicitly requests a new announcement.
// Routine releases, copy edits and version bumps must not reset the bell.
export const websiteUpdate = {
  id: "2026-11-stability-update",
  date: "2026-11-03",
  title: "What's new",
  introduction: "The latest changes in short.",
  items: [
    {
      title: "Remote Control",
      description: "Remote Control has been removed for now because it did not run reliably enough under load.",
      hint: "",
    },
    {
      title: "Auto Sell",
      description: "Auto Sell got many performance fixes. Even with a lot of items around an account, selling should now keep running without stopping or slowing down.",
      hint: "",
    },
    {
      title: "Performance",
      description: "There are many performance fixes. Accounts should also no longer lose their connection unexpectedly after a few hours.",
      hint: "",
    },
  ],
};

export async function getWebsiteUpdate(userId: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { lastSeenWebsiteUpdate: true } });
  return { announcement: websiteUpdate, unread: user.lastSeenWebsiteUpdate !== websiteUpdate.id };
}

export async function readWebsiteUpdate(userId: string, announcementId: string) {
  // A stale tab must not acknowledge a newer announcement it never displayed.
  if (announcementId !== websiteUpdate.id) {
    throw Object.assign(new Error("Website update changed; please reload"), { statusCode: 409 });
  }
  await prisma.user.update({ where: { id: userId }, data: { lastSeenWebsiteUpdate: announcementId } });
  return { announcement: websiteUpdate, unread: false };
}
