import assert from "node:assert/strict";
import test from "node:test";
import { assertProductionConfig } from "./production-config";

const valid = {
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://app:s3cretvalue@db.internal:5432/app",
  REDIS_URL: "redis://:s3cretvalue@cache.internal:6379",
  AUTH_PEPPER: "p".repeat(40),
  MFA_ENCRYPTION_KEY: "ab".repeat(32),
  WEB_ORIGIN: "https://staging.example.com",
  WEB_PUBLIC_URL: "https://staging.example.com",
};

function withEnv(env: Record<string, string | undefined>, run: () => void) {
  const saved = { ...process.env };
  for (const key of Object.keys(valid)) delete process.env[key];
  Object.assign(process.env, env);
  try { run(); } finally { process.env = saved; }
}

test("production config accepts a complete, non-local configuration for API and workers", () => {
  withEnv(valid, () => assertProductionConfig());
  withEnv({ ...valid, WEB_ORIGIN: undefined }, () => assertProductionConfig({ web: false }));
});

test("production config rejects local defaults, weak secrets and non-https origins", () => {
  for (const override of [
    { DATABASE_URL: "postgresql://u:change_this_local_password@db:5432/app" },
    { REDIS_URL: "redis://localhost:6379" },
    { AUTH_PEPPER: "short" },
    { MFA_ENCRYPTION_KEY: "not-hex" },
    { WEB_ORIGIN: "http://staging.example.com" },
    { WEB_ORIGIN: "https://localhost" },
    { WEB_PUBLIC_URL: "http://staging.example.com" },
    { WEB_PUBLIC_URL: undefined },
  ]) withEnv({ ...valid, ...override }, () => assert.throws(() => assertProductionConfig(), /Refusing to start in production/));
  withEnv({ ...valid, WEB_PUBLIC_URL: undefined }, () => assert.throws(() => assertProductionConfig({ web: false }), /WEB_PUBLIC_URL/));
});

test("production config is skipped outside production", () => {
  withEnv({ NODE_ENV: "development" }, () => assertProductionConfig());
});
