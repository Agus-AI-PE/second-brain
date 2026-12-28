-- CreateEnum
CREATE TYPE "MemoryStatus" AS ENUM ('ACTIVE', 'BLOCKED', 'DONE');

-- AlterTable
ALTER TABLE "Memory" ADD COLUMN     "blockerReason" TEXT,
ADD COLUMN     "completedAt" TIMESTAMP(3),
ADD COLUMN     "status" "MemoryStatus" NOT NULL DEFAULT 'ACTIVE';

-- CreateIndex
CREATE INDEX "Memory_userId_status_createdAt_idx" ON "Memory"("userId", "status", "createdAt");
