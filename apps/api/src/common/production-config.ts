const REQUIRED = ["DATABASE_URL", "REDIS_URL", "AUTH_PEPPER", "MFA_ENCRYPTION_KEY", "WEB_PUBLIC_URL"];
const WEB_REQUIRED = ["WEB_ORIGIN"];

// Messages list variable names only, never values, so they are safe to print.
export class ProductionConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProductionConfigError";
  }
}

// Fails closed in production so a mis-set environment never starts with weak or local defaults.
export function assertProductionConfig(options: { web: boolean } = { web: true }) {
  if (process.env.NODE_ENV !== "production") return;
  const env = process.env;
  const missing = [...REQUIRED, ...(options.web ? WEB_REQUIRED : [])].filter((key) => !env[key]?.trim());
  const connections = `${env.DATABASE_URL ?? ""} ${env.REDIS_URL ?? ""}`;
  const invalid = [
    (env.AUTH_PEPPER ?? "").length < 32 && "AUTH_PEPPER (min 32 chars)",
    !/^[0-9a-f]{64}$/i.test(env.MFA_ENCRYPTION_KEY ?? "") && "MFA_ENCRYPTION_KEY (64 hex chars)",
    /change_this|localhost|127\.0\.0\.1/.test(connections) && "DATABASE_URL/REDIS_URL (default credentials or localhost)",
    !/^https:\/\/[^/\s]+\/?$/.test(env.WEB_PUBLIC_URL ?? "") && "WEB_PUBLIC_URL (must be https and not localhost)",
    /localhost|127\.0\.0\.1/.test(env.WEB_PUBLIC_URL ?? "") && "WEB_PUBLIC_URL (must not be localhost)",
    options.web && (env.WEB_ORIGIN ?? "").split(",").some((origin) => !/^https:\/\/[^/\s]+$/.test(origin.trim()) || /localhost|127\.0\.0\.1/.test(origin)) && "WEB_ORIGIN (https origins only, no path, no localhost)",
  ].filter(Boolean);
  if (missing.length || invalid.length)
    throw new ProductionConfigError(`Refusing to start in production. Missing: [${missing.join(", ")}]. Invalid: [${invalid.join(", ")}].`);
}
