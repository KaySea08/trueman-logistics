import "reflect-metadata";
import { ValidationPipe } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import cookieParser = require("cookie-parser");
import helmet from "helmet";
import { AppModule } from "./app.module";
import { assertProductionConfig } from "./common/production-config";
async function bootstrap() {
  assertProductionConfig();
  const app = await NestFactory.create(AppModule, { bodyParser: true, rawBody: true });
  // Number of trusted reverse-proxy hops so req.ip (rate limiting, audit) is the real client address.
  const trustedProxyHops = Number(process.env.TRUST_PROXY_HOPS ?? 0);
  if (trustedProxyHops > 0) app.getHttpAdapter().getInstance().set("trust proxy", trustedProxyHops);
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
  await app.listen(Number(process.env.PORT ?? 3000), process.env.HOST ?? "0.0.0.0");
}
void bootstrap();
