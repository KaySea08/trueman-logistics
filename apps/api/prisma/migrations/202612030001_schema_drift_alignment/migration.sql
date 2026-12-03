-- Aligns the migration history with schema.prisma. Additive/metadata only; no data is rewritten.

-- DropIndex
DROP INDEX IF EXISTS "DeliveryAssignment_staffId_assignedAt_idx";

-- AlterTable
ALTER TABLE "Role" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- AddForeignKey (fails loudly if orphaned shipment references exist rather than deleting them)
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_shipmentId_fkey" FOREIGN KEY ("shipmentId") REFERENCES "Shipment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
