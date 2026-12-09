-- CreateEnum
CREATE TYPE "EmbeddingStatus" AS ENUM ('PENDING', 'INDEXED', 'FAILED');

-- AlterTable
ALTER TABLE "Memory" ADD COLUMN     "embeddedAt" TIMESTAMP(3),
ADD COLUMN     "embeddingError" TEXT,
ADD COLUMN     "embeddingModel" TEXT,
ADD COLUMN     "embeddingStatus" "EmbeddingStatus" NOT NULL DEFAULT 'PENDING';

-- CreateIndex
CREATE INDEX "Memory_embeddingStatus_embeddingModel_idx" ON "Memory"("embeddingStatus", "embeddingModel");
