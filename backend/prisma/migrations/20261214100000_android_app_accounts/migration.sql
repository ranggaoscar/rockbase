-- Read-only inventory of Instagram accounts per device app slot (additive)
ALTER TABLE "AndroidDevice" ADD COLUMN "lastAccountScanAt" DATETIME;
CREATE TABLE "AndroidAppAccount" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deviceId" TEXT NOT NULL,
    "androidUserId" INTEGER NOT NULL,
    "username" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT false,
    "firstSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "missingSince" DATETIME,
    CONSTRAINT "AndroidAppAccount_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "AndroidDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AndroidAppAccount_deviceId_androidUserId_username_key" ON "AndroidAppAccount"("deviceId", "androidUserId", "username");
CREATE INDEX "AndroidAppAccount_username_idx" ON "AndroidAppAccount"("username");
