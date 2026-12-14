-- Physical Android phones alongside emulators (additive)
ALTER TABLE "AndroidDevice" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'EMULATOR';
ALTER TABLE "AndroidDevice" ADD COLUMN "hardwareSerial" TEXT;
ALTER TABLE "AndroidDevice" ADD COLUMN "model" TEXT;
CREATE UNIQUE INDEX "AndroidDevice_hardwareSerial_key" ON "AndroidDevice"("hardwareSerial");
ALTER TABLE "SocialAccount" ADD COLUMN "androidUserId" INTEGER;
