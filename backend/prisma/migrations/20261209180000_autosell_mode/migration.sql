-- AutoSell mode: OLD = /sell every interval, shift items, close (unchanged);
-- NEW = keep the /sell menu open, shift continuously, click its sell button.
ALTER TABLE "MinecraftAccount" ADD COLUMN "autoSellMode" TEXT NOT NULL DEFAULT 'OLD';
