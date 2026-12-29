import { expect, test } from "bun:test";
import { filaDoc } from "../src/canal/store.ts";

test("filaDoc normaliza timestamptz Date a ISO para ordenar y filtrar", () => {
  const doc = filaDoc({
    id: "c-1",
    de: "a",
    para: "b",
    tarea: "x",
    estado: "pendiente",
    creada: new Date("2026-12-29T18:47:35.509Z"),
    terminada: new Date("2026-12-29T19:00:00.000Z"),
    archivada_en: null,
  });
  expect(doc.creada).toBe("2026-12-29T18:47:35.509Z");
  expect(doc.terminada).toBe("2026-12-29T19:00:00.000Z");
  expect(doc.archivada_en).toBeNull();
  const orden = [
    filaDoc({ creada: new Date("2026-12-24T06:00:00.000Z") }),
    filaDoc({ creada: new Date("2026-12-29T18:00:00.000Z") }),
  ].sort((a, b) => b.creada.localeCompare(a.creada));
  expect(orden[0].creada).toBe("2026-12-29T18:00:00.000Z");
});
