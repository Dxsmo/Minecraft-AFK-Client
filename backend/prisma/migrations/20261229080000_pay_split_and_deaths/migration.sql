-- Auto Pay can split the balance; the single receiver so far keeps getting 100 %.
ALTER TABLE "MinecraftAccount" ADD COLUMN "autoPayReceivers" TEXT NOT NULL DEFAULT '[]';
UPDATE "MinecraftAccount" SET "autoPayReceivers" = json_array(json_object('name', trim("autoPayName"), 'percent', 100)) WHERE trim("autoPayName") <> '';

-- Players with a PAY quick button.
ALTER TABLE "MinecraftAccount" ADD COLUMN "payNames" TEXT NOT NULL DEFAULT '[]';

-- Death notifications.
CREATE TABLE "AccountDeath" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "minecraftAccountId" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AccountDeath_minecraftAccountId_fkey" FOREIGN KEY ("minecraftAccountId") REFERENCES "MinecraftAccount" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "AccountDeath_minecraftAccountId_createdAt_idx" ON "AccountDeath"("minecraftAccountId", "createdAt");
CREATE INDEX "AccountDeath_createdAt_idx" ON "AccountDeath"("createdAt");

CREATE TABLE "DeathRead" (
    "userId" TEXT NOT NULL,
    "minecraftAccountId" TEXT NOT NULL,
    "readAt" DATETIME NOT NULL,
    PRIMARY KEY ("userId", "minecraftAccountId"),
    CONSTRAINT "DeathRead_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "DeathRead_minecraftAccountId_fkey" FOREIGN KEY ("minecraftAccountId") REFERENCES "MinecraftAccount" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "DeathRead_minecraftAccountId_idx" ON "DeathRead"("minecraftAccountId");
