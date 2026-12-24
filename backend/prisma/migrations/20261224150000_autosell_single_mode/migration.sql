-- AutoSell has a single mode now (menu stays open); accounts on the former
-- "OLD" mode use it automatically with their existing interval.
ALTER TABLE "MinecraftAccount" DROP COLUMN "autoSellMode";
