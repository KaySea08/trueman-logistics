import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "../app.module";

async function bootstrap() {
  process.env.PAYMENT_WORKER_ENABLED = "true";
  process.env.NOTIFICATION_WORKER_ENABLED = "true";
  const app = await NestFactory.createApplicationContext(AppModule);
  app.enableShutdownHooks();
}

void bootstrap().catch((error: unknown) => {
  const reason = error instanceof Error ? error.name : "UnknownError";
  process.stderr.write(`Payment and notification worker failed to start: ${reason}\n`);
  process.exitCode = 1;
});
