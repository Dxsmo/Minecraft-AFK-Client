import { prisma } from "../database/prisma.js";

// Change this ID ONLY when the owner explicitly requests a new announcement.
// Routine releases, copy edits and version bumps must not reset the bell.
export const websiteUpdate = {
  id: "2026-12-pay-and-deaths",
  date: "2026-12-29",
  title: "New features",
  introduction: "Three new things on the website, explained in short.",
  // Pictures are real screenshots in frontend/public/updates.
  items: [
    {
      title: "Auto Pay: split by percent",
      description: "Pay several players at once. Add their names and drag the bar to choose who gets how many percent of the money.",
      hint: "Account → Settings → Auto Pay",
      image: { src: "/updates/pay-split.webp", alt: "Bar that splits the money between three players", width: 880, height: 560 },
    },
    {
      title: "Fast PAY buttons",
      description: "Save names in the new PAY list left of the console. One click on PAY sends all the money of this account to that player right away.",
      hint: "Account → Console (on a computer)",
      image: { src: "/updates/pay-buttons.webp", alt: "PAY list with two players left of the console", width: 880, height: 560 },
    },
    {
      title: "Pop-up when an account dies",
      description: "You see at the top right which account died, when and why. It stays until you click it, and the click takes you to that account.",
      hint: "Appears on every page, also after the login",
      image: { src: "/updates/deaths.webp", alt: "Notifications about two accounts that died", width: 880, height: 560 },
    },
  ],
  earlier: {
    date: "2026-12-26",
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
        title: "The /sm command",
        description: "Type /sm in the console of an account to see your sell multipliers for all 9 categories, with the progress to the next level.",
        hint: "Account → Console",
        image: { src: "/updates/sm-command.webp", alt: "Answer to /sm in the console", width: 880, height: 560 },
      },
    ],
  },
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
