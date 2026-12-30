import { describe, expect, test } from "bun:test";
import { SupaStore } from "../src/canal/store";

const dbUrl = (process.env.CANAL_TEST_DATABASE_URL ?? "").trim();

class StoreLento extends SupaStore {
  lenta(segundos: number) {
    return this.lectura(
      (sql) => sql`select pg_sleep(${segundos})`,
      "prueba_lenta",
    );
  }
}

class StoreConFalloTransitorio extends SupaStore {
  intentos = 0;
  protected override async conTiempo<T>(
    fn: (sql: never) => Promise<T>,
  ): Promise<T> {
    this.intentos += 1;
    if (this.intentos === 1) {
      const err = new Error("Connection terminated unexpectedly") as Error & {
        code?: string;
      };
      err.code = "ECONNRESET";
      throw err;
    }
    return super.conTiempo(fn as never);
  }
}

describe.skipIf(!dbUrl)(
  "canal Supabase: pool, timeout con reintento y conexion descartada",
  () => {
    test("una consulta lenta no bloquea las demas del mismo worker", async () => {
      const store = new StoreLento(dbUrl);
      const lenta = store
        .lenta(2.5)
        .then(() => ({ ok: true }))
        .catch((err) => ({ ok: false, err }));
      await new Promise((resolve) => setTimeout(resolve, 150));
      const t0 = Date.now();
      const agentes = await store.listarAgentes();
      const ms = Date.now() - t0;
      expect(agentes.length).toBeGreaterThan(0);
      expect(ms).toBeLessThan(1500);
      expect((await lenta).ok).toBe(true);
      await store.descartarConexion();
    }, 20_000);

    test("consulta mayor al statement_timeout reintenta una vez y corta con 57014", async () => {
      const store = new StoreLento(dbUrl);
      const t0 = Date.now();
      let code = "";
      try {
        await store.lenta(9);
      } catch (err) {
        code = String((err as { code?: unknown }).code ?? "");
      }
      const ms = Date.now() - t0;
      expect(code).toBe("57014");
      expect(ms).toBeGreaterThanOrEqual(5_000);
      expect(ms).toBeLessThan(19_000);
      await store.descartarConexion();
    }, 25_000);

    test("reintento interno una sola vez en error transitorio de lectura", async () => {
      const store = new StoreConFalloTransitorio(dbUrl);
      const agentes = await store.listarAgentes();
      expect(agentes.length).toBeGreaterThan(0);
      expect(store.intentos).toBe(2);
      await store.descartarConexion();
    }, 15_000);
  },
);
