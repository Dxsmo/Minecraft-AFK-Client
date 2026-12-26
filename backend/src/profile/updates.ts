import { prisma } from "../database/prisma.js";

// Change this ID ONLY when the owner explicitly requests a new announcement.
// Routine releases, copy edits and version bumps must not reset the bell.
export const websiteUpdate = {
  id: "2026-12-new-features",
  date: "2026-12-26",
  title: "New features",
  introduction: "Five new things on the website, explained in short.",
  // Pictures are real screenshots in frontend/public/updates.
  items: [
    {
      title: "New look and your own color",
      description: "The website has a new design. Pick a ready-made color or your own; it is saved right away and used on all your devices.",
      hint: "Settings → Color",
      image: { src: "/updates/color.webp", alt: "Color choice in the settings", width: 880, height: 560 },
    },
    {
      title: "Two-factor login (2FA)",
      description: "Protect your login with a 6-digit code from an app such as Apple Passwords or Authy. The code is only asked for on a new IP address.",
      hint: "Settings → Two-factor authentication",
      image: { src: "/updates/two-factor.webp", alt: "Login asking for the code from the authenticator app", width: 880, height: 560 },
    },
    {
      title: "Works on your phone",
      description: "Open the website on your phone: a simple overview of your accounts, with start, stop, console and the most important settings.",
      hint: "Same address and login as on your computer",
      image: { src: "/updates/phone.webp", alt: "Account overview and console on a phone", width: 880, height: 560 },
    },
    {
      title: "Auto Pay",
      description: "Your account pays all its money to a player of your choice, every day at 00:00 or at the times you set. “Pay now” does it right away.",
      hint: "Account → Settings → Auto Pay",
      image: { src: "/updates/auto-pay.webp", alt: "Auto Pay with receiver and times", width: 880, height: 560 },
    },
    {
      title: "The /sm command",
      description: "Type /sm in the console of an account to see your sell multipliers for all 9 categories, with the progress to the next level.",
      hint: "Account → Console",
      image: { src: "/updates/sm-command.webp", alt: "Answer to /sm in the console", width: 880, height: 560 },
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
