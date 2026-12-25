-- Auto Pay: once a day at 00:00 the whole balance is paid to this player.
ALTER TABLE "MinecraftAccount" ADD COLUMN "autoPayEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "MinecraftAccount" ADD COLUMN "autoPayName" TEXT NOT NULL DEFAULT '';
