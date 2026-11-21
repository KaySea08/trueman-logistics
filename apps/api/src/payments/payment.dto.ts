import { IsBoolean, IsIn, IsOptional, IsString, Length, Matches } from "class-validator";

export class StartPaymentDto {
  @IsString() @Length(1, 64) shipmentId!: string;
  @IsIn(["PAYSTACK", "FLUTTERWAVE"]) provider!: "PAYSTACK" | "FLUTTERWAVE";
}

export class PaymentReferenceDto {
  @IsString() @Matches(/^[A-Za-z0-9._:-]{8,128}$/) reference!: string;
  @IsOptional() @IsString() @Matches(/^\d{1,20}$/) transactionId?: string;
}

export class RefundRequestDto {
  @IsString() @Length(1, 64) paymentId!: string;
  @IsString() @Matches(/^\d{1,10}(\.\d{1,2})?$/) amount!: string;
  @IsString() @Length(5, 500) reason!: string;
  @IsString() @Length(8, 128) idempotencyKey!: string;
}

export class WhatsAppConsentDto {
  @IsBoolean() enabled!: boolean;
}

export class UpdateNotificationPreferencesDto {
  @IsOptional() @IsBoolean() emailEnabled?: boolean;
  @IsOptional() @IsBoolean() inAppEnabled?: boolean;
  @IsOptional() @IsBoolean() shipmentUpdates?: boolean;
  @IsOptional() @IsBoolean() paymentUpdates?: boolean;
  @IsOptional() @IsBoolean() serviceAnnouncements?: boolean;
}
