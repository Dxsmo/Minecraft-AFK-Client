-- Auto Pay: German wall clock times ("HH:MM", comma-separated); everyone keeps midnight.
ALTER TABLE "MinecraftAccount" ADD COLUMN "autoPayTimes" TEXT NOT NULL DEFAULT '00:00';
