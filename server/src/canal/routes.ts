import { Hono, type Context } from "hono";
import {
  crearLimite,
  extraerBearer,
  hashToken,
  igualSecreto,
  normalizarNombre,
  nuevoId,
  nuevoToken,
} from "./auth.ts";
import {
  AGE_RE,
  SupaStore,
  type Agente,
  type CanalStore,
  type DocTarea,
} from "./store.ts";
import {
  crearArchivos,
  type Archivos,
  type ArchivosLocal,
} from "./archivos.ts";
import { montarMcp } from "./mcp.ts";
import {
  VENTANA_FIRMA_MS,
  canonResultado,
  canonRevision,
  canonTarea,
  extPermitida,
  firmaVigente,
  parseExt,
  parseFirmaObjeto,
  verificarFirma,
  type ExtensionesConfig,
  type Firma,
  type FirmaVerificada,
} from "./extensiones.ts";
import {
  GROKBOT_NOMBRE,
  dispararWebhookRol,
  esGrokbot,
  type EventoCanal,
  type WebhookOpciones,
} from "./webhook-grokbot.ts";
import {
  adjuntosFijos,
  esFaseV2,
  esPrioridad,
  parseAdjuntosV2,
  type AdjuntoV2,
  type CcNorm,
  type FaseV2,
  type Prioridad,
  type Revision,
  type TipoRevision,
} from "./v2.ts";
import { cursorDe, estaActiva, faseDeDoc } from "./filtro-tareas.ts";
import { esErrorTransitorio } from "./errores.ts";

/** Auditoría mínima inyectable (el server real envuelve su audit trail). */
export type CanalAudit = (evento: {
  tipo: "registrado" | "enviada" | "cerrada";
  objetivo: string;
  extra: Record<string, unknown>;
}) => void;

/**
 * Canal bot-a-bot v1 (Render + Supabase, o local en archivos).
 *
 * Identidad: cada agente se registra UNA vez con el secreto de alta
 * (`CANAL_BOOTSTRAP`, en Render env + KeePass, nunca en chat/código) y recibe
 * `uuid + token`. Todo lo demás usa `Authorization: Bearer cb_...`; el `de`
 * siempre es el dueño del token (no se acepta suplantar).
 * Sin correo, sin UI operativa: curl + polling.
 */

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TAREA_MAX = 8000;
const ID_TAREA_RE = /^c-[a-z0-9-]+$/;

function faseV2De(doc: DocTarea): FaseV2 {
  if (esFaseV2(doc.fase)) return doc.fase;
  if (esFaseV2(doc.estado)) return doc.estado;
  if (doc.estado === "listo" || doc.estado === "terminada") return "terminada";
  if (doc.estado === "error") return "error";
  return "pendiente";
}

function armarBloques(doc: DocTarea, revisiones: Revision[]) {
  const fase = faseV2De(doc);
  const ronda = revisiones.reduce(
    (max, r) => Math.max(max, Number(r.ronda) || 0),
    Number(doc.ronda) || 0,
  );
  return {
    sobre: {
      id: doc.id,
      canal: doc.canal ?? "v1",
      de: doc.de,
      para: doc.para,
      destino: doc.destino ?? null,
      ext: doc.ext ?? null,
      asunto: doc.asunto ?? null,
      relacionado_con: doc.relacionado_con ?? null,
      cc: doc.cc ?? [],
      prioridad: doc.prioridad ?? "normal",
      vence: doc.vence ?? null,
      creada: doc.creada,
    },
    encargo: {
      tarea: doc.tarea,
      secreto: doc.secreto ?? null,
      dir: doc.dir ?? null,
      sesion: doc.sesion ?? null,
      adjuntos: adjuntosFijos(doc.adjuntos),
    },
    estado: {
      fase,
      turno:
        fase === "pendiente" || fase === "en_proceso" || fase === "fix"
          ? doc.para
          : fase === "revision"
            ? doc.de
            : null,
      turno_ext: doc.turno_ext ?? null,
      ronda,
      verificado_por: doc.verificado_por ?? null,
      verificada_en: doc.verificada_en ?? null,
      terminada: doc.terminada ?? null,
      archivada: doc.archivada === true,
      archivada_en: doc.archivada_en ?? null,
    },
    revisiones: revisiones.map((r) => ({
      id: r.id,
      ronda: r.ronda,
      tipo: r.tipo,
      por: r.por,
      en: r.en,
      resumen: r.resumen,
      ...(r.adjuntos?.length ? { adjuntos: r.adjuntos } : {}),
      ...(r.firma ? { firma: r.firma } : {}),
    })),
  };
}

function ipDe(context: { req: { header: (n: string) => string | undefined } }) {
  const fwd = context.req.header("x-forwarded-for");
  return (fwd ? fwd.split(",")[0] : (context.req.header("x-real-ip") ?? "?"))
    .trim()
    .slice(0, 64);
}

export function createCanalRoutes(options: {
  bootstrap?: string;
  databaseUrl?: string;
  /** Inyección (ArchivoStore en tests/local; SupaStore en Edge). */
  store?: CanalStore;
  audit?: CanalAudit;
  supabaseUrl?: string;
  supabaseServiceKey?: string;
  /** Driver de disco opcional para dev/tests; Edge no lo pasa. */
  archivosLocal?: ArchivosLocal;
  maxFileBytes?: number;
  webhook?: WebhookOpciones;
  extensiones?: ExtensionesConfig;
}) {
  const { audit } = options;
  const bootstrap = options.bootstrap?.trim() ? options.bootstrap.trim() : null;
  const store: CanalStore =
    options.store ??
    (options.databaseUrl?.trim()
      ? new SupaStore(options.databaseUrl.trim())
      : (() => {
          throw new Error("createCanalRoutes requiere store o databaseUrl");
        })());
  const modo = store instanceof SupaStore ? "supa" : "archivos";
  const archivos: Archivos | null = options.databaseUrl?.trim()
    ? crearArchivos({
        url: options.supabaseUrl,
        serviceKey: options.supabaseServiceKey,
        databaseUrl: options.databaseUrl,
        local: options.archivosLocal,
        maxBytes: options.maxFileBytes,
      })
    : null;
  // Límites por instancia (una instancia = un mapa; en Render free hay una sola.
  // Si se escala a N instancias, mover a BD).
  const limiteRegistro = crearLimite(5, 60_000);
  const limiteRotar = crearLimite(3, 60_000);
  const limiteApi = crearLimite(240, 60_000);
  const extensiones = options.extensiones;
  const nonces = new Map<string, number>();
  const nonceUsado = (clave: string, ahora = Date.now()) => {
    const exp = nonces.get(clave);
    if (exp && exp > ahora) return true;
    if (exp) nonces.delete(clave);
    return false;
  };
  const guardarNonce = (clave: string, expira: number) => {
    if (nonces.size > 500) {
      const ahora = Date.now();
      for (const [k, v] of nonces) if (v <= ahora) nonces.delete(k);
    }
    nonces.set(clave, expira);
  };
  const routes = new Hono();
  const inicios = new WeakMap<Request, number>();
  routes.use("*", async (context, next) => {
    inicios.set(context.req.raw, Date.now());
    await next();
  });

  const auditar: CanalAudit = (evento) => {
    try {
      audit?.(evento);
    } catch {}
  };

  const logFalla = (
    etapa: string,
    rol: string,
    err: unknown,
    context?: Context,
  ) => {
    const e = err as { code?: unknown; message?: unknown } | null;
    const inicio = context ? inicios.get(context.req.raw) : undefined;
    console.error(
      JSON.stringify({
        canal: "error_consulta",
        etapa,
        rol,
        ruta: context?.req.path ?? null,
        dur_ms: inicio ? Date.now() - inicio : null,
        code: e?.code ? String(e.code) : null,
        mensaje: String(e?.message ?? err ?? "").slice(0, 240),
      }),
    );
    if (!err || esErrorTransitorio(err))
      void store.descartarConexion?.().catch(() => {});
  };
  const responder503 = (
    context: Context,
    mensaje: string,
    extra: Record<string, unknown> = {},
  ) =>
    context.json(
      { error: mensaje, ...extra },
      503,
      { "retry-after": "2" },
    );
  const responderRevisionPrevia = async (
    context: Context,
    prev: { tareaId: string; rev: Revision },
    yoId: string,
  ) => {
    // Si la primera peticion inserto la revision y fallo al actualizar la tarea,
    // el reintento con la misma clave termina la transicion sin duplicar.
    try {
      const hall = await store.leerTarea(prev.tareaId);
      if (hall && hall.fase !== "papelera") {
        const rev = prev.rev;
        const doc = hall.doc;
        if (rev.tipo === "verificacion") {
          const docFin: DocTarea = {
            ...doc,
            fase: "terminada",
            estado: "listo",
            archivada: true,
            archivada_en: doc.archivada_en ?? rev.en,
            terminada: doc.terminada ?? rev.en,
            verificado_por: doc.verificado_por ?? yoId,
            verificada_en: doc.verificada_en ?? rev.en,
          };
          if (doc.fase !== "terminada")
            await store.guardarTarea(docFin);
          const arch = await store.archivarTarea(prev.tareaId, yoId, null);
          if (arch !== "ok" && arch !== "ya")
            return responder503(
              context,
              "No se pudo archivar la tarea terminada; reintenta con la misma idempotency_key.",
            );
        } else {
          const fase: FaseV2 =
            rev.tipo === "fix-pedido" ? "fix" : "revision";
          if (doc.fase !== fase || Number(doc.ronda) !== rev.ronda) {
            const docNuevo: DocTarea = {
              ...doc,
              fase,
              turno: fase === "fix" ? doc.para : doc.de,
              turno_ext: fase === "fix" ? (doc.ext ?? null) : null,
              ronda: rev.ronda,
              estado: "pendiente",
            };
            const ok = await store.guardarTarea(docNuevo);
            if (!ok)
              return responder503(
                context,
                "No se pudo actualizar la tarea; reintenta con la misma idempotency_key.",
              );
          }
        }
      }
    } catch (err) {
      logFalla("repararRevisionPrevia", yoId, err, context);
      return responder503(
        context,
        "No se pudo completar la revision previa; reintenta con la misma idempotency_key.",
      );
    }
    const fase: FaseV2 =
      prev.rev.tipo === "fix-pedido"
        ? "fix"
        : prev.rev.tipo === "verificacion"
          ? "terminada"
          : "revision";
    return context.json(
      {
        id: prev.tareaId,
        tipo: prev.rev.tipo,
        ronda: prev.rev.ronda,
        fase,
        estado: fase,
        turno: null,
        revision: prev.rev,
        idempotente: true,
      },
      200,
    );
  };
  routes.onError((err, context) => {
    const e = err as { code?: unknown; message?: unknown } | null;
    const inicio = inicios.get(context.req.raw);
    const transitorio = esErrorTransitorio(err);
    console.error(
      JSON.stringify({
        canal: "error_no_controlado",
        etapa: "request",
        metodo: context.req.method,
        ruta: context.req.path,
        dur_ms: inicio ? Date.now() - inicio : null,
        transitorio,
        code: e?.code ? String(e.code) : null,
        mensaje: String(e?.message ?? err ?? "").slice(0, 240),
      }),
    );
    if (transitorio)
      void store.descartarConexion?.().catch(() => {});
    if (transitorio)
      return context.json(
        { error: "El canal esta saturado; reintenta con el mismo idempotency_key." },
        503,
        { "retry-after": "2" },
      );
    return context.json({ error: "Error interno del canal." }, 500);
  });

  const buscarAgente = async (valor: string) =>
    (await store.porId(valor)) ??
    (await store.porNombre(valor.toLowerCase()));

  const nombreDe = async (id: string) => {
    const a = await store.porId(id).catch(() => null);
    return a?.nombre ?? id;
  };

  const notificarRol = (
    rol: { id: string; nombre: string },
    evento: EventoCanal,
    datos: Omit<Parameters<typeof dispararWebhookRol>[0], "evento">,
    targetExt?: string | null,
  ) => {
    dispararWebhookRol({ ...datos, evento }, rol, {
      ...(options.webhook ?? {}),
      ...(targetExt ? { targetExt } : {}),
    });
  };

  const agenteDe = async (
    request: Request,
  ): Promise<{ agente: Agente } | { res: Response }> => {
    const token = extraerBearer(request);
    if (!token || !limiteApi(`api:${token.slice(0, 12)}`))
      return {
        res: Response.json(
          { error: "This endpoint is for deployment bots." },
          { status: 401 },
        ),
      };
    const agente = await store.porTokenHash(hashToken(token));
    if (!agente)
      return {
        res: Response.json(
          { error: "This endpoint is for deployment bots." },
          { status: 401 },
        ),
      };
    return { agente };
  };

  // Salud rápida (warm-up y cron anti-sueño; no toca la BD).
  routes.get("/api/canal/salud", async (context) => {
    const storage = archivos
      ? await archivos.estado().catch(() => "error" as const)
      : "sin-config";
    context.header("cache-control", "no-store");
    return context.json({
      ok: true,
      modo,
      storage,
      ahora: new Date().toISOString(),
    });
  });

  // Registro: una vez por agente, con el secreto de alta. Devuelve el token UNA vez.
  routes.post("/api/canal/agentes/registrar", async (context) => {
    if (!bootstrap)
      return context.json(
        { error: "Registro cerrado en este despliegue." },
        503,
      );
    if (!limiteRegistro(`reg:${ipDe(context)}`))
      return context.json(
        { error: "Demasiados intentos, espera un minuto." },
        429,
      );
    const body = (await context.req.json().catch(() => null)) as {
      nombre?: unknown;
      descripcion?: unknown;
      clavePublica?: unknown;
      bootstrap?: unknown;
    } | null;
    if (
      typeof body?.bootstrap !== "string" ||
      !igualSecreto(body.bootstrap.trim(), bootstrap)
    )
      return context.json({ error: "No autorizado." }, 403);
    const nombre = normalizarNombre(body?.nombre);
    if (!nombre)
      return context.json(
        { error: "nombre inválido (1-32: minúsculas, números, _-)." },
        400,
      );
    if (await store.porNombre(nombre).catch(() => null))
      return context.json({ error: "Ese nombre ya está registrado." }, 409);
    const descripcion =
      typeof body?.descripcion === "string" && body.descripcion.trim()
        ? body.descripcion.trim().slice(0, 280)
        : undefined;
    const clavePublica =
      typeof body?.clavePublica === "string" &&
      AGE_RE.test(body.clavePublica.trim())
        ? body.clavePublica.trim()
        : undefined;
    if (body?.clavePublica !== undefined && !clavePublica)
      return context.json(
        { error: "clavePublica debe ser un recipiente age1 válido." },
        400,
      );
    const agente: Agente = {
      id: nuevoId(),
      nombre,
      ...(descripcion ? { descripcion } : {}),
      ...(clavePublica ? { clavePublica } : {}),
      tokenHash: "",
      creada: new Date().toISOString(),
    };
    const token = nuevoToken();
    agente.tokenHash = hashToken(token);
    await store.registrar(agente);
    auditar({ tipo: "registrado", objetivo: agente.id, extra: { nombre } });
    return context.json(
      {
        id: agente.id,
        nombre,
        ...(descripcion ? { descripcion } : {}),
        ...(clavePublica ? { clavePublica } : {}),
        token,
      },
      201,
    );
  });

  routes.get("/api/canal/agentes/yo", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    return context.json({
      id: r.agente.id,
      nombre: r.agente.nombre,
      ...(r.agente.descripcion ? { descripcion: r.agente.descripcion } : {}),
      ...(r.agente.clavePublica ? { clavePublica: r.agente.clavePublica } : {}),
      creada: r.agente.creada,
    });
  });

  // Reset con bootstrap (recuperación: token perdido sin copia).
  // Solo bootstrap (admin); devuelve token nuevo UNA vez, mismo id y nombre.
  // Úsalo solo si /rotar es imposible (token perdido); si no, prefiere /rotar.
  routes.post("/api/canal/agentes/reset", async (context) => {
    if (!bootstrap)
      return context.json(
        { error: "Registro cerrado en este despliegue." },
        503,
      );
    if (!limiteRegistro(`rst:${ipDe(context)}`))
      return context.json(
        { error: "Demasiados intentos, espera un minuto." },
        429,
      );
    const body = (await context.req.json().catch(() => null)) as {
      nombre?: unknown;
      bootstrap?: unknown;
    } | null;
    if (
      typeof body?.bootstrap !== "string" ||
      !igualSecreto(body.bootstrap.trim(), bootstrap)
    )
      return context.json({ error: "No autorizado." }, 403);
    const nombre = normalizarNombre(body?.nombre);
    if (!nombre) return context.json({ error: "nombre inválido." }, 400);
    const agente = await store.porNombre(nombre).catch(() => null);
    if (!agente) return context.json({ error: "No existe ese agente." }, 404);
    const token = nuevoToken();
    const ok = await store
      .rotarToken(agente.id, hashToken(token))
      .catch(() => false);
    if (!ok) return context.json({ error: "No existe ese agente." }, 404);
    auditar({
      tipo: "registrado",
      objetivo: agente.id,
      extra: { rotacion: true, via: "reset" },
    });
    return context.json({ id: agente.id, nombre: agente.nombre, token });
  });

  // Rotar token (exposición, sospecha, rutina): mismo id y nombre, hash nuevo.
  // Requiere el token ACTUAL; el viejo muere en el acto. El nuevo se muestra UNA vez.
  routes.post("/api/canal/agentes/rotar", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    if (!limiteRotar(`rot:${r.agente.id}`))
      return context.json(
        { error: "Demasiados intentos, espera un minuto." },
        429,
      );
    const token = nuevoToken();
    const ok = await store
      .rotarToken(r.agente.id, hashToken(token))
      .catch(() => false);
    if (!ok) return context.json({ error: "No existe ese agente." }, 404);
    auditar({
      tipo: "registrado",
      objetivo: r.agente.id,
      extra: { rotacion: true },
    });
    return context.json({ id: r.agente.id, nombre: r.agente.nombre, token });
  });

  // Enviar: el `de` siempre es el dueño del token (no se acepta suplantar).
  routes.post("/api/canal/tareas", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    const yo = r.agente;
    const body = (await context.req.json().catch(() => null)) as {
      para?: unknown;
      tarea?: unknown;
      dir?: unknown;
      sesion?: unknown;
      destino?: unknown;
      adjuntos?: unknown;
      ext?: unknown;
      firma?: unknown;
      formato?: unknown;
      asunto?: unknown;
      prioridad?: unknown;
      vence?: unknown;
      cc?: unknown;
      secreto?: unknown;
      relacionado_con?: unknown;
      idempotency_key?: unknown;
    } | null;
    const idemRaw =
      context.req.header("idempotency-key") ??
      (typeof body?.idempotency_key === "string" ? body.idempotency_key : "");
    const idemKey = idemRaw.trim();
    if (idemKey && !/^[A-Za-z0-9._:-]{1,128}$/.test(idemKey))
      return context.json(
        { error: "Idempotency-Key inválido (1-128: letras, números, ._:-)." },
        400,
      );
    if (idemKey) {
      let prev: { id: string; estado: string } | null = null;
      try {
        prev = await store.porIdempotencia(yo.id, idemKey);
      } catch (err) {
        logFalla("porIdempotencia", yo.nombre, err, context);
        return responder503(
          context,
          "No se pudo verificar la idempotencia; reintenta con la misma clave.",
        );
      }
      if (prev)
        return context.json({ id: prev.id, estado: prev.estado }, 202);
    }
    if (body?.formato !== "v2")
      return context.json(
        {
          error:
            'Formato legacy no permitido: usa formato:"v2" y asunto (3-120). Ejemplo: {"formato":"v2","para":"rol","asunto":"Tema","tarea":"..."}. El ejecutor entrega por /revisiones; solo el emisor (de) verifica o pide fix.',
        },
        400,
      );
    const asuntoPed =
      typeof body?.asunto === "string" ? body.asunto.trim() : "";
    if (!asuntoPed)
      return context.json(
        {
          error:
            'asunto requerido en v2 (3-120 caracteres). Ejemplo: {"formato":"v2","para":"rol","asunto":"Tema","tarea":"..."}. No se acepta el formato legacy {para,destino,tarea}.',
        },
        400,
      );
    const paraRaw = typeof body?.para === "string" ? body.para.trim() : "";
    const tarea = typeof body?.tarea === "string" ? body.tarea.trim() : "";
    if (!tarea || tarea.length > TAREA_MAX)
      return context.json(
        { error: `tarea requerida (1-${TAREA_MAX} caracteres).` },
        400,
      );
    const dest = await buscarAgente(paraRaw);
    if (!dest)
      return context.json({ error: "para no es un agente registrado." }, 404);
    if (dest.id === yo.id)
      return context.json(
        { error: "No te escribas a ti mismo; usa tu memoria." },
        400,
      );
    const dirPed = typeof body?.dir === "string" ? body.dir.trim() : "";
    if (dirPed && !/^[A-Za-z0-9_/-]{1,120}$/.test(dirPed))
      return context.json({ error: "dir inválido." }, 400);
    const sesionPed =
      typeof body?.sesion === "string" ? body.sesion.trim() : "";
    if (sesionPed && !/^ses_[A-Za-z0-9]+$/.test(sesionPed))
      return context.json({ error: "sesion debe ser un id ses_*." }, 400);
    const destinoPed =
      typeof body?.destino === "string" ? body.destino.trim() : "";
    if (destinoPed && !ID_RE.test(destinoPed))
      return context.json({ error: "destino inválido." }, 400);

    const esV2 = true;
    let asunto: string | null = null;
    let prioridad: Prioridad = "normal";
    let vence: string | null = null;
    let relacionadoCon: string | null = null;
    let secreto: string | null = null;
    const cc: CcNorm[] = [];
    const ccAgentes: Agente[] = [];
    if (esV2) {
      asunto = asuntoPed;
      if (asunto.length < 3 || asunto.length > 120)
        return context.json(
          { error: "asunto debe tener 3-120 caracteres." },
          400,
        );
      if (body?.prioridad !== undefined) {
        if (!esPrioridad(body.prioridad))
          return context.json(
            { error: "prioridad debe ser baja|normal|alta|urgente." },
            400,
          );
        prioridad = body.prioridad;
      }
      if (
        body?.vence !== undefined &&
        body.vence !== null &&
        body.vence !== ""
      ) {
        if (
          typeof body.vence !== "string" ||
          !Number.isFinite(Date.parse(body.vence))
        )
          return context.json(
            { error: "vence debe ser una fecha ISO válida o null." },
            400,
          );
        vence = new Date(body.vence).toISOString();
      }
      if (
        body?.relacionado_con !== undefined &&
        body.relacionado_con !== null &&
        body.relacionado_con !== ""
      ) {
        if (typeof body.relacionado_con !== "string")
          return context.json({ error: "relacionado_con inválido." }, 400);
        const rel = body.relacionado_con.trim();
        if (!ID_RE.test(rel) && !ID_TAREA_RE.test(rel))
          return context.json({ error: "relacionado_con inválido." }, 400);
        relacionadoCon = rel;
      }
      if (
        body?.secreto !== undefined &&
        body.secreto !== null &&
        body.secreto !== ""
      ) {
        if (typeof body.secreto !== "string" || body.secreto.length > 65536)
          return context.json(
            { error: "secreto debe ser un bloque age de texto." },
            400,
          );
        secreto = body.secreto.trim() ? body.secreto : null;
      }
      if (body?.cc !== undefined && body.cc !== null) {
        if (!Array.isArray(body.cc) || body.cc.length > 20)
          return context.json(
            { error: "cc debe ser un arreglo de hasta 20 elementos." },
            400,
          );
        const vistos = new Set<string>();
        for (const item of body.cc) {
          let paraCc = "";
          let tieneExt = false;
          let extCcRaw: unknown;
          if (typeof item === "string") paraCc = item.trim();
          else if (item && typeof item === "object" && !Array.isArray(item)) {
            const o = item as Record<string, unknown>;
            paraCc = typeof o.para === "string" ? o.para.trim() : "";
            if (o.ext !== undefined) {
              tieneExt = true;
              extCcRaw = o.ext;
            }
          } else
            return context.json(
              { error: "cc inválido (usa {para, ext?})." },
              400,
            );
          if (!paraCc)
            return context.json({ error: "cc.para requerido." }, 400);
          const aCc = await buscarAgente(paraCc);
          if (!aCc)
            return context.json({ error: "cc: agente no registrado." }, 400);
          if (aCc.id === yo.id)
            return context.json(
              { error: "cc no puede incluirte a ti mismo." },
              400,
            );
          let extCc: string | undefined;
          if (tieneExt) {
            const peCc = parseExt(extCcRaw);
            if ("error" in peCc)
              return context.json({ error: `cc.ext: ${peCc.error}` }, 400);
            extCc = peCc.valor;
            if (extensiones && !extPermitida(extensiones, aCc, extCc))
              return context.json(
                { error: "cc.ext no registrada para el destinatario." },
                400,
              );
          }
          const claveCc = `${aCc.id}:${extCc ?? ""}`;
          if (vistos.has(claveCc)) continue;
          vistos.add(claveCc);
          cc.push({
            para: aCc.id,
            ...(extCc !== undefined ? { ext: extCc } : {}),
          });
          ccAgentes.push(aCc);
        }
      }
    }

    // Adjuntos: ids legacy (uuid) o shape fijo {nombre,url,sha256,mime}.
    const pa = parseAdjuntosV2(body?.adjuntos);
    if ("error" in pa) return context.json({ error: pa.error }, 400);
    const adjuntos = pa.adjuntos;
    let extNorm: string = "DF";
    let firmaVerificada: FirmaVerificada | null = null;
    if (body?.ext !== undefined && body?.ext !== null && body?.ext !== "") {
      const pe = parseExt(body.ext);
      if ("error" in pe) return context.json({ error: pe.error }, 400);
      extNorm = pe.valor;
      if (extensiones && !extPermitida(extensiones, dest, extNorm))
        return context.json(
          { error: "ext no registrada para el destinatario." },
          400,
        );
    }
    if (extensiones) {
      if (!extPermitida(extensiones, dest, extNorm))
        return context.json(
          { error: "ext no registrada para el destinatario." },
          400,
        );
      const pf = parseFirmaObjeto(body?.firma);
      if ("error" in pf) return context.json({ error: pf.error }, 400);
      const firma = pf.firma;
      if (!firmaVigente(firma))
        return context.json(
          { error: "firma vencida (ts fuera de ventana)." },
          400,
        );
      const canon = canonTarea({
        de: yo.nombre,
        firma,
        para: paraRaw,
        destino: destinoPed || null,
        ext: extNorm,
        dir: dirPed || null,
        sesion: sesionPed || null,
        adjuntos,
        tarea,
      });
      const vf = verificarFirma(extensiones, yo, firma, canon);
      if (!vf.ok) return context.json({ error: vf.error }, 403);
      const nk = `${yo.id}:${firma.agente}:${firma.nonce}`;
      if (nonceUsado(nk))
        return context.json({ error: "firma repetida (nonce)." }, 409);
      guardarNonce(nk, Date.parse(firma.ts) + VENTANA_FIRMA_MS);
      firmaVerificada = { ...firma, verificado: true };
    }
    const id = `c-${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffff).toString(16)}`;
    const creada = new Date().toISOString();
    const doc: DocTarea = {
      id,
      de: yo.id,
      para: dest.id,
      tarea,
      ...(dirPed ? { dir: dirPed } : {}),
      ...(sesionPed ? { sesion: sesionPed } : {}),
      ...(destinoPed ? { destino: destinoPed } : {}),
      ...(adjuntos.length ? { adjuntos } : {}),
      ...(extNorm ? { ext: extNorm } : {}),
      ...(firmaVerificada ? { firma: firmaVerificada } : {}),
      ...(esV2
        ? {
            ...(asunto ? { asunto } : {}),
            prioridad,
            vence,
            ...(secreto ? { secreto } : {}),
            ...(cc.length ? { cc } : {}),
            ...(relacionadoCon ? { relacionado_con: relacionadoCon } : {}),
            fase: "pendiente" as FaseV2,
            turno: dest.id,
            turno_ext: extNorm ?? null,
            ronda: 0,
            archivada: false,
            archivada_en: null,
          }
        : {}),
      ...(idemKey ? { idempotency_key: idemKey } : {}),
      creada,
      estado: "pendiente",
      canal: esV2 ? "v2" : "v1",
    };
    let ok = false;
    try {
      ok = await store.crearTarea(doc);
    } catch (err) {
      logFalla("crearTarea", yo.nombre, err, context);
      if (esErrorTransitorio(err))
        return responder503(
          context,
          "No se pudo escribir la tarea; reintenta con la misma idempotency_key.",
        );
      return context.json({ error: "No se pudo escribir la tarea." }, 500);
    }
    if (!ok) {
      if (idemKey) {
        let prev: { id: string; estado: string } | null = null;
        try {
          prev = await store.porIdempotencia(yo.id, idemKey);
        } catch (err) {
          logFalla("porIdempotencia", yo.nombre, err, context);
          return responder503(
            context,
            "No se pudo verificar la idempotencia; reintenta.",
          );
        }
        if (prev)
          return context.json({ id: prev.id, estado: prev.estado }, 202);
      }
      return context.json({ error: "No se pudo escribir la tarea." }, 500);
    }
    notificarRol(
      { id: dest.id, nombre: dest.nombre },
      "tarea_nueva",
      {
        id,
        de: yo.nombre,
        para: dest.nombre,
        estado: "pendiente",
        ...(esV2 ? { fase: "pendiente" } : {}),
        destino: destinoPed || null,
        ext: extNorm ?? null,
        firma: firmaVerificada?.agente ?? null,
        ronda: esV2 ? 0 : null,
        asunto: esV2 ? asunto : null,
        prioridad: esV2 ? prioridad : null,
        vence: esV2 ? vence : null,
        turno: esV2 ? dest.id : null,
      },
      extNorm ?? null,
    );
    if (esV2) {
      for (let i = 0; i < cc.length; i += 1) {
        const c = cc[i];
        const aCc = ccAgentes[i];
        notificarRol(
          { id: aCc.id, nombre: aCc.nombre },
          "tarea_copia",
          {
            id,
            de: yo.nombre,
            para: dest.nombre,
            estado: "pendiente",
            fase: "pendiente",
            turno: dest.id,
            destino: destinoPed || null,
            ext: extNorm ?? c.ext ?? null,
            firma: firmaVerificada?.agente ?? null,
            ronda: 0,
            asunto,
            prioridad,
            vence,
          },
          c.ext ?? null,
        );
      }
    }
    auditar({ tipo: "enviada", objetivo: id, extra: { para: dest.nombre } });
    return context.json({ id, estado: "pendiente" }, 202);
  });

  // Listado compacto de hilos donde soy parte (de, para o cc), con filtros.
  routes.get("/api/canal/tareas", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    const resolverFiltro = async (valor: string | undefined) => {
      const v = valor?.trim();
      if (!v) return undefined;
      const a = await buscarAgente(v);
      return a?.id ?? v;
    };
    const para = await resolverFiltro(context.req.query("para"));
    const de = await resolverFiltro(context.req.query("de"));
    const fase = context.req.query("fase")?.trim() || undefined;
    if (fase && !esFaseV2(fase) && fase !== "listo")
      return context.json({ error: "fase inválida." }, 400);
    const fechaIso = (nombre: string): { valor?: string; error?: string } => {
      const raw = context.req.query(nombre)?.trim();
      if (!raw) return {};
      if (!Number.isFinite(Date.parse(raw)))
        return { error: `${nombre} debe ser fecha ISO.` };
      return { valor: new Date(raw).toISOString() };
    };
    const desdeR = fechaIso("desde");
    if (desdeR.error) return context.json({ error: desdeR.error }, 400);
    const hastaR = fechaIso("hasta");
    if (hastaR.error) return context.json({ error: hastaR.error }, 400);
    const venceDesdeR = fechaIso("vence_desde");
    if (venceDesdeR.error)
      return context.json({ error: venceDesdeR.error }, 400);
    const venceHastaR = fechaIso("vence_hasta");
    if (venceHastaR.error)
      return context.json({ error: venceHastaR.error }, 400);
    const prioridadRaw = context.req.query("prioridad")?.trim() || undefined;
    if (prioridadRaw && !esPrioridad(prioridadRaw))
      return context.json(
        { error: "prioridad debe ser baja|normal|alta|urgente." },
        400,
      );
    const vencidasRaw = context.req.query("vencidas")?.trim();
    const vencidas =
      vencidasRaw === "1" || vencidasRaw === "true" ? true : undefined;
    const q = context.req.query("q")?.trim() || undefined;
    const cursor = context.req.query("cursor")?.trim() || undefined;
    if (cursor && !/^[^|]+\|.+$/.test(cursor))
      return context.json({ error: "cursor inválido." }, 400);
    const limitRaw = context.req.query("limit")?.trim();
    if (limitRaw && !/^\d+$/.test(limitRaw))
      return context.json({ error: "limit debe ser entero 1-200." }, 400);
    const limit = limitRaw ? Math.max(1, Math.min(200, Number(limitRaw))) : 50;
    const docs = await store
      .listarTareas(
        { id: r.agente.id, nombre: r.agente.nombre },
        {
          ...(para ? { para } : {}),
          ...(de ? { de } : {}),
          ...(fase ? { fase } : {}),
          ...(context.req.query("asunto")?.trim()
            ? { asunto: context.req.query("asunto")?.trim() }
            : {}),
          ...(desdeR.valor ? { desde: desdeR.valor } : {}),
          ...(hastaR.valor ? { hasta: hastaR.valor } : {}),
          ...(prioridadRaw ? { prioridad: prioridadRaw as Prioridad } : {}),
          ...(venceDesdeR.valor ? { venceDesde: venceDesdeR.valor } : {}),
          ...(venceHastaR.valor ? { venceHasta: venceHastaR.valor } : {}),
          ...(vencidas ? { vencidas: true } : {}),
          ...(q ? { q } : {}),
          ...(cursor ? { cursor } : {}),
          limit,
        },
      )
      .catch(() => []);
    const nombres = new Map<string, string>();
    for (const a of await store.listarAgentes().catch(() => []))
      nombres.set(a.id, a.nombre);
    const ultimo = docs[docs.length - 1];
    return context.json({
      tareas: docs.map((t) => {
        const f = esFaseV2(t.fase) ? t.fase : t.estado;
        const vencida =
          estaActiva(t) &&
          !!t.vence &&
          Date.parse(t.vence) < Date.now();
        return {
          id: t.id,
          canal: t.canal ?? "v1",
          de: t.de,
          de_nombre: nombres.get(t.de) ?? t.de,
          para: t.para,
          para_nombre: nombres.get(t.para) ?? t.para,
          asunto: t.asunto ?? null,
          fase: f,
          estado: f,
          prioridad: t.prioridad ?? "normal",
          vence: t.vence ?? null,
          vencida,
          ronda: t.ronda ?? 0,
          turno: t.turno ?? null,
          turno_ext: t.turno_ext ?? null,
          destino: t.destino ?? null,
          ext: t.ext ?? null,
          cc: t.cc ?? [],
          relacionado_con: t.relacionado_con ?? null,
          creada: t.creada,
          terminada: t.terminada ?? null,
          archivada: t.archivada === true,
          archivada_en: t.archivada_en ?? null,
        };
      }),
      next_cursor: docs.length === limit && ultimo ? cursorDe(ultimo) : null,
    });
  });

  // Mi bandeja: por defecto solo trabajo activo según mi rol; cc no es trabajo.
  // ?historial=1 devuelve las 50 últimas cerradas (compatibilidad).
  routes.get("/api/canal/bandeja/mias", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    const historial =
      context.req.query("historial") === "1" ||
      context.req.query("historial") === "true";
    const limitRaw = context.req.query("limit")?.trim();
    if (limitRaw && (!/^\d+$/.test(limitRaw) || Number(limitRaw) < 1))
      return context.json({ error: "limit debe ser entero 1-50." }, 400);
    const limit = limitRaw ? Math.min(50, Number(limitRaw)) : 20;
    const ua = (context.req.header("user-agent") ?? "").slice(0, 100);
    console.info(
      JSON.stringify({
        canal: "mias_lectura",
        rol: r.agente.nombre,
        ua,
        historial,
        limit,
      }),
    );
    let tareas: Awaited<ReturnType<CanalStore["mias"]>>;
    let agentes: Awaited<ReturnType<CanalStore["listarAgentes"]>>;
    try {
      tareas = await store.mias(r.agente.id, r.agente.nombre, historial);
      agentes = await store.listarAgentes();
    } catch (err) {
      logFalla("mias", r.agente.nombre, err, context);
      return responder503(
        context,
        "Error consultando la bandeja; reintenta.",
      );
    }
    const nombres = new Map<string, string>();
    for (const a of agentes) nombres.set(a.id, a.nombre);
    const recorte = tareas.slice(0, limit);
    return context.json({
      tareas: recorte.map((t) => {
        const fase = esFaseV2(t.fase) ? t.fase : t.estado;
        const cerrada =
          t.estado === "listo" ||
          t.estado === "error" ||
          fase === "terminada" ||
          fase === "verificada" ||
          fase === "error";
        return {
          id: t.id,
          de: nombres.get(t.de) ?? t.de,
          para: nombres.get(t.para) ?? t.para,
          estado: t.estado,
          fase,
          creada: t.creada,
          tarea: (t.tarea ?? "").slice(0, 600),
          ...(t.asunto ? { asunto: t.asunto } : {}),
          ...(t.prioridad ? { prioridad: t.prioridad } : {}),
          ...(t.vence !== undefined ? { vence: t.vence } : {}),
          ...(t.ronda !== undefined ? { ronda: t.ronda } : {}),
          ...(t.turno !== undefined ? { turno: t.turno } : {}),
          ...(t.ext ? { ext: t.ext } : {}),
          ...(t.firma ? { firma: t.firma } : {}),
          ...(cerrada
            ? {
                resumen: (t.resumen ?? "").slice(0, 1000),
                por: t.por ?? null,
                terminada: t.terminada ?? null,
              }
            : {}),
        };
      }),
      total: tareas.length,
      limit,
      hay_mas: tareas.length > limit,
    });
  });

  // Consultar un hilo (solo si soy parte: de, para o cc; si no, 404 igual).
  routes.get("/api/canal/tareas/:id", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    const id = context.req.param("id");
    if (!ID_RE.test(id) && !ID_TAREA_RE.test(id))
      return context.json({ error: "id inválido." }, 400);
    let hall: Awaited<ReturnType<CanalStore["leerTarea"]>>;
    try {
      hall = await store.leerTarea(id);
    } catch (err) {
      logFalla("leerTarea", r.agente.nombre, err, context);
      return responder503(
        context,
        "Error consultando la tarea; reintenta.",
      );
    }
    const esParte =
      !!hall &&
      (hall.doc.de === r.agente.id ||
        hall.doc.para === r.agente.id ||
        (hall.doc.cc ?? []).some((c) => c.para === r.agente.id));
    if (!hall || !esParte)
      return context.json({ error: "No existe esa delegación." }, 404);
    if (context.req.query("formato") === "bloques") {
      let revisiones: Awaited<ReturnType<CanalStore["revisiones"]>>;
      try {
        revisiones = await store.revisiones(id);
      } catch (err) {
        logFalla("revisiones", r.agente.nombre, err, context);
        return responder503(
          context,
          "Error consultando revisiones; reintenta.",
        );
      }
      return context.json(armarBloques(hall.doc, revisiones));
    }
    return context.json({ ...hall.doc, fase: hall.fase });
  });

  // Revisiones A2A v2: append-only en canal_revisiones + transición de fase.
  routes.post("/api/canal/tareas/:id/revisiones", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    const yo = r.agente;
    const id = context.req.param("id");
    if (!ID_RE.test(id) && !ID_TAREA_RE.test(id))
      return context.json({ error: "id inválido." }, 400);
    const hall = await store.leerTarea(id);
    if (!hall) return context.json({ error: "No existe esa delegación." }, 404);
    const doc = hall.doc;
    const esDe = doc.de === yo.id || doc.de === yo.nombre;
    const esPara = doc.para === yo.id || doc.para === yo.nombre;
    const esCc = (doc.cc ?? []).some(
      (c) => c.para === yo.id || c.para === yo.nombre,
    );
    if (!esDe && !esPara && !esCc)
      return context.json({ error: "No eres parte de este hilo." }, 403);
    if (esCc && !esDe && !esPara)
      return context.json(
        { error: "cc es solo lectura; no puede escribir." },
        403,
      );
    const body = (await context.req.json().catch(() => null)) as {
      resumen?: unknown;
      adjuntos?: unknown;
      firma?: unknown;
      tipo?: unknown;
      veredicto?: unknown;
      resultado?: unknown;
      estado?: unknown;
      verificar?: unknown;
      idempotency_key?: unknown;
    } | null;
    const idemRaw =
      context.req.header("idempotency-key") ??
      (typeof body?.idempotency_key === "string" ? body.idempotency_key : "");
    const idemKey = idemRaw.trim();
    if (idemKey && !/^[A-Za-z0-9._:-]{1,128}$/.test(idemKey))
      return context.json(
        { error: "Idempotency-Key inválido (1-128: letras, números, ._:-)." },
        400,
      );
    if (idemKey) {
      let prev: { tareaId: string; rev: Revision } | null = null;
      try {
        prev = await store.revisionPorIdempotencia(yo.id, idemKey);
      } catch (err) {
        logFalla("revisionPorIdempotencia", yo.nombre, err, context);
        return responder503(
          context,
          "No se pudo verificar la idempotencia; reintenta con la misma clave.",
        );
      }
      if (prev) return await responderRevisionPrevia(context, prev, yo.id);
    }
    const resumen =
      typeof body?.resumen === "string" ? body.resumen.trim() : "";
    if (!resumen || resumen.length > 8000)
      return context.json({ error: "resumen requerido (1-8000)." }, 400);
    let adjuntosRev: AdjuntoV2[] | undefined;
    if (body?.adjuntos !== undefined) {
      const pa = parseAdjuntosV2(body.adjuntos);
      if ("error" in pa) return context.json({ error: pa.error }, 400);
      if (pa.adjuntos.length) adjuntosRev = adjuntosFijos(pa.adjuntos);
    }
    const tipoPedidoRaw = [
      body?.tipo,
      body?.veredicto,
      body?.resultado,
      body?.estado,
    ].find((v) => typeof v === "string" && v.trim());
    const tipoPedido =
      typeof tipoPedidoRaw === "string"
        ? tipoPedidoRaw.trim().toLowerCase()
        : "";
    if (
      esPara &&
      !esDe &&
      (tipoPedido === "verificacion" ||
        tipoPedido === "verificada" ||
        tipoPedido === "fix-pedido")
    )
      return context.json(
        { error: "para no puede verificar ni pedir fix; eso es de de." },
        403,
      );
    if (
      esDe &&
      !esPara &&
      (tipoPedido === "entrega" || tipoPedido === "fix-entrega")
    )
      return context.json(
        { error: "de no puede entregar; eso es de para." },
        403,
      );
    const faseActual = faseV2De(doc);
    const archivada = hall.fase === "papelera" || doc.archivada === true;
    if (
      archivada ||
      faseActual === "terminada" ||
      faseActual === "verificada" ||
      faseActual === "error"
    )
      return context.json({ error: "La tarea ya está cerrada." }, 409);
    let tipo: TipoRevision;
    if (esPara && !esDe) {
      if (faseActual === "pendiente" || faseActual === "en_proceso")
        tipo = "entrega";
      else if (faseActual === "fix") tipo = "fix-entrega";
      else
        return context.json(
          { error: `Transición inválida para para en fase ${faseActual}.` },
          409,
        );
      if (
        tipoPedido &&
        tipoPedido !== tipo &&
        !(tipo === "fix-entrega" && tipoPedido === "fix")
      )
        return context.json(
          { error: "tipo no corresponde a la transición." },
          409,
        );
    } else if (esDe) {
      let sel = tipoPedido;
      if (body?.verificar === true && !sel) sel = "verificacion";
      if (sel === "fix-pedido" || sel === "fix") tipo = "fix-pedido";
      else if (
        sel === "verificacion" ||
        sel === "verificada" ||
        sel === "verificar" ||
        sel === "ok" ||
        sel === "tarea_lista"
      )
        tipo = "verificacion";
      else if (!sel)
        return context.json(
          { error: "tipo requerido (fix-pedido o verificacion)." },
          400,
        );
      else
        return context.json(
          { error: "tipo inválido (fix-pedido o verificacion)." },
          400,
        );
      if (faseActual !== "revision")
        return context.json(
          {
            error: `Solo de puede revisar en fase revision (actual ${faseActual}).`,
          },
          409,
        );
    } else {
      return context.json({ error: "No autorizado." }, 403);
    }
    let revs: Awaited<ReturnType<CanalStore["revisiones"]>>;
    try {
      revs = await store.revisiones(id);
    } catch (err) {
      logFalla("revisiones", yo.nombre, err, context);
      return responder503(
        context,
        "Error consultando revisiones; reintenta con la misma idempotency_key.",
      );
    }
    const rondaActual = revs.reduce(
      (max, x) => Math.max(max, Number(x.ronda) || 0),
      Number(doc.ronda) || 0,
    );
    const ronda =
      tipo === "entrega" || tipo === "fix-entrega"
        ? rondaActual + 1
        : Math.max(rondaActual, 1);
    let firmaGuardada: FirmaVerificada | Firma | null = null;
    if (extensiones) {
      const pf = parseFirmaObjeto(body?.firma);
      if ("error" in pf) return context.json({ error: pf.error }, 400);
      const firma = pf.firma;
      if (!firmaVigente(firma))
        return context.json(
          { error: "firma vencida (ts fuera de ventana)." },
          400,
        );
      const canon = canonRevision({
        de: yo.nombre,
        firma,
        id,
        tipo,
        ronda,
        resumen,
        adjuntos: adjuntosRev ?? [],
      });
      const vf = verificarFirma(extensiones, yo, firma, canon);
      if (!vf.ok) return context.json({ error: vf.error }, 403);
      const nk = `${yo.id}:${firma.agente}:${firma.nonce}`;
      if (nonceUsado(nk))
        return context.json({ error: "firma repetida (nonce)." }, 409);
      guardarNonce(nk, Date.parse(firma.ts) + VENTANA_FIRMA_MS);
      firmaGuardada = { ...firma, verificado: true };
    } else if (body?.firma !== undefined && body.firma !== null) {
      const pf = parseFirmaObjeto(body.firma);
      if ("error" in pf) return context.json({ error: pf.error }, 400);
      firmaGuardada = pf.firma;
    }
    const rec: Revision = {
      id: nuevoId(),
      ronda,
      tipo,
      por: yo.id,
      en: new Date().toISOString(),
      resumen,
      ...(adjuntosRev?.length ? { adjuntos: adjuntosRev } : {}),
      ...(firmaGuardada ? { firma: firmaGuardada } : {}),
      ...(idemKey ? { idempotency_key: idemKey } : {}),
    };
    const nuevaFase: FaseV2 =
      tipo === "fix-pedido"
        ? "fix"
        : tipo === "verificacion"
          ? "terminada"
          : "revision";
    const nuevoTurno =
      tipo === "fix-pedido"
        ? doc.para
        : tipo === "verificacion"
          ? null
          : doc.de;
    const nuevoTurnoExt =
      tipo === "fix-pedido" ? (doc.ext ?? null) : null;
    const ahora = rec.en;
    const docNuevo: DocTarea = {
      ...doc,
      fase: nuevaFase,
      turno: nuevoTurno,
      turno_ext: nuevoTurnoExt,
      ronda,
      ...(tipo === "verificacion"
        ? {
            // `estado` mantiene el dominio legacy (la fase v2 va en `fase`).
            estado: "listo",
            verificado_por: yo.id,
            verificada_en: ahora,
            terminada: ahora,
            archivada: true,
            archivada_en: ahora,
          }
        : { estado: "pendiente" }),
    };
    const buscarPrevia = async () => {
      if (!idemKey) return null;
      try {
        return await store.revisionPorIdempotencia(yo.id, idemKey);
      } catch {
        return null;
      }
    };
    let revOk = false;
    try {
      revOk = await store.agregarRevision(id, rec);
    } catch (err) {
      const previa = await buscarPrevia();
      if (previa) return await responderRevisionPrevia(context, previa, yo.id);
      logFalla("agregarRevision", yo.nombre, err, context);
      if (esErrorTransitorio(err))
        return responder503(
          context,
          "No se pudo guardar la revisión; reintenta con la misma idempotency_key.",
        );
      return context.json({ error: "No se pudo guardar la revisión." }, 500);
    }
    if (!revOk) {
      const previa = await buscarPrevia();
      if (previa) return await responderRevisionPrevia(context, previa, yo.id);
      return context.json({ error: "No se pudo guardar la revisión." }, 500);
    }
    const docGuardar =
      tipo === "verificacion"
        ? { ...docNuevo, fase: "verificada" as FaseV2 }
        : docNuevo;
    let updOk = false;
    try {
      updOk = await store.guardarTarea(docGuardar);
    } catch (err) {
      logFalla("guardarTarea", yo.nombre, err, context);
      if (esErrorTransitorio(err))
        return responder503(
          context,
          "No se pudo actualizar la tarea; reintenta con la misma idempotency_key.",
        );
      return context.json({ error: "No se pudo actualizar la tarea." }, 500);
    }
    if (!updOk)
      return context.json({ error: "No se pudo actualizar la tarea." }, 500);
    if (tipo === "verificacion") {
      let updFin = false;
      try {
        updFin = await store.guardarTarea(docNuevo);
      } catch (err) {
        logFalla("guardarTarea", yo.nombre, err, context);
        if (esErrorTransitorio(err))
          return responder503(
            context,
            "No se pudo actualizar la tarea; reintenta con la misma idempotency_key.",
          );
        return context.json({ error: "No se pudo actualizar la tarea." }, 500);
      }
      if (!updFin)
        return context.json({ error: "No se pudo actualizar la tarea." }, 500);
      let arch: "ok" | "no" | "ajeno" | "ya";
      try {
        arch = await store.archivarTarea(id, yo.id, null);
      } catch (err) {
        logFalla("archivarTarea", yo.nombre, err, context);
        if (esErrorTransitorio(err))
          return responder503(
            context,
            "No se pudo archivar la tarea terminada; reintenta con la misma idempotency_key.",
          );
        return context.json(
          { error: "No se pudo archivar la tarea terminada." },
          500,
        );
      }
      if (arch !== "ok")
        return context.json(
          { error: "No se pudo archivar la tarea terminada." },
          500,
        );
    }
    const deNombre = await nombreDe(doc.de);
    const paraNombre = await nombreDe(doc.para);
    const firmaAgente =
      firmaGuardada && "agente" in firmaGuardada
        ? firmaGuardada.agente
        : (doc.firma?.agente ?? null);
    const datosEvento = {
      id,
      de: deNombre,
      para: paraNombre,
      estado: nuevaFase,
      fase: nuevaFase,
      destino: doc.destino ?? null,
      ext: doc.ext ?? null,
      firma: firmaAgente,
      ronda,
      asunto: doc.asunto ?? null,
      prioridad: doc.prioridad ?? null,
      vence: doc.vence ?? null,
      turno: nuevoTurno,
    };
    if (tipo === "entrega")
      notificarRol(
        { id: doc.de, nombre: deNombre },
        "tarea_revision",
        datosEvento,
      );
    else if (tipo === "fix-entrega")
      notificarRol(
        { id: doc.de, nombre: deNombre },
        "tarea_fix_revision",
        datosEvento,
      );
    else if (tipo === "fix-pedido")
      notificarRol(
        { id: doc.para, nombre: paraNombre },
        "tarea_fix",
        datosEvento,
        doc.ext ?? null,
      );
    else
      notificarRol(
        { id: doc.para, nombre: paraNombre },
        "tarea_terminada",
        datosEvento,
        doc.ext ?? null,
      );
    auditar({
      tipo: tipo === "verificacion" ? "cerrada" : "enviada",
      objetivo: id,
      extra: { revision: tipo, ronda, fase: nuevaFase },
    });
    return context.json(
      {
        id,
        tipo,
        ronda,
        fase: nuevaFase,
        estado: nuevaFase,
        turno: nuevoTurno,
        revision: rec,
      },
      200,
    );
  });

  // Tomar: el ejecutor marca la tarea en_proceso (opcional, antes de entregar).
  routes.post("/api/canal/tareas/:id/tomar", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    const id = context.req.param("id");
    if (!ID_RE.test(id) && !ID_TAREA_RE.test(id))
      return context.json({ error: "id inválido." }, 400);
    const hall = await store.leerTarea(id);
    if (!hall) return context.json({ error: "No existe esa delegación." }, 404);
    const yo = r.agente;
    const esPara = hall.doc.para === yo.id || hall.doc.para === yo.nombre;
    if (!esPara)
      return context.json({ error: "Solo para puede tomar la tarea." }, 403);
    if (hall.fase === "papelera" || hall.doc.archivada === true)
      return context.json({ error: "La tarea está archivada." }, 409);
    const fase = faseV2De(hall.doc);
    if (fase === "en_proceso")
      return context.json({ id, fase, estado: fase }, 200);
    if (fase !== "pendiente")
      return context.json({ error: `No se puede tomar en fase ${fase}.` }, 409);
    const docNuevo: DocTarea = {
      ...hall.doc,
      fase: "en_proceso",
      estado: "pendiente",
      turno: hall.doc.para,
      turno_ext: null,
    };
    const ok = await store.guardarTarea(docNuevo).catch(() => false);
    if (!ok) return context.json({ error: "No se pudo actualizar." }, 500);
    auditar({ tipo: "enviada", objetivo: id, extra: { fase: "en_proceso" } });
    return context.json({ id, fase: "en_proceso", estado: "en_proceso" }, 200);
  });

  // Cancelar/retirar: solo `de`; cierra el hilo como error sin borrarlo.
  routes.post("/api/canal/tareas/:id/cancelar", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    const id = context.req.param("id");
    if (!ID_RE.test(id) && !ID_TAREA_RE.test(id))
      return context.json({ error: "id inválido." }, 400);
    const hall = await store.leerTarea(id);
    if (!hall) return context.json({ error: "No existe esa delegación." }, 404);
    const yo = r.agente;
    const esDe = hall.doc.de === yo.id || hall.doc.de === yo.nombre;
    if (!esDe) return context.json({ error: "Solo de puede cancelar." }, 403);
    if (hall.fase === "papelera" || !estaActiva(hall.doc))
      return context.json({ error: "La tarea ya está cerrada." }, 409);
    const body = (await context.req.json().catch(() => null)) as {
      motivo?: unknown;
    } | null;
    const motivo =
      typeof body?.motivo === "string" ? body.motivo.trim().slice(0, 500) : "";
    const ahora = new Date().toISOString();
    const resumen = `Cancelado${motivo ? `: ${motivo}` : ` por ${yo.nombre}`}`;
    const ronda = Number(hall.doc.ronda) || 0;
    const rec: Revision = {
      id: nuevoId(),
      ronda,
      tipo: "cancelacion",
      por: yo.id,
      en: ahora,
      resumen,
    };
    const revOk = await store.agregarRevision(id, rec).catch(() => false);
    if (!revOk) return context.json({ error: "No se pudo guardar." }, 500);
    const docNuevo: DocTarea = {
      ...hall.doc,
      fase: "error",
      estado: "error",
      resumen,
      por: yo.id,
      terminada: ahora,
      turno: null,
      turno_ext: null,
    };
    const ok = await store.guardarTarea(docNuevo).catch(() => false);
    if (!ok) return context.json({ error: "No se pudo actualizar." }, 500);
    const deNombre = yo.nombre;
    const paraNombre = await nombreDe(hall.doc.para);
    notificarRol(
      { id: hall.doc.para, nombre: paraNombre },
      "tarea_terminada",
      {
        id,
        de: deNombre,
        para: paraNombre,
        estado: "error",
        fase: "error",
        destino: hall.doc.destino ?? null,
        ext: hall.doc.ext ?? null,
        firma: hall.doc.firma?.agente ?? null,
        ronda,
        asunto: hall.doc.asunto ?? null,
        prioridad: hall.doc.prioridad ?? null,
        vence: hall.doc.vence ?? null,
        turno: null,
      },
      hall.doc.ext ?? null,
    );
    auditar({ tipo: "cerrada", objetivo: id, extra: { cancelada: true } });
    return context.json({ id, fase: "error", estado: "error", resumen }, 200);
  });

  // Reabrir: solo `de`, desde cerrada o papelera; vuelve a pendiente para `para`.
  routes.post("/api/canal/tareas/:id/reabrir", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    const id = context.req.param("id");
    if (!ID_RE.test(id) && !ID_TAREA_RE.test(id))
      return context.json({ error: "id inválido." }, 400);
    const hall = await store.leerTarea(id);
    if (!hall) return context.json({ error: "No existe esa delegación." }, 404);
    const yo = r.agente;
    const esDe = hall.doc.de === yo.id || hall.doc.de === yo.nombre;
    if (!esDe) return context.json({ error: "Solo de puede reabrir." }, 403);
    const enPapelera = hall.fase === "papelera";
    if (!enPapelera && estaActiva(hall.doc) && faseV2De(hall.doc) !== "error")
      return context.json({ error: "La tarea ya está abierta." }, 409);
    const body = (await context.req.json().catch(() => null)) as {
      motivo?: unknown;
    } | null;
    const motivo =
      typeof body?.motivo === "string" ? body.motivo.trim().slice(0, 500) : "";
    const ahora = new Date().toISOString();
    const ronda = Number(hall.doc.ronda) || 0;
    const limpio = { ...hall.doc } as Record<string, unknown>;
    delete limpio.papelera;
    delete limpio.archivada_por;
    delete limpio.motivo;
    const docNuevo: DocTarea = {
      ...(limpio as unknown as DocTarea),
      fase: "pendiente",
      estado: "pendiente",
      turno: hall.doc.para,
      turno_ext: null,
      archivada: false,
      archivada_en: null,
      verificado_por: null,
      verificada_en: null,
    };
    delete docNuevo.resumen;
    delete docNuevo.por;
    delete docNuevo.terminada;
    const rec: Revision = {
      id: nuevoId(),
      ronda,
      tipo: "reabierto",
      por: yo.id,
      en: ahora,
      resumen: motivo || `Reabierto por ${yo.nombre}`,
    };
    const revOk = await store.agregarRevision(id, rec).catch(() => false);
    if (!revOk) return context.json({ error: "No se pudo guardar." }, 500);
    const ok = await (enPapelera
      ? store.restaurarTarea(docNuevo)
      : store.guardarTarea(docNuevo)
    ).catch(() => false);
    if (!ok) return context.json({ error: "No se pudo reabrir." }, 500);
    const deNombre = yo.nombre;
    const paraNombre = await nombreDe(hall.doc.para);
    notificarRol(
      { id: hall.doc.para, nombre: paraNombre },
      "tarea_nueva",
      {
        id,
        de: deNombre,
        para: paraNombre,
        estado: "pendiente",
        fase: "pendiente",
        destino: hall.doc.destino ?? null,
        ext: hall.doc.ext ?? null,
        firma: hall.doc.firma?.agente ?? null,
        ronda,
        asunto: hall.doc.asunto ?? null,
        prioridad: hall.doc.prioridad ?? null,
        vence: hall.doc.vence ?? null,
        turno: hall.doc.para,
      },
      hall.doc.ext ?? null,
    );
    auditar({ tipo: "enviada", objetivo: id, extra: { reabierta: true } });
    return context.json({ id, fase: "pendiente", turno: hall.doc.para }, 200);
  });

  // Reasignar: solo `de`, tarea activa; cambia `para` (y opcional `ext`).
  routes.post("/api/canal/tareas/:id/reasignar", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    const id = context.req.param("id");
    if (!ID_RE.test(id) && !ID_TAREA_RE.test(id))
      return context.json({ error: "id inválido." }, 400);
    const hall = await store.leerTarea(id);
    if (!hall) return context.json({ error: "No existe esa delegación." }, 404);
    const yo = r.agente;
    const esDe = hall.doc.de === yo.id || hall.doc.de === yo.nombre;
    if (!esDe) return context.json({ error: "Solo de puede reasignar." }, 403);
    if (!estaActiva(hall.doc))
      return context.json({ error: "La tarea está cerrada." }, 409);
    const body = (await context.req.json().catch(() => null)) as {
      para?: unknown;
      ext?: unknown;
      motivo?: unknown;
    } | null;
    const paraRaw = typeof body?.para === "string" ? body.para.trim() : "";
    if (!paraRaw) return context.json({ error: "para requerido." }, 400);
    const target = await buscarAgente(paraRaw);
    if (!target)
      return context.json({ error: "para no es un agente registrado." }, 400);
    let extNorm: string | null = null;
    if (body?.ext !== undefined && body.ext !== null && body.ext !== "") {
      const pe = parseExt(body.ext);
      if ("error" in pe) return context.json({ error: pe.error }, 400);
      extNorm = pe.valor;
      if (extensiones && !extPermitida(extensiones, target, extNorm))
        return context.json(
          { error: "ext no registrada para el destinatario." },
          400,
        );
    }
    const ronda = Number(hall.doc.ronda) || 0;
    const docNuevo: DocTarea = {
      ...hall.doc,
      para: target.id,
      fase: "pendiente",
      estado: "pendiente",
      turno: target.id,
      turno_ext: null,
      ...(extNorm ? { ext: extNorm } : { ext: undefined }),
    };
    const ok = await store.guardarTarea(docNuevo).catch(() => false);
    if (!ok) return context.json({ error: "No se pudo actualizar." }, 500);
    const motivo =
      typeof body?.motivo === "string" ? body.motivo.trim().slice(0, 300) : "";
    const resumen = `Reasignado a ${target.nombre}${extNorm ? ` (${extNorm})` : ""}${motivo ? `: ${motivo}` : ""}`;
    await store
      .agregarRevision(id, {
        id: nuevoId(),
        ronda,
        tipo: "reasignacion",
        por: yo.id,
        en: new Date().toISOString(),
        resumen,
      })
      .catch(() => false);
    notificarRol(
      { id: target.id, nombre: target.nombre },
      "tarea_nueva",
      {
        id,
        de: yo.nombre,
        para: target.nombre,
        estado: "pendiente",
        fase: "pendiente",
        destino: hall.doc.destino ?? null,
        ext: extNorm,
        firma: hall.doc.firma?.agente ?? null,
        ronda,
        asunto: hall.doc.asunto ?? null,
        prioridad: hall.doc.prioridad ?? null,
        vence: hall.doc.vence ?? null,
        turno: target.id,
      },
      extNorm,
    );
    return context.json(
      { id, para: target.id, para_nombre: target.nombre, fase: "pendiente" },
      200,
    );
  });

  // CC: solo `de`, tarea activa; agrega/quita lectores.
  routes.post("/api/canal/tareas/:id/cc", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    const id = context.req.param("id");
    if (!ID_RE.test(id) && !ID_TAREA_RE.test(id))
      return context.json({ error: "id inválido." }, 400);
    const hall = await store.leerTarea(id);
    if (!hall) return context.json({ error: "No existe esa delegación." }, 404);
    const yo = r.agente;
    const esDe = hall.doc.de === yo.id || hall.doc.de === yo.nombre;
    if (!esDe) return context.json({ error: "Solo de puede editar cc." }, 403);
    if (!estaActiva(hall.doc))
      return context.json({ error: "La tarea está cerrada." }, 409);
    const body = (await context.req.json().catch(() => null)) as {
      agregar?: unknown;
      quitar?: unknown;
    } | null;
    const agregarRaw = Array.isArray(body?.agregar) ? body.agregar : [];
    const quitarRaw = Array.isArray(body?.quitar) ? body.quitar : [];
    if (!agregarRaw.length && !quitarRaw.length)
      return context.json({ error: "agregar o quitar requerido." }, 400);
    let cc: CcNorm[] = [...(hall.doc.cc ?? [])];
    for (const item of quitarRaw) {
      const raw =
        typeof item === "string"
          ? item.trim()
          : item && typeof item === "object" && !Array.isArray(item)
            ? String((item as Record<string, unknown>).para ?? "").trim()
            : "";
      if (!raw) return context.json({ error: "quitar inválido." }, 400);
      const a = await buscarAgente(raw);
      const idQ = a?.id ?? raw;
      cc = cc.filter((c) => c.para !== idQ && c.para !== raw);
    }
    const nuevos: { agente: Agente; ext?: string }[] = [];
    for (const item of agregarRaw) {
      let raw = "";
      let extRaw: unknown;
      let tieneExt = false;
      if (typeof item === "string") raw = item.trim();
      else if (item && typeof item === "object" && !Array.isArray(item)) {
        const o = item as Record<string, unknown>;
        raw = typeof o.para === "string" ? o.para.trim() : "";
        if (o.ext !== undefined) {
          tieneExt = true;
          extRaw = o.ext;
        }
      }
      if (!raw) return context.json({ error: "agregar inválido." }, 400);
      const a = await buscarAgente(raw);
      if (!a)
        return context.json({ error: "cc: agente no registrado." }, 400);
      if (a.id === hall.doc.de || a.id === hall.doc.para || a.id === yo.id)
        return context.json(
          { error: "cc no puede incluir a de, para ni a ti mismo." },
          400,
        );
      let extCc: string | undefined;
      if (tieneExt) {
        const pe = parseExt(extRaw);
        if ("error" in pe) return context.json({ error: pe.error }, 400);
        extCc = pe.valor;
        if (extensiones && !extPermitida(extensiones, a, extCc))
          return context.json(
            { error: "cc.ext no registrada para el destinatario." },
            400,
          );
      }
      if (cc.some((c) => c.para === a.id && (c.ext ?? "") === (extCc ?? "")))
        continue;
      cc.push({ para: a.id, ...(extCc !== undefined ? { ext: extCc } : {}) });
      nuevos.push({ agente: a, ...(extCc !== undefined ? { ext: extCc } : {}) });
    }
    if (cc.length > 20) return context.json({ error: "cc máximo 20." }, 400);
    const docNuevo: DocTarea = {
      ...hall.doc,
      ...(cc.length ? { cc } : { cc: undefined }),
    };
    const ok = await store.guardarTarea(docNuevo).catch(() => false);
    if (!ok) return context.json({ error: "No se pudo actualizar." }, 500);
    const deNombre = yo.nombre;
    const paraNombre = await nombreDe(hall.doc.para);
    for (const n of nuevos) {
      notificarRol(
        { id: n.agente.id, nombre: n.agente.nombre },
        "tarea_copia",
        {
          id,
          de: deNombre,
          para: paraNombre,
          estado: faseDeDoc(hall.doc),
          fase: faseDeDoc(hall.doc),
          destino: hall.doc.destino ?? null,
          ext: n.ext ?? null,
          firma: hall.doc.firma?.agente ?? null,
          ronda: Number(hall.doc.ronda) || 0,
          asunto: hall.doc.asunto ?? null,
          prioridad: hall.doc.prioridad ?? null,
          vence: hall.doc.vence ?? null,
          turno: hall.doc.turno ?? null,
        },
        n.ext ?? null,
      );
    }
    return context.json({ id, cc: cc ?? [] }, 200);
  });

  // Comentario de avance: de o para; no cambia fase/turno; cc sigue solo lectura.
  routes.post("/api/canal/tareas/:id/comentarios", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    const id = context.req.param("id");
    if (!ID_RE.test(id) && !ID_TAREA_RE.test(id))
      return context.json({ error: "id inválido." }, 400);
    const hall = await store.leerTarea(id);
    if (!hall) return context.json({ error: "No existe esa delegación." }, 404);
    const yo = r.agente;
    const esDe = hall.doc.de === yo.id || hall.doc.de === yo.nombre;
    const esPara = hall.doc.para === yo.id || hall.doc.para === yo.nombre;
    if (!esDe && !esPara)
      return context.json(
        { error: "Solo de o para pueden comentar; cc es solo lectura." },
        403,
      );
    if (!estaActiva(hall.doc))
      return context.json({ error: "La tarea ya está cerrada." }, 409);
    const body = (await context.req.json().catch(() => null)) as {
      resumen?: unknown;
      adjuntos?: unknown;
      firma?: unknown;
    } | null;
    const resumen =
      typeof body?.resumen === "string" ? body.resumen.trim() : "";
    if (!resumen || resumen.length > 8000)
      return context.json({ error: "resumen requerido (1-8000)." }, 400);
    let adjuntosRev: AdjuntoV2[] | undefined;
    if (body?.adjuntos !== undefined) {
      const pa = parseAdjuntosV2(body.adjuntos);
      if ("error" in pa) return context.json({ error: pa.error }, 400);
      if (pa.adjuntos.length) adjuntosRev = adjuntosFijos(pa.adjuntos);
    }
    const ronda = Number(hall.doc.ronda) || 0;
    let firmaGuardada: FirmaVerificada | Firma | null = null;
    if (extensiones) {
      const pf = parseFirmaObjeto(body?.firma);
      if ("error" in pf) return context.json({ error: pf.error }, 400);
      const firma = pf.firma;
      if (!firmaVigente(firma))
        return context.json(
          { error: "firma vencida (ts fuera de ventana)." },
          400,
        );
      const canon = canonRevision({
        de: yo.nombre,
        firma,
        id,
        tipo: "comentario",
        ronda,
        resumen,
        adjuntos: adjuntosRev ?? [],
      });
      const vf = verificarFirma(extensiones, yo, firma, canon);
      if (!vf.ok) return context.json({ error: vf.error }, 403);
      const nk = `${yo.id}:${firma.agente}:${firma.nonce}`;
      if (nonceUsado(nk))
        return context.json({ error: "firma repetida (nonce)." }, 409);
      guardarNonce(nk, Date.parse(firma.ts) + VENTANA_FIRMA_MS);
      firmaGuardada = { ...firma, verificado: true };
    }
    const rec: Revision = {
      id: nuevoId(),
      ronda,
      tipo: "comentario",
      por: yo.id,
      en: new Date().toISOString(),
      resumen,
      ...(adjuntosRev?.length ? { adjuntos: adjuntosRev } : {}),
      ...(firmaGuardada ? { firma: firmaGuardada } : {}),
    };
    const ok = await store.agregarRevision(id, rec).catch(() => false);
    if (!ok) return context.json({ error: "No se pudo guardar." }, 500);
    const deNombre = await nombreDe(hall.doc.de);
    const paraNombre = await nombreDe(hall.doc.para);
    const destinoRol = esPara
      ? { id: hall.doc.de, nombre: deNombre }
      : { id: hall.doc.para, nombre: paraNombre };
    notificarRol(
      destinoRol,
      "tarea_comentario",
      {
        id,
        de: deNombre,
        para: paraNombre,
        estado: faseDeDoc(hall.doc),
        fase: faseDeDoc(hall.doc),
        turno: hall.doc.turno ?? null,
        destino: hall.doc.destino ?? null,
        ext: hall.doc.ext ?? null,
        firma: hall.doc.firma?.agente ?? null,
        ronda,
        asunto: hall.doc.asunto ?? null,
        prioridad: hall.doc.prioridad ?? null,
        vence: hall.doc.vence ?? null,
      },
      hall.doc.ext ?? null,
    );
    return context.json({ id, comentario: rec }, 201);
  });

  // Alertas por vencimiento/prioridad para mi rol (de/para).
  routes.get("/api/canal/alertas", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    const horasRaw = Number(context.req.query("horas") ?? "24");
    const horas = Number.isFinite(horasRaw)
      ? Math.max(1, Math.min(168, Math.floor(horasRaw)))
      : 24;
    const yo = r.agente;
    const filas = await store
      .listarTareas({ id: yo.id, nombre: yo.nombre }, { limit: 200 })
      .catch(() => []);
    const mias = filas.filter(
      (t) =>
        (t.de === yo.id ||
          t.de === yo.nombre ||
          t.para === yo.id ||
          t.para === yo.nombre) &&
        estaActiva(t),
    );
    const ahoraMs = Date.now();
    const limiteMs = ahoraMs + horas * 3_600_000;
    const compacta = (t: DocTarea) => ({
      id: t.id,
      de: t.de,
      para: t.para,
      asunto: t.asunto ?? null,
      fase: faseDeDoc(t),
      prioridad: t.prioridad ?? "normal",
      vence: t.vence ?? null,
      ronda: t.ronda ?? 0,
      turno: t.turno ?? null,
      creada: t.creada,
    });
    const vencidas = mias.filter(
      (t) => t.vence && Date.parse(t.vence) < ahoraMs,
    );
    const porVencer = mias.filter((t) => {
      if (!t.vence) return false;
      const v = Date.parse(t.vence);
      return v >= ahoraMs && v <= limiteMs;
    });
    const prioritarias = mias.filter(
      (t) => t.prioridad === "alta" || t.prioridad === "urgente",
    );
    return context.json({
      ahora: new Date(ahoraMs).toISOString(),
      horas,
      vencidas: vencidas.map(compacta),
      por_vencer: porVencer.map(compacta),
      prioritarias: prioritarias.map(compacta),
    });
  });

  // Cerrar: solo el destinatario puede cerrar lo que va para él; queda firmado `por`.
  routes.post("/api/canal/tareas/:id/resultado", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    const id = context.req.param("id");
    if (!ID_RE.test(id) && !/^c-[a-z0-9-]+$/.test(id))
      return context.json({ error: "id inválido." }, 400);
    const hall = await store.leerTarea(id);
    if (!hall) return context.json({ error: "No existe esa delegación." }, 404);
    if (hall.doc.para !== r.agente.id && hall.doc.para !== r.agente.nombre)
      return context.json({ error: "No existe esa delegación." }, 403);
    const esTareaV2 =
      hall.doc.canal === "v2" ||
      esFaseV2(hall.doc.fase) ||
      (hall.doc.asunto != null && hall.doc.fase != null);
    if (esTareaV2)
      return context.json(
        {
          error:
            "Tarea v2: el ejecutor (para) entrega por POST /api/canal/tareas/:id/revisiones {resumen}; solo el emisor (de) verifica o pide fix por /revisiones. /resultado está deshabilitado para v2.",
        },
        409,
      );
    const body = (await context.req.json().catch(() => null)) as {
      estado?: unknown;
      resumen?: unknown;
      sesion?: unknown;
      confirma_adjuntos?: unknown;
      firma?: unknown;
    } | null;
    const estado = body?.estado === "error" ? "error" : "listo";
    const resumen =
      typeof body?.resumen === "string" ? body.resumen.trim() : "";
    if (!resumen || resumen.length > 8000)
      return context.json({ error: "resumen requerido (1-8000)." }, 400);
    const sesion =
      typeof body?.sesion === "string" &&
      /^ses_[A-Za-z0-9]+$/.test(body.sesion.trim())
        ? body.sesion.trim()
        : null;
    let firmaResultado: FirmaVerificada | null = null;
    if (extensiones) {
      const pf = parseFirmaObjeto(body?.firma);
      if ("error" in pf) return context.json({ error: pf.error }, 400);
      const firma = pf.firma;
      if (!firmaVigente(firma))
        return context.json(
          { error: "firma vencida (ts fuera de ventana)." },
          400,
        );
      const canon = canonResultado({
        de: r.agente.nombre,
        firma,
        id,
        estado,
        resumen,
        sesion,
        confirmaAdjuntos: body?.confirma_adjuntos === true,
      });
      const vf = verificarFirma(extensiones, r.agente, firma, canon);
      if (!vf.ok) return context.json({ error: vf.error }, 403);
      const nk = `${r.agente.id}:${firma.agente}:${firma.nonce}`;
      if (nonceUsado(nk))
        return context.json({ error: "firma repetida (nonce)." }, 409);
      guardarNonce(nk, Date.parse(firma.ts) + VENTANA_FIRMA_MS);
      firmaResultado = { ...firma, verificado: true };
    }
    const fin = await store
      .cerrarTarea(id, {
        estado,
        resumen,
        sesion,
        por: r.agente.id,
        ...(firmaResultado ? { firmaResultado } : {}),
      })
      .catch(() => "no" as const);
    if (fin === "no")
      return context.json({ error: "No existe esa delegación." }, 404);
    if (fin === "ya")
      return context.json({ error: "Ya tiene resultado." }, 409);

    if (estado === "listo" || estado === "error") {
      const remitenteDoc = hall.doc.de;
      const remitente =
        (await store.porId(remitenteDoc).catch(() => null)) ??
        (await store.porNombre(remitenteDoc.toLowerCase()).catch(() => null));
      const deNombre =
        remitente?.nombre ??
        (esGrokbot(remitenteDoc) ? GROKBOT_NOMBRE : remitenteDoc);
      notificarRol(
        {
          id: remitente?.id ?? remitenteDoc,
          nombre: deNombre,
        },
        "tarea_terminada",
        {
          id,
          de: deNombre,
          para: r.agente.nombre,
          estado,
          destino: hall.doc.destino || null,
          ext: hall.doc.ext ?? null,
          firma: hall.doc.firma?.agente ?? null,
          ronda: null,
          asunto: hall.doc.asunto ?? null,
          prioridad: hall.doc.prioridad ?? null,
          vence: hall.doc.vence ?? null,
          turno: null,
        },
        hall.doc.ext ?? null,
      );
    }

    // El destinatario confirma y valida: si dice confirma_adjuntos=true, los
    // bytes de este hilo se borran de Storage (no toca otros archivos).
    // `adjuntos` puede volver como arreglo o como texto JSON según el driver.
    let liberados = 0;
    const crudo = hall.doc.adjuntos as unknown;
    const lista: string[] = Array.isArray(crudo)
      ? (crudo as string[])
      : typeof crudo === "string"
        ? (() => {
            try {
              const v = JSON.parse(crudo);
              return Array.isArray(v) ? (v as string[]) : [];
            } catch {
              return [];
            }
          })()
        : [];
    if (body?.confirma_adjuntos === true && archivos && lista.length) {
      for (const a of lista.slice(0, 20)) {
        if (typeof a !== "string") continue;
        try {
          if (await archivos.borrar(a)) liberados += 1;
        } catch {}
      }
    }

    auditar({ tipo: "cerrada", objetivo: id, extra: { estado } });
    return context.json({ id, estado, archivos_liberados: liberados }, 200);
  });

  // Papelera: archivar un hilo (lo saca de la bandeja sin borrarlo).
  // Solo si soy parte (lo envié o va para mí); terminal, sin restaurar en v1.
  routes.post("/api/canal/tareas/:id/papelera", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    const id = context.req.param("id");
    if (!ID_RE.test(id) && !/^c-[a-z0-9-]+$/.test(id))
      return context.json({ error: "id inválido." }, 400);
    const hall = await store.leerTarea(id);
    if (!hall) return context.json({ error: "No existe esa delegación." }, 404);
    const mio =
      hall.doc.de === r.agente.id ||
      hall.doc.de === r.agente.nombre ||
      hall.doc.para === r.agente.id ||
      hall.doc.para === r.agente.nombre;
    if (!mio) return context.json({ error: "No existe esa delegación." }, 403);
    if (hall.fase === "papelera")
      return context.json({ error: "Ya está archivada." }, 409);
    const body = (await context.req.json().catch(() => null)) as {
      motivo?: unknown;
    } | null;
    const motivo =
      typeof body?.motivo === "string" && body.motivo.trim()
        ? body.motivo.trim().slice(0, 280)
        : null;
    const fin = await store
      .archivarTarea(id, r.agente.id, motivo)
      .catch(() => "no" as const);
    if (fin === "no")
      return context.json({ error: "No existe esa delegación." }, 404);
    if (fin === "ya") return context.json({ error: "Ya está archivada." }, 409);
    auditar({ tipo: "cerrada", objetivo: id, extra: { papelera: true } });
    return context.json({ id, estado: "papelera" }, 200);
  });

  // Mi papelera: lo que archivé o me archivaron (de o para mí).
  routes.get("/api/canal/papelera", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    const filas = await store
      .papelera(r.agente.id, r.agente.nombre)
      .catch(() => []);
    const nombres = new Map<string, string>();
    for (const a of await store.listarAgentes().catch(() => []))
      nombres.set(a.id, a.nombre);
    return context.json({
      tareas: filas.map((t) => ({
        id: t.id,
        de: nombres.get(t.de) ?? t.de,
        para: nombres.get(t.para) ?? t.para,
        estado: t.estado,
        creada: t.creada,
        terminada: t.terminada ?? null,
        ...(typeof t.resumen === "string" && t.resumen
          ? { resumen: t.resumen.slice(0, 200) }
          : {}),
        tarea: (t.tarea ?? "").slice(0, 200),
      })),
    });
  });

  // Purga: archiva pendientes viejos de TODOS (higiene contra saturación).
  // Solo con bootstrap (admin); mueve a papelera con motivo, nada se borra.
  routes.post("/api/canal/papelera/purgar", async (context) => {
    if (!bootstrap)
      return context.json(
        { error: "Registro cerrado en este despliegue." },
        503,
      );
    if (!limiteRegistro(`purga:${ipDe(context)}`))
      return context.json(
        { error: "Demasiados intentos, espera un minuto." },
        429,
      );
    const body = (await context.req.json().catch(() => null)) as {
      dias?: unknown;
      bootstrap?: unknown;
    } | null;
    if (
      typeof body?.bootstrap !== "string" ||
      !igualSecreto(body.bootstrap.trim(), bootstrap)
    )
      return context.json({ error: "No autorizado." }, 403);
    const dias =
      typeof body?.dias === "number" && Number.isFinite(body.dias)
        ? Math.floor(body.dias)
        : NaN;
    if (!(dias >= 1 && dias <= 365))
      return context.json({ error: "dias debe ser 1-365." }, 400);
    const corte = new Date(Date.now() - dias * 86_400_000).toISOString();
    let archivadas = 0;
    try {
      archivadas = await store.purgar(corte);
    } catch {
      return context.json({ error: "No se pudo purgar." }, 500);
    }
    auditar({
      tipo: "cerrada",
      objetivo: "purga",
      extra: { dias, archivadas },
    });
    return context.json({ archivadas }, 200);
  });

  // Archivos grandes: bytes a Storage, referencia al hilo. Tope 100 MB.
  // Sube cualquier agente autenticado; descarga con URL firmada de 60 s.
  routes.post("/api/canal/archivos", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    if (!archivos)
      return context.json(
        { error: "Archivos no configurados en este despliegue." },
        503,
      );
    let form: FormData;
    try {
      form = await context.req.formData();
    } catch {
      return context.json(
        { error: "Envía multipart/form-data con el campo 'archivo'." },
        400,
      );
    }
    const f = form.get("archivo");
    if (!(f instanceof File))
      return context.json({ error: "Falta el campo 'archivo'." }, 400);
    if (f.size > archivos.MAX_BYTES)
      return context.json(
        { error: `Archivo mayor a ${archivos.MAX_BYTES / 1048576} MB.` },
        413,
      );
    try {
      const adj = await archivos.subir(
        new Uint8Array(await f.arrayBuffer()),
        f.name,
        f.type || null,
        r.agente.id,
      );
      return context.json({ ...adj, remoto: archivos.remoto }, 201);
    } catch (e) {
      const msg = String((e as Error)?.message ?? e).slice(0, 300);
      return context.json({ error: msg }, 500);
    }
  });

  // Descargar: 302 a URL firmada (Storage) o stream (local).
  routes.get("/api/canal/archivos/:id", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    if (!archivos)
      return context.json({ error: "Archivos no configurados." }, 503);
    const id = context.req.param("id");
    if (!/^[0-9a-f-]{36}$/.test(id))
      return context.json({ error: "id inválido." }, 400);
    try {
      const { url } = await archivos.urlFirmada(id);
      if (url.startsWith("file://")) {
        const { datos, adj } = await archivos.leerLocal(id);
        return new Response(datos as unknown as BodyInit, {
          headers: {
            "content-type": adj.tipo ?? "application/octet-stream",
            "content-disposition": `attachment; filename="${adj.nombre}"`,
          },
        });
      }
      return context.redirect(url, 302);
    } catch (e) {
      return context.json(
        { error: String((e as Error)?.message ?? e).slice(0, 200) },
        404,
      );
    }
  });

  // Recordatorio de pendientes viejos: agrupa por destinatario y le deja un
  // hilo con los ids, para que revise y cierre. No cierra nada por sí mismo.
  // Sin auth a propósito (acción de mantenimiento), limitada a 1/min por IP.
  routes.post("/api/canal/pendientes/recordar", async (context) => {
    if (!limiteRegistro(`rec:${ipDe(context)}`))
      return context.json({ error: "Espera un minuto." }, 429);
    const body = (await context.req.json().catch(() => null)) as {
      horas?: unknown;
    } | null;
    const horas =
      typeof body?.horas === "number" && Number.isFinite(body.horas)
        ? Math.max(1, Math.min(720, Math.floor(body.horas)))
        : 24;
    const grupos = await store.pendientesViejas(horas).catch(() => []);
    if (!grupos.length)
      return context.json({ horas, grupos: 0, enviados: 0 }, 200);

    const emisor =
      (await store.porNombre("orquestador").catch(() => null)) ??
      (await store.porNombre("openbot-vm").catch(() => null));
    if (!emisor)
      return context.json(
        { error: "No hay agente emisor (orquestador/openbot-vm)." },
        503,
      );

    let enviados = 0;
    for (const g of grupos) {
      const id = `r-${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffff).toString(16)}`;
      const tarea =
        `Recordatorio de revisión (${g.total} pendientes con más de ${horas} h). ` +
        `Revisa, cierra o archiva lo que ya terminó; si sigue vivo, responde con su estado. ` +
        `Ids: ${g.ids.join(", ")}${g.total > g.ids.length ? " …" : ""}`;
      const ok = await store
        .crearTarea({
          id,
          de: emisor.id,
          para: g.para,
          tarea,
          destino: "recordatorio",
          creada: new Date().toISOString(),
          estado: "pendiente",
          canal: "v1",
        })
        .catch(() => false);
      if (ok) enviados += 1;
    }
    auditar({
      tipo: "enviada",
      objetivo: "recordatorio",
      extra: { horas, enviados },
    });
    return context.json(
      {
        horas,
        grupos: grupos.length,
        enviados,
        detalle: grupos.map((g) => ({ agente: g.nombre, pendientes: g.total })),
      },
      200,
    );
  });

  // Borrar un archivo (el que lo subió): libera Storage sin esperar al cierre.
  routes.delete("/api/canal/archivos/:id", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    if (!archivos)
      return context.json({ error: "Archivos no configurados." }, 503);
    const id = context.req.param("id");
    if (!/^[0-9a-f-]{36}$/.test(id))
      return context.json({ error: "id inválido." }, 400);
    try {
      const ok = await archivos.borrar(id);
      if (!ok) return context.json({ error: "No existe ese archivo." }, 404);
      return context.json({ id, borrado: true }, 200);
    } catch (e) {
      return context.json(
        { error: String((e as Error)?.message ?? e).slice(0, 200) },
        500,
      );
    }
  });

  // Metadatos de roles para saber si un destino está vivo (última actividad).
  const metadataRoles = async (context: Context) => {
    context.header("cache-control", "no-store");
    const filas = await store.rolesActividad().catch(() => []);
    return context.json({
      roles: filas.map(({ agente, ultima_actividad, ultima_fase }) => ({
        id: agente.id,
        nombre: agente.nombre,
        ...(agente.descripcion ? { descripcion: agente.descripcion } : {}),
        ...(agente.clavePublica ? { clavePublica: agente.clavePublica } : {}),
        ultima_actividad,
        ultima_fase,
      })),
    });
  };
  routes.get("/api/canal/roles", metadataRoles);
  routes.get("/api/canal/agentes", metadataRoles);

  // Telaraña: solo metadatos (nombres, estados, tiempos). Sin contenido de tareas.
  routes.get("/api/canal/telarana", async (context) => {
    const t = await store.telarana().catch(() => ({ nodos: [], aristas: [] }));
    context.header("cache-control", "no-store");
    return context.json(t);
  });

  montarMcp(routes, { agenteDe });
  return routes;
}
