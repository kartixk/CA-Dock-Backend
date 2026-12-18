-- AlterEnum
ALTER TYPE "ChannelType" ADD VALUE 'GROUP';

-- AlterTable
ALTER TABLE "chat_channels" ADD COLUMN "name" TEXT;
