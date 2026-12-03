import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  DatabaseNotReadyError,
  DatabaseUnavailableError,
  describeWorkerError,
  PollBackoff,
  probeDatabase,
  REQUIRED_TABLES,
  waitForDatabaseReady,
} from "./worker-resilience";

test("describeWorkerError exposes Prisma code and table but never the message", () => {
  const error = Object.assign(new Error("postgresql://user:secret@db/app failed"), {
    name: "PrismaClientKnownRequestError",
    code: "P2021",
    meta: { modelName: "PaymentWebhookEvent", table: "public.PaymentWebhookEvent", query: "SELECT secret" },
  });
  const text = describeWorkerError(error);
  assert.equal(text, "PrismaClientKnownRequestError code=P2021 modelName=PaymentWebhookEvent table=public.PaymentWebhookEvent");
  assert.ok(!text.includes("secret"));
});

test("PollBackoff grows exponentially, is capped, and resets on success", () => {
  const backoff = new PollBackoff({ baseMs: 1000, maxMs: 30_000, random: () => 1 });
  const delays = Array.from({ length: 8 }, () => backoff.failure());
  assert.deepEqual(delays.slice(0, 4), [2000, 4000, 8000, 16000]);
  assert.ok(delays.every((delay) => delay <= 30_000));
  assert.equal(delays[7], 30_000);
  assert.equal(backoff.success(), true);
  assert.equal(backoff.consecutiveFailures, 0);
  assert.equal(backoff.failure(), 2000);
});

test("PollBackoff never retries faster than the base poll interval and logs sparsely", () => {
  const backoff = new PollBackoff({ baseMs: 1000, random: () => 0 });
  assert.ok(backoff.failure() >= 1000);
  const logged: number[] = [];
  for (let i = 2; i <= 64; i += 1) {
    backoff.failure();
    if (backoff.shouldLog()) logged.push(backoff.consecutiveFailures);
  }
  assert.deepEqual(logged, [2, 4, 8, 16, 32, 64]);
});

function fakeClient(state: { unfinished: string[]; tables: Set<string> }) {
  return {
    $queryRaw: (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join("").includes("_prisma_migrations")) return state.unfinished.map((migration_name) => ({ migration_name }));
      const table = String(values[0]).replace(/^public\."|"$/g, "");
      return [{ present: state.tables.has(table) }];
    }) as never,
  };
}

test("probeDatabase reports unfinished migrations and missing tables", async () => {
  const probe = await probeDatabase(fakeClient({ unfinished: ["202611210001_phase7"], tables: new Set(["QuoteOutboxEvent"]) }));
  assert.deepEqual(probe.unfinishedMigrations, ["202611210001_phase7"]);
  assert.deepEqual(probe.missingTables, ["PaymentWebhookEvent", "NotificationDelivery"]);
});

test("waitForDatabaseReady fails with DatabaseNotReadyError once the deadline passes", async () => {
  let clock = 0;
  await assert.rejects(
    waitForDatabaseReady(fakeClient({ unfinished: ["bad"], tables: new Set() }), {
      timeoutMs: 10_000,
      intervalMs: 5_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    }),
    DatabaseNotReadyError,
  );
});

test("waitForDatabaseReady returns once migrations are applied", async () => {
  const state = { unfinished: ["pending"], tables: new Set<string>(REQUIRED_TABLES) };
  await waitForDatabaseReady(fakeClient(state), {
    timeoutMs: 10_000,
    intervalMs: 1,
    sleep: async () => {
      state.unfinished = [];
    },
  });
});

test("every Prisma migration is a BOM-free migration.sql in sorted order", () => {
  const root = join(__dirname, "..", "..", "prisma", "migrations");
  const folders = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  assert.ok(folders.length > 0);
  assert.deepEqual(folders, [...folders].sort());
  for (const folder of folders) {
    const file = join(root, folder, "migration.sql");
    assert.ok(existsSync(file), `${folder} is missing migration.sql`);
    const head = readFileSync(file).subarray(0, 3);
    assert.notDeepEqual([...head], [0xef, 0xbb, 0xbf], `${folder}/migration.sql starts with a UTF-8 BOM, which makes PostgreSQL reject it (42601)`);
  }
});

test("waitForDatabaseReady reports an unreachable or un-migrated database with a safe message", async () => {
  let clock = 0;
  const failing = { $queryRaw: (async () => { throw Object.assign(new Error("relation _prisma_migrations does not exist at postgresql://u:secret@h/db"), { name: "PrismaClientKnownRequestError", code: "P2010" }); }) as never };
  await assert.rejects(
    waitForDatabaseReady(failing, { timeoutMs: 2_000, intervalMs: 1_000, now: () => clock, sleep: async (ms) => { clock += ms; } }),
    (error: Error) => error instanceof DatabaseUnavailableError && error.message.includes("code=P2010") && !error.message.includes("secret"),
  );
});