import { BadRequestException } from "@nestjs/common";

export function decimalToMinorUnits(value: string | number | { toString(): string }) {
  const input = typeof value === "string" || typeof value === "number" ? String(value) : value.toString();
  const match = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(input);
  if (!match) throw new BadRequestException("Payment amount is not a valid currency amount.");
  const amount = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new BadRequestException("Payment amount must be greater than zero.");
  return amount;
}

export function minorUnitsToDecimal(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid minor unit amount.");
  return `${Math.floor(value / 100)}.${String(value % 100).padStart(2, "0")}`;
}

export function normalizedProviderAmount(value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  try {
    return decimalToMinorUnits(String(value));
  } catch {
    return null;
  }
}
