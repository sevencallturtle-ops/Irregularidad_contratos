import { PGlite } from "@electric-sql/pglite";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import type { SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { secopContracts, secopModifications } from "../../src/db/schema";
import { riskRules } from "../../src/services/risk-engine/rules";

const { connectDatabase } = vi.hoisted(() => ({ connectDatabase: vi.fn() }));
vi.mock("../../src/db/client.ts", () => ({ connectDatabase }));

const originalArgv = process.argv;
afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = undefined;
  vi.restoreAllMocks();
  vi.resetModules();
});

it("measures the repeated-signal queries read-only in A, B, B, A order without exposing contract content", async () => {
  const client = new PGlite();
  try {
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: "drizzle" });
    const ids = Array.from({ length: 21 }, (_, index) => "SECRET-" + String(index).padStart(2, "0"));
    await db.insert(secopContracts).values(ids.map((id) => ({
      id, entityCode: "ENTITY", department: "Atlántico", signedAt: "2026-01-12 00:00:00", sourceUrl: "https://example.invalid",
    })));
    await db.insert(secopModifications).values(ids.flatMap((contractId) => [1, 2, 3].map((number) => ({
      id: contractId + "-" + number, contractId, kind: riskRules.modifications.kind,
    }))));

    const statements: string[] = [];
    const explained: string[] = [];
    const dialect = new PgDialect();
    const execute = (statement: SQL) => {
      const text = dialect.sqlToQuery(statement).sql;
      statements.push(text);
      return db.execute(statement);
    };
    connectDatabase.mockReturnValue({
      execute,
      batch: async (queries: PromiseLike<unknown>[]) => {
        const results: unknown[] = [];
        for (const query of queries) results.push(await query);
        return results;
      },
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    process.argv = [...originalArgv.slice(0, 2), "--risks"];

    await import("../../scripts/measure-coverage-query.ts");

    expect(process.exitCode).toBeUndefined();
    expect(statements[0]).toBe("set transaction read only");
    expect(statements[1]).toBe("set local statement_timeout = '5s'");
    explained.push(...statements.slice(2));
    expect(explained).toHaveLength(4);
    expect(explained.every((text) => text.startsWith("explain (analyze, buffers"))).toBe(true);
    // A, B, B, A: la variante anterior envuelve las muestras de la acotada.
    expect(explained[0]).toBe(explained[3]);
    expect(explained[1]).toBe(explained[2]);
    expect(explained[0]).not.toBe(explained[1]);
    expect(explained[0]).toContain("json_agg(m.id order by m.id)");
    expect(explained[1]).toContain("top_repeated");

    expect(log).toHaveBeenCalledTimes(1);
    const output = String(log.mock.calls[0][0]);
    const parsed = JSON.parse(output) as Record<string, Record<string, number>[]>;
    expect(Object.keys(parsed).sort()).toEqual(["acotada", "anterior"]);
    for (const samples of Object.values(parsed)) {
      expect(samples).toHaveLength(2);
      for (const sample of samples) {
        expect(Object.keys(sample).sort()).toEqual(["bloquesCache", "bloquesLeidos", "bloquesTemporalesEscritos", "ms"]);
        expect(Object.values(sample).every((value) => typeof value === "number")).toBe(true);
      }
    }
    expect(output).not.toContain("SECRET");

    // Las consultas capturadas (sin el prefijo explain) deben devolver las mismas 20 filas, en el mismo orden.
    const run = async (text: string) => {
      const { rows } = await db.execute(sql.raw(text.replace(/^explain \([^)]*\) /, "")));
      return rows.map((row) => Object.values(row));
    };
    const before = await run(explained[0]);
    const current = await run(explained[1]);
    expect(before).toHaveLength(20);
    expect(current).toEqual(before);
    expect(before.every((row) => row[3] === 21 || row[3] === "21")).toBe(true);
    expect(before.map((row) => row[0])).toEqual(ids.slice(0, 20));
  } finally {
    await client.close();
  }
}, 30_000);
