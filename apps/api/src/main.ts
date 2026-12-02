import "reflect-metadata";
import { ValidationPipe } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import cookieParser = require("cookie-parser");
import helmet from "helmet";
import { AppModule } from "./app.module";
function assertProductionConfig() {
  if (process.env.NODE_ENV !== "production") return;
  const missing = ["DATABASE_URL", "REDIS_URL", "WEB_ORIGIN", "AUTH_PEPPER", "MFA_ENCRYPTION_KEY"].filter((k) => !process.env[k]);
  const weak = [
    (process.env.AUTH_PEPPER ?? "").length < 32 && "AUTH_PEPPER (min 32 chars)",
    !/^[0-9a-f]{64}$/i.test(process.env.MFA_ENCRYPTION_KEY ?? "") && "MFA_ENCRYPTION_KEY (64 hex chars)",
    /change_this|localhost/.test(`${process.env.DATABASE_URL ?? ""}${process.env.REDIS_URL ?? ""}`) && "DATABASE_URL/REDIS_URL (default credentials or localhost)",
    /localhost|127\.0\.0\.1|^http:/.test(process.env.WEB_ORIGIN ?? "") && "WEB_ORIGIN (must be https and not localhost)",
  ].filter(Boolean);
  if (missing.length || weak.length)
    throw new Error(`Refusing to start in production. Missing: [${missing.join(", ")}]. Invalid: [${weak.join(", ")}].`);
}
async function bootstrap() {
  assertProductionConfig();
  const app = await NestFactory.create(AppModule, { bodyParser: true, rawBody: true });
  const origins = (process.env.WEB_ORIGIN ?? "http://localhost:5173")
    .split(",")
    .map((x) => x.trim());
  app.enableCors({
    origin: origins,
    credentials: true,
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE"],
    allowedHeaders: ["Content-Type", "X-Request-ID", "Idempotency-Key"],
  });
  app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
  app.use(cookieParser());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.setGlobalPrefix("api/v1");
  app.enableShutdownHooks();
  await app.listen(Number(process.env.PORT ?? 3000), "0.0.0.0");
}
void bootstrap();
