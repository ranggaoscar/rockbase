-- Paced phone posts (additive): earliest start, pace profile and agent batch id
ALTER TABLE "AndroidJob" ADD COLUMN "notBefore" DATETIME;
ALTER TABLE "AndroidJob" ADD COLUMN "pace" TEXT;
ALTER TABLE "AndroidJob" ADD COLUMN "batchId" TEXT;
CREATE INDEX "AndroidJob_batchId_idx" ON "AndroidJob"("batchId");
