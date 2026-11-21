import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { AuditService } from "../common/audit.service";
import { PaymentsController } from "./payments.controller";
import { PaymentsService } from "./payments.service";
import { PaymentWebhookWorker } from "./payment-webhook.worker";
import { NotificationDeliveryWorker } from "./notification-delivery.worker";

@Module({ imports: [AuthModule], controllers: [PaymentsController], providers: [PaymentsService, PaymentWebhookWorker, NotificationDeliveryWorker, AuditService] })
export class PaymentsModule {}
