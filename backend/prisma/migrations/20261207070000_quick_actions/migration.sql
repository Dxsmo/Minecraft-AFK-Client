-- Player names for the TPA / TPAHERE quick buttons on the account page (JSON list).
ALTER TABLE "MinecraftAccount" ADD COLUMN "tpaNames" TEXT NOT NULL DEFAULT '[]';
