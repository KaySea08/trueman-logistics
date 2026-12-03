import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "../app.module";
import { PrismaClient } from "@prisma/client";
import { assertProductionConfig, ProductionConfigError } from "../common/production-config";
import { DatabaseNotReadyError, DatabaseUnavailableError, waitForDatabaseReady } from "../common/worker-resilience";

async function bootstrap() {
  assertProductionConfig({ web: false });
  process.env.PAYMENT_WORKER_ENABLED = "true";
  process.env.NOTIFICATION_WORKER_ENABLED = "true";
  const probe = new PrismaClient();
  try {
    await waitForDatabaseReady(probe, { timeoutMs: Number(process.env.WORKER_DB_READY_TIMEOUT_MS ?? 120_000) });
  } finally {
    await probe.$disconnect();
  }
  const app = await NestFactory.createApplicationContext(AppModule);
  app.enableShutdownHooks();
}

void bootstrap().catch((error: unknown) => {
  const reason = error instanceof ProductionConfigError || error instanceof DatabaseNotReadyError || error instanceof DatabaseUnavailableError ? error.message : error instanceof Error ? error.name : "UnknownError";
  process.stderr.write(`Payment and notification worker failed to start: ${reason}\n`);
  process.exitCode = 1;
});
