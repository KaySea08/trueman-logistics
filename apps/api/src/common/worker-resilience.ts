const SAFE_META_KEYS = ["modelName", "table", "column", "constraint", "field_name"] as const;

/** Sanitized one-line description of a failure: never includes the message, query text or connection details. */
export function describeWorkerError(error: unknown): string {
  if (!error || typeof error !== "object") return "UnknownError";
  const candidate = error as { name?: unknown; code?: unknown; meta?: unknown };
  const parts = [typeof candidate.name === "string" ? candidate.name : "UnknownError"];
  if (typeof candidate.code === "string" && /^[A-Za-z0-9_]{1,16}$/.test(candidate.code)) parts.push(`code=${candidate.code}`);
  if (candidate.meta && typeof candidate.meta === "object") {
    const meta = candidate.meta as Record<string, unknown>;
    for (const key of SAFE_META_KEYS) {
      const value = meta[key];
      if (typeof value === "string" && /^[\w."-]{1,96}$/.test(value)) parts.push(`${key}=${value}`);
    }
  }
  return parts.join(" ");
}

export interface BackoffOptions {
  baseMs: number;
  maxMs?: number;
  random?: () => number;
}

/** Bounded exponential backoff with jitter. Call failure() after an error and success() after a clean poll. */
export class PollBackoff {
  private failures = 0;
  private readonly maxMs: number;
  private readonly random: () => number;

  constructor(private readonly options: BackoffOptions) {
    this.maxMs = options.maxMs ?? 60_000;
    this.random = options.random ?? Math.random;
  }

  get consecutiveFailures() {
    return this.failures;
  }

  success() {
    const recovered = this.failures > 0;
    this.failures = 0;
    return recovered;
  }

  failure() {
    this.failures += 1;
    const exponential = Math.min(this.maxMs, this.options.baseMs * 2 ** Math.min(this.failures, 20));
    const jitter = 0.5 + this.random() * 0.5;
    return Math.max(this.options.baseMs, Math.min(this.maxMs, Math.round(exponential * jitter)));
  }

  /** Log the first failure and then only at power-of-two counts, so a persistent fault cannot flood logs. */
  shouldLog() {
    return (this.failures & (this.failures - 1)) === 0;
  }
}

export interface MigrationProbe {
  unfinishedMigrations: string[];
  missingTables: string[];
}

export const REQUIRED_TABLES = ["PaymentWebhookEvent", "NotificationDelivery", "QuoteOutboxEvent"] as const;

type QueryRaw = <T>(query: TemplateStringsArray, ...values: unknown[]) => Promise<T>;

export async function probeDatabase(client: { $queryRaw: QueryRaw }): Promise<MigrationProbe> {
  const unfinished = await client.$queryRaw<{ migration_name: string }[]>`
    SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NULL AND rolled_back_at IS NULL`;
  const missingTables: string[] = [];
  for (const table of REQUIRED_TABLES) {
    const rows = await client.$queryRaw<{ present: boolean }[]>`SELECT to_regclass(${`public."${table}"`}) IS NOT NULL AS present`;
    if (!rows[0]?.present) missingTables.push(table);
  }
  return { unfinishedMigrations: unfinished.map((row) => row.migration_name), missingTables };
}

export class DatabaseNotReadyError extends Error {
  constructor(public readonly probe: MigrationProbe) {
    super(
      `Database is not ready: unfinished migrations=[${probe.unfinishedMigrations.join(", ")}] missing tables=[${probe.missingTables.join(", ")}]. Run "prisma migrate deploy" before starting workers.`,
    );
    this.name = "DatabaseNotReadyError";
  }
}

export class DatabaseUnavailableError extends Error {
  constructor(reason: string) {
    super(`Database readiness check failed (${reason}). Ensure the database is reachable and "prisma migrate deploy" has completed before starting workers.`);
    this.name = "DatabaseUnavailableError";
  }
}

/** Waits (bounded) until migrations are applied; throws DatabaseNotReadyError otherwise. */
export async function waitForDatabaseReady(
  client: { $queryRaw: QueryRaw },
  options: { timeoutMs?: number; intervalMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
) {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const intervalMs = options.intervalMs ?? 3_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const deadline = now() + timeoutMs;
  for (;;) {
    let probe: MigrationProbe | undefined;
    let lastError: unknown;
    try {
      probe = await probeDatabase(client);
      if (!probe.unfinishedMigrations.length && !probe.missingTables.length) return;
    } catch (error) {
      lastError = error;
    }
    if (now() >= deadline) {
      if (probe) throw new DatabaseNotReadyError(probe);
      throw new DatabaseUnavailableError(describeWorkerError(lastError));
    }
    await sleep(intervalMs);
  }
}
