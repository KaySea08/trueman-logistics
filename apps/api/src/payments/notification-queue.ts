import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";

export async function queueCustomerNotification(
  tx: Prisma.TransactionClient,
  input: { userId: string; shipmentId?: string | null; eventKey: string; templateKey: string; title: string; body: string; category: "shipment" | "payment" },
) {
  const [user, preference] = await Promise.all([
    tx.user.findUnique({ where: { id: input.userId }, select: { email: true, phone: true, phoneVerifiedAt: true } }),
    tx.notificationPreference.findUnique({ where: { userId: input.userId } }),
  ]);
  if ((input.category === "shipment" && preference?.shipmentUpdates === false) || (input.category === "payment" && preference?.paymentUpdates === false)) return null;
  const notification = await tx.notification.upsert({
    where: { eventKey: input.eventKey },
    create: { userId: input.userId, shipmentId: input.shipmentId ?? null, eventKey: input.eventKey, channel: "IN_APP", destinationDigest: "IN_APP", templateKey: input.templateKey, title: input.title, body: input.body, status: "SENT" },
    update: {},
  });
  if ((preference?.emailEnabled ?? true) && user?.email) {
    const eventKey = `${input.eventKey}:email`;
    await tx.notificationDelivery.upsert({ where: { eventKey }, create: { notificationId: notification.id, channel: "EMAIL", eventKey, destinationDigest: createHash("sha256").update(user.email.trim().toLowerCase()).digest("hex") }, update: {} });
  }
  if (preference?.whatsappEnabled && preference.whatsappConsentedAt && user?.phoneVerifiedAt && user.phone) {
    const eventKey = `${input.eventKey}:whatsapp`;
    await tx.notificationDelivery.upsert({ where: { eventKey }, create: { notificationId: notification.id, channel: "WHATSAPP", eventKey, destinationDigest: createHash("sha256").update(user.phone.trim()).digest("hex") }, update: {} });
  }
  return notification;
}
