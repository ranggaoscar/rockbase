-- Phone inventory per platform (additive): existing rows are Instagram; TikTok rows come from TikTok scans.
ALTER TABLE "AndroidAppAccount" ADD COLUMN "platform" TEXT NOT NULL DEFAULT 'Instagram';
DROP INDEX "AndroidAppAccount_deviceId_androidUserId_username_key";
CREATE UNIQUE INDEX "AndroidAppAccount_deviceId_androidUserId_platform_username_key" ON "AndroidAppAccount"("deviceId", "androidUserId", "platform", "username");
