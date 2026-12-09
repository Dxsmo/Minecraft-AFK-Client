-- Spawner emptier: master switch, manual/interval mode, interval in minutes.
ALTER TABLE "MinecraftAccount" ADD COLUMN "spawnerEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "MinecraftAccount" ADD COLUMN "spawnerIntervalMinutes" INTEGER NOT NULL DEFAULT 15;
-- Accounts that already had a spawner type keep working; the former 24/7 mode
-- becomes the interval mode, the former click mode becomes manual.
UPDATE "MinecraftAccount" SET "spawnerEnabled" = true WHERE "spawnerType" <> '';
UPDATE "MinecraftAccount" SET "spawnerMode" = CASE WHEN "spawnerMode" = 'CONTINUOUS' THEN 'INTERVAL' ELSE 'ONCE' END;
