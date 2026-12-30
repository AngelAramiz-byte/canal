import postgres from "postgres";
import { entornoCanal } from "./env.ts";
import { filtrarTareas } from "./filtro-tareas.ts";
import {
  errorTimeoutConsulta,
  esErrorDuplicado,
  esErrorTransitorio,
} from "./errores.ts";
import type { FirmaVerificada } from "./extensiones.ts";
import {
  esFaseV2,
  type AdjuntoEntrada,
  type CcNorm,
  type FaseV2,
  type Prioridad,
  type Revision,
} from "./v2.ts";

/**
 * PadrÃƒÆ’Ã‚Â³n + bandeja del canal. Dos motores, misma forma:
 * - archivos (local/dev): `canal-agentes.json` + `<id>.tarea/.en_proceso/.resultado.json`
 * - Supabase Postgres (Render): tablas `canal_agentes` / `canal_tareas`
 *   (ver `recursos/sql-para-dueno/03_canal.sql`).
 * El motor se elige solo: con `CANAL_DATABASE_URL` va a Supa, sin ella a disco.
 */

export type Agente = {
  id: string;
  nombre: string;
  descripcion?: string;
  clavePublica?: string;
  tokenHash: string;
  creada: string;
};

/** Recipiente age (`age1...`, X25519): lo ÃƒÆ’Ã‚Âºnico que viaja al server. */
export const AGE_RE = /^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/;

export type Fase =
  | "pendiente"
  | "en_proceso"
  | "listo"
  | "revision"
  | "fix"
  | "verificada"
  | "terminada"
  | "error"
  | "papelera";

export type DocTarea = {
  id: string;
  de: string;
  para: string;
  tarea: string;
  dir?: string;
  sesion?: string;
  destino?: string;
  ext?: string;
  firma?: FirmaVerificada;
  firmaResultado?: FirmaVerificada;
  adjuntos?: AdjuntoEntrada[];
  creada: string;
  estado: string;
  canal: "v1" | "v2";
  resumen?: string;
  por?: string;
  terminada?: string;
  // Formato A2A v2 (aditivo; tareas legacy quedan con estos campos ausentes).
  asunto?: string;
  relacionado_con?: string | null;
  prioridad?: Prioridad;
  vence?: string | null;
  secreto?: string;
  cc?: CcNorm[];
  fase?: FaseV2;
  turno?: string | null;
  turno_ext?: string | null;
  ronda?: number;
  verificado_por?: string | null;
  verificada_en?: string | null;
  archivada?: boolean;
  archivada_en?: string | null;
  idempotency_key?: string | null;
};

export type FiltrosTareas = {
  para?: string;
  de?: string;
  fase?: string;
  asunto?: string;
  desde?: string;
  hasta?: string;
  prioridad?: Prioridad;
  venceDesde?: string;
  venceHasta?: string;
  vencidas?: boolean;
  q?: string;
  cursor?: string;
  limit?: number;
};

export type ActividadRol = {
  agente: Agente;
  ultima_actividad: string | null;
  ultima_fase: string | null;
};

export type NodoTelarana = {
  id: string;
  nombre: string;
  descripcion?: string;
  clavePublica?: string;
};
export type AristaTelarana = {
  id: string;
  de: string;
  para: string;
  estado: Fase;
  ts: string;
};

export interface CanalStore {
  registrar(a: Agente): Promise<void>;
  porId(id: string): Promise<Agente | null>;
  porNombre(nombre: string): Promise<Agente | null>;
  porTokenHash(h: string): Promise<Agente | null>;
  rotarToken(id: string, tokenHash: string): Promise<boolean>;
  listarAgentes(): Promise<Agente[]>;
  crearTarea(doc: DocTarea): Promise<boolean>;
  leerTarea(id: string): Promise<{ doc: DocTarea; fase: Fase } | null>;
  mias(
    agenteId: string,
    nombre: string,
    historial?: boolean,
  ): Promise<DocTarea[]>;
  porIdempotencia(
    de: string,
    clave: string,
  ): Promise<{ id: string; estado: string } | null>;
  guardarTarea(doc: DocTarea): Promise<boolean>;
  restaurarTarea(doc: DocTarea): Promise<boolean>;
  revisiones(tareaId: string): Promise<Revision[]>;
  revisionPorIdempotencia(
    por: string,
    clave: string,
  ): Promise<{ tareaId: string; rev: Revision } | null>;
  agregarRevision(tareaId: string, rev: Revision): Promise<boolean>;
  listarTareas(
    agente: { id: string; nombre: string },
    filtros: FiltrosTareas,
  ): Promise<DocTarea[]>;
  rolesActividad(): Promise<ActividadRol[]>;
  cerrarTarea(
    id: string,
    res: {
      estado: "listo" | "error";
      resumen: string;
      sesion: string | null;
      por: string;
      firmaResultado?: FirmaVerificada | null;
    },
  ): Promise<"ok" | "ya" | "no">;
  archivarTarea(
    id: string,
    por: string,
    motivo: string | null,
  ): Promise<"ok" | "no" | "ajeno" | "ya">;
  purgar(corteIso: string): Promise<number>;
  papelera(agenteId: string, nombre: string): Promise<DocTarea[]>;
  pendientesViejas(
    horas: number,
  ): Promise<{ para: string; nombre: string; total: number; ids: string[] }[]>;
  telarana(): Promise<{
    nodos: NodoTelarana[];
    aristas: AristaTelarana[];
    pendientes?: AristaTelarana[];
  }>;
  descartarConexion?(): Promise<void>;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Motor Supabase Postgres (Render). ConexiÃƒÆ’Ã‚Â³n perezosa: no toca la BD al arrancar. */
function parseJsonCampo(v: unknown): unknown {
  if (typeof v === "string") {
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }
  return v;
}

function isoDe(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return typeof v === "string" ? v : String(v ?? "");
}

export function filaDoc(r: Record<string, unknown>): DocTarea {
  const doc: Record<string, unknown> = {
    ...r,
    canal: r.canal === "v2" ? "v2" : "v1",
  };
  if ("firma_resultado" in doc) {
    doc.firmaResultado = parseJsonCampo(doc.firma_resultado);
    delete doc.firma_resultado;
  }
  for (const k of ["firma", "firmaResultado", "adjuntos", "cc"]) {
    if (doc[k] !== undefined && doc[k] !== null)
      doc[k] = parseJsonCampo(doc[k]);
  }
  // timestamptz llega como Date: normalizar a ISO para ordenar/filtrar como texto.
  for (const k of ["creada", "terminada", "archivada_en", "verificada_en", "vence"]) {
    if (doc[k] instanceof Date) doc[k] = isoDe(doc[k]);
  }
  return doc as unknown as DocTarea;
}

type Sql = ReturnType<typeof postgres>;

export class SupaStore implements CanalStore {
  private db: Sql | null = null;
  private queryTimeoutMs = 7500;
  private statementTimeoutMs = 7000;
  constructor(private url: string) {}
  private con() {
    if (!this.db) {
      // Pool pequeno sobre transaction pooler (6543): una consulta lenta no
      // bloquea las demas del mismo worker.
      const env = entornoCanal();
      const rawMax = Number(env.CANAL_DB_MAX ?? "3");
      const max = Number.isFinite(rawMax)
        ? Math.max(2, Math.min(4, Math.floor(rawMax)))
        : 3;
      const rawTimeout = Number(env.CANAL_DB_QUERY_TIMEOUT_MS ?? "7000");
      const statementTimeout = Number.isFinite(rawTimeout)
        ? Math.max(5000, Math.min(8000, Math.floor(rawTimeout)))
        : 7000;
      this.statementTimeoutMs = statementTimeout;
      this.queryTimeoutMs = statementTimeout + 500;
      this.db = postgres(this.url, {
        max,
        idle_timeout: 15,
        max_lifetime: 600,
        connect_timeout: 5,
        prepare: false,
        connection: {
          statement_timeout: statementTimeout,
          lock_timeout: 3000,
        },
      });
    }
    return this.db;
  }
  async descartarConexion() {
    const db = this.db;
    this.db = null;
    if (!db) return;
    try {
      await Promise.race([
        db.end({ timeout: 1 }).catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 1200)),
      ]);
    } catch {}
  }
  protected async conTiempo<T>(fn: (sql: Sql) => Promise<T>): Promise<T> {
    const sql = this.con();
    const ms = this.queryTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(errorTimeoutConsulta(ms)), ms);
    });
    try {
      // El pooler de Supabase ignora el statement_timeout del rol/startup:
      // SET LOCAL dentro de la transaccion garantiza el limite por consulta.
      const trabajo = sql.begin(async (tx) => {
        await tx.unsafe(
          `set local statement_timeout = '${this.statementTimeoutMs}ms'`,
        );
        await tx.unsafe("set local lock_timeout = '3000ms'");
        return await fn(tx as unknown as Sql);
      }) as Promise<T>;
      return await Promise.race([trabajo, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  protected async lectura<T>(
    fn: (sql: Sql) => Promise<T>,
    etapa: string,
  ): Promise<T> {
    try {
      return await this.conTiempo(fn);
    } catch (err) {
      if (!esErrorTransitorio(err)) throw err;
      const e = err as { code?: unknown; message?: unknown };
      console.error(
        JSON.stringify({
          canal: "reintento_lectura",
          etapa,
          code: e?.code ? String(e.code) : null,
          mensaje: String(e?.message ?? err ?? "").slice(0, 200),
        }),
      );
      await this.descartarConexion();
      return await this.conTiempo(fn);
    }
  }
  async porId(id: string) {
    if (!UUID_RE.test(id)) return null;
    return this.porIdUuid(id);
  }
  async registrar(a: Agente) {
    await this.conTiempo(
      (sql) =>
        sql`insert into canal_agentes (id, nombre, descripcion, clave_publica, token_hash, creada)
      values (${a.id}, ${a.nombre}, ${a.descripcion ?? null}, ${a.clavePublica ?? null}, ${a.tokenHash}, ${a.creada})`,
    );
  }
  async porIdUuid(id: string) {
    return this.lectura(async (sql) => {
      const rows =
        await sql`select id, nombre, descripcion, clave_publica as "clavePublica", token_hash as "tokenHash", creada
      from canal_agentes where id = ${id} limit 1`;
      return (rows[0] as Agente | undefined) ?? null;
    }, "porIdUuid");
  }
  async porNombre(nombre: string) {
    return this.lectura(async (sql) => {
      const rows =
        await sql`select id, nombre, descripcion, clave_publica as "clavePublica", token_hash as "tokenHash", creada
      from canal_agentes where nombre = ${nombre} limit 1`;
      return (rows[0] as Agente | undefined) ?? null;
    }, "porNombre");
  }
  async porTokenHash(h: string) {
    return this.lectura(async (sql) => {
      const rows =
        await sql`select id, nombre, descripcion, clave_publica as "clavePublica", token_hash as "tokenHash", creada
      from canal_agentes where token_hash = ${h} limit 1`;
      return (rows[0] as Agente | undefined) ?? null;
    }, "porTokenHash");
  }
  async rotarToken(id: string, tokenHash: string) {
    const rows = await this.conTiempo(
      (sql) =>
        sql`update canal_agentes set token_hash = ${tokenHash} where id = ${id} returning id`,
    );
    return rows.length > 0;
  }
  async listarAgentes() {
    return this.lectura(async (sql) => {
      const rows =
        await sql`select id, nombre, descripcion, clave_publica as "clavePublica", token_hash as "tokenHash", creada
      from canal_agentes order by creada asc limit 200`;
      return rows as unknown as Agente[];
    }, "listarAgentes");
  }
  async crearTarea(doc: DocTarea) {
    try {
      await this.conTiempo(
        (sql) =>
          sql`insert into canal_tareas (id, de, para, tarea, dir, sesion, destino, adjuntos, ext, firma, estado, creada,
        asunto, relacionado_con, prioridad, vence, secreto, cc, fase, turno, turno_ext, ronda,
        verificado_por, verificada_en, archivada, archivada_en, idempotency_key, canal)
        values (${doc.id}, ${doc.de}, ${doc.para}, ${doc.tarea},
          ${doc.dir ?? null}, ${doc.sesion ?? null}, ${doc.destino ?? null},
          ${doc.adjuntos?.length ? JSON.stringify(doc.adjuntos) : null}::jsonb,
          ${doc.ext ?? null},
          ${doc.firma ? JSON.stringify(doc.firma) : null}::jsonb,
          ${doc.estado ?? "pendiente"}, ${doc.creada},
          ${doc.asunto ?? null}, ${doc.relacionado_con ?? null}, ${doc.prioridad ?? null},
          ${doc.vence ?? null}, ${doc.secreto ?? null},
          ${doc.cc?.length ? JSON.stringify(doc.cc) : null}::jsonb,
          ${doc.fase ?? null}, ${doc.turno ?? null}, ${doc.turno_ext ?? null}, ${doc.ronda ?? 0},
          ${doc.verificado_por ?? null}, ${doc.verificada_en ?? null},
          ${doc.archivada ?? false}, ${doc.archivada_en ?? null},
          ${doc.idempotency_key ?? null}, ${doc.canal ?? "v1"})`,
      );
      return true;
    } catch (e) {
      if (esErrorDuplicado(e)) return false;
      throw e;
    }
  }
  async leerTarea(id: string) {
    return this.lectura(async (sql) => {
      const rows = await sql`select * from canal_tareas where id = ${id} limit 1`;
      if (rows[0]) {
        const doc = filaDoc(rows[0] as Record<string, unknown>);
        return {
          doc,
          fase: (esFaseV2(doc.fase) ? doc.fase : doc.estado) as Fase,
        };
      }
      const pr = await sql`select * from canal_papelera where id = ${id} limit 1`;
      if (!pr[0]) return null;
      const doc = filaDoc(pr[0] as Record<string, unknown>);
      return { doc, fase: "papelera" as Fase };
    }, "leerTarea");
  }
  async porIdempotencia(de: string, clave: string) {
    return this.lectura(async (sql) => {
      const rows =
        await sql`select id, estado from canal_tareas where de = ${de} and idempotency_key = ${clave} limit 1`;
      if (rows[0]) return rows[0] as unknown as { id: string; estado: string };
      const pr =
        await sql`select id, estado from canal_papelera where de = ${de} and idempotency_key = ${clave} limit 1`;
      return (pr[0] as unknown as { id: string; estado: string }) ?? null;
    }, "porIdempotencia");
  }
  async guardarTarea(doc: DocTarea) {
    const rows = await this.conTiempo(
      (sql) =>
        sql`update canal_tareas set
      tarea = ${doc.tarea}, dir = ${doc.dir ?? null}, sesion = ${doc.sesion ?? null},
      destino = ${doc.destino ?? null},
      adjuntos = ${doc.adjuntos?.length ? JSON.stringify(doc.adjuntos) : null}::jsonb,
      ext = ${doc.ext ?? null},
      firma = ${doc.firma ? JSON.stringify(doc.firma) : null}::jsonb,
      estado = ${doc.estado}, resumen = ${doc.resumen ?? null}, por = ${doc.por ?? null},
      terminada = ${doc.terminada ?? null},
      asunto = ${doc.asunto ?? null}, relacionado_con = ${doc.relacionado_con ?? null},
      prioridad = ${doc.prioridad ?? null}, vence = ${doc.vence ?? null},
      secreto = ${doc.secreto ?? null},
      cc = ${doc.cc?.length ? JSON.stringify(doc.cc) : null}::jsonb,
      fase = ${doc.fase ?? null}, turno = ${doc.turno ?? null},
      turno_ext = ${doc.turno_ext ?? null}, ronda = ${doc.ronda ?? 0},
      verificado_por = ${doc.verificado_por ?? null},
      verificada_en = ${doc.verificada_en ?? null},
      archivada = ${doc.archivada ?? false}, archivada_en = ${doc.archivada_en ?? null},
      idempotency_key = ${doc.idempotency_key ?? null},
      canal = ${doc.canal ?? "v1"}
      where id = ${doc.id} returning id`,
    );
    return rows.length > 0;
  }
  async restaurarTarea(doc: DocTarea) {
    try {
      await this.conTiempo(async (tx) => {
        await tx`insert into canal_tareas (id, de, para, tarea, dir, sesion, destino, adjuntos, ext, firma, estado, creada,
          asunto, relacionado_con, prioridad, vence, secreto, cc, fase, turno, turno_ext, ronda,
          verificado_por, verificada_en, archivada, archivada_en, idempotency_key, canal)
          values (${doc.id}, ${doc.de}, ${doc.para}, ${doc.tarea},
            ${doc.dir ?? null}, ${doc.sesion ?? null}, ${doc.destino ?? null},
            ${doc.adjuntos?.length ? JSON.stringify(doc.adjuntos) : null}::jsonb,
            ${doc.ext ?? null},
            ${doc.firma ? JSON.stringify(doc.firma) : null}::jsonb,
            ${doc.estado ?? "pendiente"}, ${doc.creada},
            ${doc.asunto ?? null}, ${doc.relacionado_con ?? null}, ${doc.prioridad ?? null},
            ${doc.vence ?? null}, ${doc.secreto ?? null},
            ${doc.cc?.length ? JSON.stringify(doc.cc) : null}::jsonb,
            ${doc.fase ?? null}, ${doc.turno ?? null}, ${doc.turno_ext ?? null}, ${doc.ronda ?? 0},
            ${doc.verificado_por ?? null}, ${doc.verificada_en ?? null},
            ${doc.archivada ?? false}, ${doc.archivada_en ?? null},
            ${doc.idempotency_key ?? null}, ${doc.canal ?? "v1"})`;
        await tx`delete from canal_papelera where id = ${doc.id}`;
      });
      return true;
    } catch (e) {
      if (esErrorDuplicado(e)) return false;
      throw e;
    }
  }
  private filaRevision(r: Record<string, unknown>): Revision {
    const rev: Revision = {
      id: String(r.id),
      ronda: Number(r.ronda),
      tipo: r.tipo as Revision["tipo"],
      por: String(r.por),
      en: isoDe(r.en),
      resumen: String(r.resumen ?? ""),
    };
    const adj = parseJsonCampo(r.adjuntos);
    if (Array.isArray(adj) && adj.length)
      rev.adjuntos = adj as Revision["adjuntos"];
    const firma = parseJsonCampo(r.firma);
    if (firma && typeof firma === "object")
      rev.firma = firma as Revision["firma"];
    if (r.idempotency_key)
      rev.idempotency_key = String(r.idempotency_key);
    return rev;
  }
  async revisiones(tareaId: string) {
    return this.lectura(async (sql) => {
      const rows =
        (await sql`select id, ronda, tipo, por, en, resumen, adjuntos, firma, idempotency_key
      from canal_revisiones where tarea_id = ${tareaId}
      order by ronda asc, en asc, id asc`) as unknown as Record<
          string,
          unknown
        >[];
      return rows.map((r) => this.filaRevision(r));
    }, "revisiones");
  }
  async revisionPorIdempotencia(por: string, clave: string) {
    return this.lectura(async (sql) => {
      const rows = (await sql`select id, tarea_id, ronda, tipo, por, en, resumen, adjuntos, firma, idempotency_key
        from canal_revisiones where por = ${por} and idempotency_key = ${clave} limit 1`) as unknown as Record<
        string,
        unknown
      >[];
      if (!rows[0]) return null;
      return {
        tareaId: String(rows[0].tarea_id),
        rev: this.filaRevision(rows[0]),
      };
    }, "revisionPorIdempotencia");
  }
  async agregarRevision(tareaId: string, rev: Revision) {
    try {
      const rows = await this.conTiempo(
        (sql) =>
          sql`insert into canal_revisiones
        (id, tarea_id, ronda, tipo, por, en, resumen, adjuntos, firma, idempotency_key)
        values (${rev.id}, ${tareaId}, ${rev.ronda}, ${rev.tipo}, ${rev.por}, ${rev.en},
          ${rev.resumen},
          ${rev.adjuntos?.length ? JSON.stringify(rev.adjuntos) : null}::jsonb,
          ${rev.firma ? JSON.stringify(rev.firma) : null}::jsonb,
          ${rev.idempotency_key ?? null})
        on conflict (id) do nothing returning id`,
      );
      return rows.length > 0;
    } catch (e) {
      if (esErrorDuplicado(e)) return false;
      throw e;
    }
  }
  async mias(agenteId: string, _nombre: string, historial = false) {
    const cols = (sql: Sql) => sql`id, de, para, estado, fase, creada, left(tarea, 2000) as tarea,
      asunto, prioridad, vence, ronda, turno, turno_ext, ext, firma, resumen, por, terminada, archivada_en, canal`;
    if (!historial) {
      return this.lectura(async (sql) => {
        const colsSql = cols(sql);
        const rows = (await sql`(select ${colsSql} from canal_tareas
            where para = ${agenteId}
              and coalesce(fase, estado) in ('pendiente', 'en_proceso', 'fix')
            order by creada desc limit 50)
          union all
          (select ${colsSql} from canal_tareas
            where de = ${agenteId} and fase = 'revision'
            order by creada desc limit 50)
          order by creada desc limit 50`) as unknown as Record<string, unknown>[];
        return rows.map((r) => {
          const d = filaDoc(r);
          return { ...d, estado: esFaseV2(d.fase) ? d.fase : d.estado };
        });
      }, "mias");
    }
    return this.lectura(async (sql) => {
      const colsSql = cols(sql);
      const activos = (await sql`(select ${colsSql} from canal_tareas
          where para = ${agenteId} and coalesce(fase, estado) in ('listo', 'error')
          order by creada desc limit 50)
        union all
        (select ${colsSql} from canal_tareas
          where de = ${agenteId} and coalesce(fase, estado) in ('listo', 'error')
          order by creada desc limit 50)
        order by creada desc limit 50`) as unknown as Record<string, unknown>[];
      const papel = (await sql`select ${colsSql} from (
          (select ${colsSql}, coalesce(archivada_en, terminada, creada) as _orden
            from canal_papelera
            where para = ${agenteId}
              and (fase in ('terminada', 'verificada', 'error')
                or (fase is null and estado in ('listo', 'error')))
            order by _orden desc limit 50)
          union all
          (select ${colsSql}, coalesce(archivada_en, terminada, creada) as _orden
            from canal_papelera
            where de = ${agenteId}
              and (fase in ('terminada', 'verificada', 'error')
                or (fase is null and estado in ('listo', 'error')))
            order by _orden desc limit 50)
        ) papel
        order by _orden desc limit 50`) as unknown as Record<string, unknown>[];
      return [...papel, ...activos]
        .map((r) => filaDoc(r))
        .sort((a, b) =>
          String(b.terminada ?? b.archivada_en ?? b.creada ?? "").localeCompare(
            String(a.terminada ?? a.archivada_en ?? a.creada ?? ""),
          ),
        )
        .slice(0, 50);
    }, "mias_historial");
  }
  async listarTareas(
    agente: { id: string; nombre: string },
    filtros: FiltrosTareas,
  ) {
    return this.lectura(async (sql) => {
      const ccId = JSON.stringify([{ para: agente.id }]);
      const ccNombre = JSON.stringify([{ para: agente.nombre }]);
      const party = sql`(de = ${agente.id} or de::text = ${agente.nombre} or para = ${agente.id} or para::text = ${agente.nombre}
        or cc @> ${ccId}::jsonb or cc @> ${ccNombre}::jsonb)`;
      // Filtros empujados a SQL: no traer 500+500 filas completas para filtrar en memoria.
      const filtro = sql`
        and (${filtros.para ?? null}::text is null or para::text = ${filtros.para ?? null})
        and (${filtros.de ?? null}::text is null or de::text = ${filtros.de ?? null})
        and (${filtros.fase ?? null}::text is null or coalesce(fase, estado) = ${filtros.fase ?? null})
        and (${filtros.asunto ?? null}::text is null
          or strpos(lower(coalesce(asunto, '')), lower(${filtros.asunto ?? null})) > 0)
        and (${filtros.q ?? null}::text is null
          or strpos(lower(coalesce(asunto, '') || ' ' || coalesce(tarea, '') || ' ' || coalesce(resumen, '') || ' ' || id),
            lower(${filtros.q ?? null})) > 0)
        and (${filtros.desde ?? null}::text is null or creada >= ${filtros.desde ?? null}::timestamptz)
        and (${filtros.hasta ?? null}::text is null or creada <= ${filtros.hasta ?? null}::timestamptz)
        and (${filtros.prioridad ?? null}::text is null or coalesce(prioridad, 'normal') = ${filtros.prioridad ?? null})
        and (${filtros.venceDesde ?? null}::text is null
          or (vence is not null and vence >= ${filtros.venceDesde ?? null}::timestamptz))
        and (${filtros.venceHasta ?? null}::text is null
          or (vence is not null and vence <= ${filtros.venceHasta ?? null}::timestamptz))
        and (${filtros.vencidas === true} = false
          or (vence is not null and vence < now() and coalesce(archivada, false) = false
            and estado not in ('listo', 'error')
            and (fase is null or fase not in ('terminada', 'verificada', 'error', 'listo'))))
      `;
      const limit = Math.max(1, Math.min(200, filtros.limit ?? 50));
      const limiteSql = Math.min(220, limit + 10);
      const cols = sql`id, de, para, estado, fase, asunto, prioridad, vence, turno, turno_ext, ronda,
        destino, ext, cc, relacionado_con, creada, terminada, archivada, archivada_en, canal`;
      // tarea/resumen solo si se busca por texto (q); el resumen compacto no los devuelve.
      const extraQ = filtros.q ? sql`, tarea, resumen` : sql``;
      const activos = (await sql`select ${cols}${extraQ} from canal_tareas
        where ${party} ${filtro}
        order by creada desc, id desc limit ${limiteSql}`) as unknown as Record<string, unknown>[];
      const papel = (await sql`select ${cols}${extraQ} from canal_papelera
        where ${party} ${filtro}
        order by creada desc, id desc limit ${limiteSql}`) as unknown as Record<string, unknown>[];
      const docs: DocTarea[] = [];
      const vistos = new Set<string>();
      for (const r of [...papel, ...activos]) {
        const d = filaDoc(r);
        if (vistos.has(d.id)) continue;
        vistos.add(d.id);
        const fase = esFaseV2(d.fase) ? d.fase : d.estado;
        docs.push({ ...d, estado: fase });
      }
      const cursor = filtros.cursor;
      const filtrosFinal = cursor
        ? { ...filtros, cursor }
        : filtros;
      return filtrarTareas(docs, filtrosFinal);
    }, "listarTareas");
  }
  async rolesActividad(): Promise<ActividadRol[]> {
    const agentes = await this.listarAgentes();
    return this.lectura(async (sql) => {
    const acc = new Map<
      string,
      { ultima: string | null; fase: string | null }
    >();
    const bump = (id: unknown, ts: unknown, fase: string | null) => {
      if (typeof id !== "string" || !id || !ts) return;
      const iso = isoDe(ts);
      const prev = acc.get(id);
      if (!prev?.ultima || iso > prev.ultima)
        acc.set(id, { ultima: iso, fase });
    };
    for (const q of [
      await sql`select de, para, cc, fase, estado, creada, terminada, verificada_en, archivada_en
        from canal_tareas order by creada desc limit 500`,
      await sql`select de, para, cc, fase, estado, creada, terminada, verificada_en, archivada_en
        from canal_papelera order by creada desc limit 500`,
    ]) {
      for (const r of q as unknown as Record<string, unknown>[]) {
        const d = filaDoc(r);
        const fase = esFaseV2(d.fase) ? d.fase : d.estado;
        const ts = d.archivada_en ?? d.verificada_en ?? d.terminada ?? d.creada;
        bump(d.de, ts, fase);
        bump(d.para, ts, fase);
        for (const c of d.cc ?? []) bump(c.para, d.creada, "copia");
      }
    }
    const revs =
      (await sql`select por, en, tipo from canal_revisiones order by en desc limit 1000`) as unknown as Record<
        string,
        unknown
      >[];
    for (const r of revs) bump(r.por, r.en, String(r.tipo ?? "revision"));
    return agentes.map((a) => {
      const x = acc.get(a.id);
      return {
        agente: a,
        ultima_actividad: x?.ultima ?? null,
        ultima_fase: x?.fase ?? null,
      };
    });
    }, "rolesActividad");
  }
  async cerrarTarea(
    id: string,
    res: {
      estado: "listo" | "error";
      resumen: string;
      sesion: string | null;
      por: string;
      firmaResultado?: FirmaVerificada | null;
    },
  ) {
    return this.conTiempo(async (sql) => {
    const actual =
      await sql`select estado from canal_tareas where id = ${id} limit 1`;
    if (!actual[0]) return "no" as const;
    if ((actual[0] as { estado: string }).estado !== "pendiente")
      return "ya" as const;
    await sql`update canal_tareas set estado = ${res.estado}, resumen = ${res.resumen},
        sesion = ${res.sesion}, por = ${res.por}, terminada = now(),
        firma_resultado = ${res.firmaResultado ? JSON.stringify(res.firmaResultado) : null}::jsonb,
        fase = case when fase is null then null else ${res.estado === "error" ? "error" : "terminada"} end,
        turno = case when fase is null then turno else null end
        where id = ${id}`;
    return "ok" as const;
    });
  }
  async archivarTarea(id: string, por: string, motivo: string | null) {
    return this.conTiempo(async (sql) => {
    const rows = await sql`select * from canal_tareas where id = ${id} limit 1`;
    if (!rows[0]) {
      const enPapel =
        await sql`select id from canal_papelera where id = ${id} limit 1`;
      if (enPapel.length > 0) return "ya" as const;
      return "no" as const;
    }
    const t = filaDoc(rows[0] as Record<string, unknown>);
    const ahora = new Date().toISOString();
    const archivadaEn = t.archivada_en ?? ahora;
      await sql`insert into canal_papelera (id, de, para, tarea, dir, sesion, destino, estado, resumen, por, creada, terminada,
          ext, firma, firma_resultado, archivada_por, motivo, archivada_en, adjuntos,
          asunto, relacionado_con, prioridad, vence, secreto, cc, fase, turno, turno_ext, ronda,
          verificado_por, verificada_en, archivada, idempotency_key, canal)
        values (${t.id}, ${t.de}, ${t.para}, ${t.tarea}, ${t.dir ?? null}, ${t.sesion ?? null}, ${t.destino ?? null},
          ${t.estado}, ${t.resumen ?? null}, ${t.por ?? null}, ${t.creada}, ${t.terminada ?? null},
          ${t.ext ?? null}, ${t.firma ? JSON.stringify(t.firma) : null}::jsonb,
          ${t.firmaResultado ? JSON.stringify(t.firmaResultado) : null}::jsonb,
          ${por}, ${motivo}, ${archivadaEn},
          ${t.adjuntos?.length ? JSON.stringify(t.adjuntos) : null}::jsonb,
          ${t.asunto ?? null}, ${t.relacionado_con ?? null}, ${t.prioridad ?? null},
          ${t.vence ?? null}, ${t.secreto ?? null},
          ${t.cc?.length ? JSON.stringify(t.cc) : null}::jsonb,
          ${t.fase ?? null}, ${t.turno ?? null}, ${t.turno_ext ?? null}, ${t.ronda ?? 0},
          ${t.verificado_por ?? null}, ${t.verificada_en ?? null},
          ${true}, ${t.idempotency_key ?? null}, ${t.canal ?? "v1"})`;
      await sql`delete from canal_tareas where id = ${id}`;
    return "ok" as const;
    });
  }
  async purgar(corteIso: string) {
    const viejas = await this.lectura(
      (sql) => sql`select id from canal_tareas where estado = 'pendiente'
        and (fase is null or fase = 'pendiente') and creada < ${corteIso} limit 200`,
      "purgar",
    );
    let n = 0;
    for (const r of viejas as unknown as { id: string }[]) {
      const f = await this.archivarTarea(r.id, "purga", "auto");
      if (f === "ok") n += 1;
    }
    return n;
  }
  async papelera(agenteId: string, nombre: string) {
    return this.lectura(async (sql) => {
      const rows = (await sql`select * from canal_papelera
      where de = ${agenteId} or de::text = ${nombre} or para = ${agenteId} or para::text = ${nombre}
      order by archivada_en desc limit 50`) as unknown as Record<
      string,
      unknown
    >[];
    return rows.map((r) => {
      const d = filaDoc(r);
      const extra = d as DocTarea & {
        archivada_por?: string | null;
        motivo?: string | null;
      };
      return {
        ...d,
        papelera: {
          por: extra.archivada_por ?? null,
          ...(extra.motivo ? { motivo: extra.motivo } : {}),
          en: d.archivada_en ?? null,
        },
      } as unknown as DocTarea;
    });
    }, "papelera");
  }
  async pendientesViejas(horas: number) {
    const corte = new Date(Date.now() - horas * 3_600_000).toISOString();
    return this.lectura(async (sql) => {
    const rows =
      (await sql`select t.para::text as para, coalesce(a.nombre, t.para::text) as nombre,
        count(*)::int as total, (array_agg(t.id order by t.creada asc))[1:20] as ids
      from canal_tareas t left join canal_agentes a on a.id = t.para
      where t.estado = 'pendiente' and (t.fase is null or t.fase = 'pendiente')
        and t.creada < ${corte}
        and (t.destino is null or t.destino <> 'recordatorio')
      group by t.para, a.nombre order by total desc limit 50`) as unknown as {
        para: string;
        nombre: string;
        total: number;
        ids: string[];
      }[];
    return rows.map((r) => ({ ...r, ids: r.ids ?? [] }));
    }, "pendientesViejas");
  }
  async telarana() {
    return this.lectura(async (sql) => {
    const agentes =
      (await sql`select id, nombre, descripcion, clave_publica as "clavePublica" from canal_agentes limit 200`) as unknown as {
        id: string;
        nombre: string;
        descripcion: string | null;
        clavePublica: string | null;
      }[];
    const nombres = new Map(agentes.map((a) => [a.id, a.nombre]));
    const nom = (id: string) => nombres.get(id) ?? id;
    const tareas = (await sql`select t.id, d.nombre as de, p.nombre as para,
        coalesce(t.fase, t.estado) as estado,
        t.terminada, t.creada from canal_tareas t
      left join canal_agentes d on d.id = t.de
      left join canal_agentes p on p.id = t.para
      order by t.creada desc limit 200`) as unknown as {
      id: string;
      de: string | null;
      para: string | null;
      estado: Fase;
      terminada: string | null;
      creada: string;
    }[];
    const vistos = new Map<
      string,
      { id: string; descripcion?: string; clavePublica?: string }
    >(
      agentes.map((a) => [
        a.nombre,
        {
          id: a.id,
          ...(a.descripcion ? { descripcion: a.descripcion } : {}),
          ...(a.clavePublica ? { clavePublica: a.clavePublica } : {}),
        },
      ]),
    );
    const pend =
      await sql`select t.id, d.nombre as de, p.nombre as para, t.creada
      from canal_tareas t
      left join canal_agentes d on d.id = t.de
      left join canal_agentes p on p.id = t.para
      where coalesce(t.fase, t.estado) = 'pendiente' order by t.creada asc limit 50`;
    const pendientes = (
      pend as unknown as {
        id: string;
        de: string | null;
        para: string | null;
        creada: string;
      }[]
    ).map((t) => ({
      id: t.id,
      de: t.de ?? "?",
      para: t.para ?? "?",
      estado: "pendiente" as Fase,
      ts: t.creada,
    }));
    const aristas: AristaTelarana[] = tareas.map((t) => {
      const de = t.de ?? "?";
      const para = t.para ?? "?";
      if (!vistos.has(de)) vistos.set(de, { id: de });
      if (!vistos.has(para)) vistos.set(para, { id: para });
      return {
        id: t.id,
        de,
        para,
        estado: t.estado,
        ts: t.terminada ?? t.creada,
      };
    });
    void nom;
    return {
      nodos: [...vistos.entries()].map(([nombre, v]) => ({
        id: v.id,
        nombre,
        ...(v.descripcion ? { descripcion: v.descripcion } : {}),
        ...(v.clavePublica ? { clavePublica: v.clavePublica } : {}),
      })),
      aristas,
      pendientes,
    };
    }, "telarana");
  }
}
