import { Body, Controller, ForbiddenException, Get, Headers, Header, Param, Patch, Post, Req, UseGuards } from "@nestjs/common";
import type { Request } from "express";
import { SessionGuard } from "../auth/session.guard";
import { PaymentReferenceDto, RefundRequestDto, StartPaymentDto } from "./payment.dto";
import { PaymentsService } from "./payments.service";

@Controller()
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}
  @UseGuards(SessionGuard) @Post("payments/checkout") @Header("Cache-Control", "no-store, private")
  start(@Req() req: Request, @Body() body: StartPaymentDto, @Headers("idempotency-key") key?: string) { return this.payments.start((req as any).auth.user.id, body.shipmentId, body.provider, key); }
  @UseGuards(SessionGuard) @Get("payments/me") @Header("Cache-Control", "no-store, private")
  mine(@Req() req: Request) { return this.payments.listMine((req as any).auth.user.id); }
  @UseGuards(SessionGuard) @Post("payments/verify") @Header("Cache-Control", "no-store, private")
  verify(@Req() req: Request, @Body() body: PaymentReferenceDto) { return this.payments.verifyForCustomer((req as any).auth.user.id, body.reference); }
  @UseGuards(SessionGuard) @Get("notifications/me") @Header("Cache-Control", "no-store, private")
  notifications(@Req() req: Request) { return this.payments.notificationList((req as any).auth.user.id); }
  @UseGuards(SessionGuard) @Patch("notifications/:id/read")
  markRead(@Req() req: Request, @Param("id") id: string) { return this.payments.markNotificationRead((req as any).auth.user.id, id); }
  @UseGuards(SessionGuard) @Get("notifications/preferences") @Header("Cache-Control", "no-store, private")
  preferences(@Req() req: Request) { return this.payments.preferences((req as any).auth.user.id); }
  @UseGuards(SessionGuard) @Patch("notifications/preferences")
  updatePreferences(@Req() req: Request, @Body() body: { emailEnabled?: boolean; whatsappEnabled?: boolean; inAppEnabled?: boolean; shipmentUpdates?: boolean; paymentUpdates?: boolean; serviceAnnouncements?: boolean }) { return this.payments.updatePreferences((req as any).auth.user.id, body); }
  @Post("payments/webhooks/:provider") @Header("Cache-Control", "no-store")
  webhook(@Param("provider") provider: string, @Req() req: Request) {
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    if (!rawBody) throw new ForbiddenException("Webhook request body cannot be verified.");
    return this.payments.webhook(provider, req.headers, rawBody, req.body);
  }
  @UseGuards(SessionGuard) @Get("admin/finance/payments") @Header("Cache-Control", "no-store, private")
  adminPayments(@Req() req: Request) { this.require(req, "finance:read"); return this.payments.adminList(); }
  @UseGuards(SessionGuard) @Post("admin/finance/refunds")
  refund(@Req() req: Request, @Body() body: RefundRequestDto) { this.require(req, "finance:manage"); return this.payments.requestRefund((req as any).auth.user.id, body.paymentId, body.amount, body.reason, body.idempotencyKey); }
  @UseGuards(SessionGuard) @Post("admin/finance/refunds/:id/approve")
  approveRefund(@Req() req: Request, @Param("id") id: string) { this.require(req, "finance:manage"); return this.payments.approveRefund((req as any).auth.user.id, id); }
  private require(req: Request, permission: string) { const permissions: string[] = (req as any).auth?.permissions ?? []; if (!permissions.includes(permission)) throw new ForbiddenException("You do not have permission to access this finance resource."); }
}
