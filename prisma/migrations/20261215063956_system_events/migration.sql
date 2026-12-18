-- CreateEnum
CREATE TYPE "SystemEventKind" AS ENUM ('ERROR', 'EMAIL_FAILED');

-- CreateTable
CREATE TABLE "system_events" (
    "id" UUID NOT NULL,
    "kind" "SystemEventKind" NOT NULL,
    "summary" TEXT NOT NULL,
    "detail" TEXT,
    "request_id" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "system_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "system_events_kind_at_idx" ON "system_events"("kind", "at");
