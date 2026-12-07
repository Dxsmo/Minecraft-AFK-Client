-- "ONCE": one cycle per Clean-Spawner click; "CONTINUOUS": spawner menu stays open 24/7.
ALTER TABLE "MinecraftAccount" ADD COLUMN "spawnerMode" TEXT NOT NULL DEFAULT 'ONCE';
