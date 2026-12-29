import type { DocTarea, FiltrosTareas } from "./store.ts";
import { esFaseV2 } from "./v2.ts";

const FASES_CERRADAS = new Set([
  "listo",
  "error",
  "terminada",
  "verificada",
  "papelera",
]);

export function faseDeDoc(doc: DocTarea): string {
  return esFaseV2(doc.fase) ? doc.fase : doc.estado;
}

export function estaActiva(doc: DocTarea): boolean {
  return !FASES_CERRADAS.has(faseDeDoc(doc)) && doc.archivada !== true;
}

export function cursorDe(doc: DocTarea): string {
  return `${doc.creada}|${doc.id}`;
}

function compararDesc(a: DocTarea, b: DocTarea): number {
  const porFecha = String(b.creada ?? "").localeCompare(String(a.creada ?? ""));
  return porFecha !== 0 ? porFecha : String(b.id ?? "").localeCompare(String(a.id ?? ""));
}

export function filtrarTareas(
  docs: DocTarea[],
  filtros: FiltrosTareas,
  ahora = Date.now(),
): DocTarea[] {
  const asunto = filtros.asunto?.trim().toLowerCase();
  const q = filtros.q?.trim().toLowerCase();
  const [cursorCreada, cursorId] = filtros.cursor
    ? filtros.cursor.split("|", 2)
    : ["", ""];
  const out = docs.filter((doc) => {
    const fase = faseDeDoc(doc);
    if (filtros.para && doc.para !== filtros.para) return false;
    if (filtros.de && doc.de !== filtros.de) return false;
    if (filtros.fase && fase !== filtros.fase) return false;
    if (
      asunto &&
      !(doc.asunto ?? "").toLowerCase().includes(asunto)
    )
      return false;
    if (q) {
      const texto = `${doc.asunto ?? ""} ${doc.tarea ?? ""} ${doc.resumen ?? ""} ${doc.id}`.toLowerCase();
      if (!texto.includes(q)) return false;
    }
    if (filtros.desde && String(doc.creada ?? "") < filtros.desde)
      return false;
    if (filtros.hasta && String(doc.creada ?? "") > filtros.hasta)
      return false;
    if (filtros.prioridad) {
      if ((doc.prioridad ?? "normal") !== filtros.prioridad) return false;
    }
    if (filtros.venceDesde && (!doc.vence || doc.vence < filtros.venceDesde))
      return false;
    if (filtros.venceHasta && (!doc.vence || doc.vence > filtros.venceHasta))
      return false;
    if (filtros.vencidas) {
      if (!estaActiva(doc)) return false;
      const vence = doc.vence ? Date.parse(doc.vence) : NaN;
      if (!Number.isFinite(vence) || vence >= ahora) return false;
    }
    if (filtros.cursor) {
      const creada = String(doc.creada ?? "");
      if (
        creada > cursorCreada ||
        (creada === cursorCreada && String(doc.id) >= cursorId)
      )
        return false;
    }
    return true;
  });
  out.sort(compararDesc);
  const limit = Math.max(1, Math.min(200, filtros.limit ?? 50));
  return out.slice(0, limit);
}
