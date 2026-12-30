#!/usr/bin/env bun
/**
 * Listener push del canal (Supabase Realtime Broadcast privado, saliente).
 *
 * Se une al canal privado `canal:<sha256(token del rol)>` con RLS y escucha
 * SOLO dos eventos mínimos: tarea_nueva y cambio_estado. Pide el detalle por
 * REST solo cuando lo necesita. Sincroniza pendientes por REST al arrancar y
 * al reconectarse (SUBSCRIBED tras caída); sin polling periódico. Heartbeat
 * propio con reconexión backoff. Sin webhook ni puertos abiertos.
 *
 * Configuración: plataforma/bandeja/.realtime-<rol>.env (chmod 600)
 *   SUPABASE_URL=https://<ref>.supabase.co
 *   SUPABASE_ANON_KEY=<llave publica anon/publishable>
 *   CANAL_TOKEN_FILE=./.token-opencode-maquinados
 *   ROL=opencode-maquinados
 *   WORKDIR=.../Base/LaboratorioREA
 *   OPENCODE_BIN=...
 *   SESION=ses_...            (opcional; sin ella abre hilo nuevo)
 *   DESTINO_PREFIX=procesar-  (default)
 *   DRY=1                     (solo registra, no ejecuta)
 *
 * Uso: bun realtime-canal.ts
 */
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const AQUI = dirname(fileURLToPath(import.meta.url));

function cargarEnv(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(path)) return out;
  for (const linea of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(linea);
    if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

const cfg = cargarEnv(process.env.REALTIME_ENV ?? join(AQUI, ".realtime-canal.env"));
const SUPABASE_URL = (process.env.SUPABASE_URL ?? cfg.SUPABASE_URL ?? "").replace(/\/$/, "");
const SUPABASE_ANON_KEY = (process.env.SUPABASE_ANON_KEY ?? cfg.SUPABASE_ANON_KEY ?? "").trim();
const TOKEN_FILE = resolve(AQUI, cfg.CANAL_TOKEN_FILE ?? ".token-opencode-maquinados");
const ROL = cfg.ROL ?? "opencode-maquinados";
const WORKDIR = cfg.WORKDIR ?? resolve(AQUI, "..", "..", "LaboratorioREA");
const OPENCODE_BIN = cfg.OPENCODE_BIN ?? "";
const SESION = (cfg.SESION ?? "").trim();
const PASSWORD = (cfg.OPENCODE_PASSWORD ?? process.env.OPENCODE_PASSWORD ?? "").trim();
const PREFIJO = cfg.DESTINO_PREFIX ?? "procesar-";
const ESCUCHAR_TODO = false && ["1", "true", "yes"].includes(
  String(cfg.ESCUCHAR_TODO ?? process.env.ESCUCHAR_TODO ?? "").toLowerCase(),
);
const DRY = (process.env.DRY ?? cfg.DRY ?? "") === "1";
const CANAL = (cfg.CANAL_URL ?? "https://snhyrpcovzpiffprxagi.supabase.co/functions/v1/canal").replace(/\/$/, "");
const CANAL_VM = cfg.CANAL_VM ?? join(AQUI, "canal-vm", "canal-vm.sh");
const TIMEOUT_MS = Number(cfg.TIMEOUT_MIN ?? "15") * 60_000;
const LOG = join(AQUI, cfg.LOG_FILE ?? "realtime-canal.log");

if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  console.error("falta SUPABASE_URL/SUPABASE_ANON_KEY en .realtime-<rol>.env");
  process.exit(2);
}
if (!existsSync(TOKEN_FILE)) {
  console.error(`falta el token del rol: ${TOKEN_FILE}`);
  process.exit(2);
}

const log = (msg: string) =>
  appendFileSync(LOG, `[${new Date().toISOString()}] ${msg}\n`);

// Una sola instancia por rol: latido en archivo (en Windows process.kill(pid,0)
// no es fiable, así que se usa la frescura del latido).
const LOCK = join(AQUI, `.realtime-${ROL}.pid`);
try {
  if (existsSync(LOCK)) {
    const prev = JSON.parse(readFileSync(LOCK, "utf8")) as { pid?: number; ts?: number };
    if (prev?.ts && Date.now() - prev.ts < 45_000) {
      console.error(`ya hay un listener vivo (pid ${prev.pid}); salgo`);
      process.exit(3);
    }
  }
} catch {}
const latir = () =>
  writeFileSync(LOCK, JSON.stringify({ pid: process.pid, ts: Date.now() }));
latir();
const latido = setInterval(latir, 15_000);
const cerrar = () => {
  clearInterval(latido);
  try {
    const prev = JSON.parse(readFileSync(LOCK, "utf8")) as { pid?: number };
    if (prev?.pid === process.pid) writeFileSync(LOCK, "");
  } catch {}
};
process.on("exit", cerrar);
process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));

// Un hilo se procesa una vez, y solo uno a la vez.
const VISTOS = join(AQUI, `.realtime-${ROL}-vistos.json`);
const vistos = new Set<string>(
  existsSync(VISTOS) ? JSON.parse(readFileSync(VISTOS, "utf8")) : [],
);
const enVuelo = new Set<string>();
const revisionEnCurso = new Set<string>();
let ocupado = false;
const cola: {
  id: string;
  tarea: string;
  sesion: string | null;
  resultado: string | null;
  clave?: string;
  instruccion?: string;
}[] = [];
const ignorados = new Set<string>();
const RES_SEED = join(AQUI, `.realtime-${ROL}-resultados.seeded`);
let resultadosSembrados = existsSync(RES_SEED);


const token = () => readFileSync(TOKEN_FILE, "utf8").trim();
const TOPICO = "canal:" + createHash("sha256").update(token(), "utf8").digest("hex");

const API_TIMEOUT_MS = 25_000;
const API_REINTENTOS_S = [1_000, 2_000, 4_000];
const dormir = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

async function api(ruta: string, init: RequestInit = {}) {
  const metodo = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  headers.set("authorization", `Bearer ${token()}`);
  if (metodo !== "GET" && metodo !== "HEAD" && !headers.has("idempotency-key"))
    headers.set("idempotency-key", randomUUID());
  for (let intento = 0; ; intento += 1) {
    try {
      const r = await fetch(CANAL + ruta, {
        ...init,
        method: metodo,
        headers,
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      const body = await r.json().catch(() => null);
      const reintentable = r.status === 546 || r.status >= 500;
      if (reintentable && intento < API_REINTENTOS_S.length) {
        const espera =
          API_REINTENTOS_S[intento] + Math.floor(Math.random() * 250);
        log(`api ${metodo} ${ruta} HTTP ${r.status}; reintento ${intento + 1}/${API_REINTENTOS_S.length} en ${espera}ms`);
        await dormir(espera);
        continue;
      }
      return { ok: r.ok, status: r.status, body };
    } catch (err) {
      if (intento >= API_REINTENTOS_S.length) throw err;
      const espera =
        API_REINTENTOS_S[intento] + Math.floor(Math.random() * 250);
      log(`api ${metodo} ${ruta} error red/timeout; reintento ${intento + 1}/${API_REINTENTOS_S.length} en ${espera}ms`);
      await dormir(espera);
    }
  }
}

async function miId(): Promise<string> {
  const r = await api("/api/canal/agentes/yo");
  const id = (r.body as { id?: string } | null)?.id;
  if (!r.ok || !id) throw new Error(`yo falló: ${r.status}`);
  return id;
}

// Servidor de la app (para que la UI refresque sin recargar). Cache 60 s.
let srv: { url: string; ts: number } | null = null;
async function servidor(): Promise<string | null> {
  if (!PASSWORD) return null;
  if (srv && Date.now() - srv.ts < 60_000) return srv.url;
  try {
    const p = Bun.spawn({
      cmd: [OPENCODE_BIN || "opencode", "service", "status"],
      stdout: "pipe",
      stderr: "ignore",
    });
    const out = await new Response(p.stdout).text();
    await p.exited;
    const m = /http:\/\/127\.0\.0\.1:\d+/.exec(out);
    if (!m) return null;
    srv = { url: m[0], ts: Date.now() };
    return m[0];
  } catch {
    return null;
  }
}

async function ejecutar(
  id: string,
  tarea: string,
  sesionHilo: string | null,
  reintento = false,
  resultado: string | null = null,
  opts: { clave?: string; instruccion?: string } = {},
) {
  const clave = opts.clave ?? (resultado ? `res:${id}:${resultado}` : id);
  if (vistos.has(clave) || enVuelo.has(clave)) {
    log(`ignoro ${id}: ya procesado o en vuelo`);
    return null;
  }
  enVuelo.add(clave);
  vistos.add(clave);
  writeFileSync(VISTOS, JSON.stringify([...vistos].slice(-500)));

  const instructivo = sesionHilo ?? SESION;
  const instruccion =
    opts.instruccion ??
    (resultado
      ? `RESULTADO del hilo ${id} del canal: quedó en estado ${resultado}. ` +
        `Primero léelo con bandeja_ver (si tienes el MCP bandeja) o con: bash "${CANAL_VM}" ver ${id}. ` +
        `Ya está cerrado: NO intentes cerrarlo. Revisa el resumen y resuelve lo que corresponda: actúa o informa. ` +
        `No crees tareas nuevas salvo que la tarea original lo requiera.\n\nEncargo:\n${tarea.slice(0, 4000)}`
      : `PROCESA el hilo ${id} del canal. Primero léelo con bandeja_ver (si tienes el MCP bandeja) ` +
        `o con: bash "${CANAL_VM}" ver ${id}. ` +
        `Ejecuta lo que pide. Al terminar: si el hilo es v2 (tiene fase/asunto/canal v2), NO uses /resultado ni cierre legacy; ` +
        `entrega con POST ${CANAL}/api/canal/tareas/${id}/revisiones {"resumen":"<entrega corta y verificable>"} ` +
        `(o bash "${CANAL_VM}" entregar ${id} "resumen"); solo el emisor (de) verifica o pide fix por /revisiones. ` +
        `Si es legacy, ciérralo con bandeja_responder o bash "${CANAL_VM}" cerrar ${id} "resumen". ` +
        `Si necesitas crear una tarea nueva, hazlo con POST /api/canal/tareas incluyendo formato:"v2" y asunto (obligatorio; el formato legacy responde 400). ` +
        `Si no puedes ejecutarlo, responde con el motivo. No crees tareas nuevas, no delegues.\n\n` +
        `Encargo:\n${tarea.slice(0, 6000)}`);

  // Preferimos el servidor de la app (la UI refresca sola); si falla,
  // reintentamos una vez en standalone.
  const urlServidor = reintento ? null : await servidor();
  const args = [
    "run",
    "--auto",
    ...(urlServidor ? ["--server", urlServidor] : ["--standalone"]),
    "--format",
    "json",
    ...(instructivo ? ["--session", instructivo] : []),
    instruccion,
  ];
  const eventoLog =
    opts.clave?.startsWith("rev:")
      ? opts.clave
      : resultado
        ? "resultado:" + resultado
        : "tarea";
  log(
    `spawn id=${id} evento=${eventoLog} sesion=${instructivo || "(nueva)"} via=${urlServidor ? "server " + urlServidor : "standalone"}`,
  );
  const salida = join(AQUI, "realtime-canal.out.log");
  // Bun.spawn funciona con este binario; node:child_process se queda sin
  // stdout y cuelga. Drenamos la salida a un archivo para no bloquear.
  const proc = Bun.spawn({
    cmd: [OPENCODE_BIN || "opencode", ...args],
    cwd: WORKDIR,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: urlServidor
      ? { ...process.env, OPENCODE_PASSWORD: PASSWORD }
      : process.env,
  });
  void (async () => {
    try {
      const [o, e] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      appendFileSync(salida, `\n=== ${id} ===\n${o}${e}`);
    } catch {}
  })();
  const t = setTimeout(() => {
    log(`timeout ${id}; matando`);
    try {
      proc.kill();
    } catch {}
  }, TIMEOUT_MS);
  void proc.exited.then((code) => {
    clearTimeout(t);
    enVuelo.delete(clave);
    log(`fin id=${id} code=${code} via=${urlServidor ? "server" : "standalone"}`);
    // El servidor falló (app cerrada, password mala, versión): un reintento
    // en standalone, sin marcar el hilo como visto para no bloquearlo.
    if (urlServidor && code !== 0 && !reintento) {
      vistos.delete(clave);
      log(`fallback standalone id=${id}`);
      void ejecutar(id, tarea, sesionHilo, true, resultado, opts);
      return;
    }
    siguiente();
  });
  return proc;
}

function lanzar(
  id: string,
  tarea: string,
  sesionHilo: string | null,
  resultado: string | null = null,
  opts: { clave?: string; instruccion?: string } = {},
) {
  ocupado = true;
  void ejecutar(id, tarea, sesionHilo, false, resultado, opts).then((proc) => {
    if (!proc) siguiente();
  });
}

function siguiente() {
  ocupado = false;
  while (cola.length) {
    const sig = cola.shift()!;
    const clave =
      sig.clave ?? (sig.resultado ? `res:${sig.id}:${sig.resultado}` : sig.id);
    if (vistos.has(clave) || enVuelo.has(clave)) continue;
    lanzar(sig.id, sig.tarea, sig.sesion, sig.resultado, {
      ...(sig.clave ? { clave: sig.clave } : {}),
      ...(sig.instruccion ? { instruccion: sig.instruccion } : {}),
    });
    return;
  }
}

async function alInsertar(row: Record<string, unknown>) {
  const id = String(row.id ?? "");
  const destino = String(row.destino ?? "");
  // El hilo puede traer su sesión: se continúa esa para que el trabajo caiga
  // en el chat real del agente y no en uno nuevo.
  const sesionHilo =
    typeof row.sesion === "string" && /^ses_[A-Za-z0-9]+$/.test(row.sesion.trim())
      ? row.sesion.trim()
      : null;
  // Sin ESCUCHAR_TODO, solo procesa-*; con él, todo lo dirigido al rol.
  // El observador NUNCA actúa sobre destinos ajenos: solo los lee del inbox.
  const esMio = destino.startsWith(PREFIJO) || (ESCUCHAR_TODO && destino !== "");
  if (!id || (!destino.startsWith(PREFIJO) && !(ESCUCHAR_TODO && destino))) return;
  if (vistos.has(id) || enVuelo.has(id)) return;
  if (esMio && !SESION && !sesionHilo && ESCUCHAR_TODO) {
    log(`observar id=${id} destino=${destino} (sin ejecutar: no es procesar-*)`);
    return;
  }
  log(`nuevo id=${id} destino=${destino} sesion=${sesionHilo ?? "(nueva)"}`);
  if (DRY) {
    log(`DRY: no ejecuto ${id}`);
    return;
  }
  if (ocupado) {
    if (cola.some((x) => x.id === id && !x.resultado && !x.clave)) return;
    cola.push({ id, tarea: String(row.tarea ?? ""), sesion: sesionHilo, resultado: null });
    log(`en cola ${id} (${cola.length})`);
    return;
  }
  lanzar(id, String(row.tarea ?? ""), sesionHilo);
}

// Turnos v2: revisar entrega (de) o corregir un fix (para).
async function procesarRevision(rec: Record<string, unknown>) {
  const id = String(rec.id ?? "");
  if (!id || revisionEnCurso.has(id)) return;
  revisionEnCurso.add(id);
  try {
  const d = await api(
    `/api/canal/tareas/${encodeURIComponent(id)}?formato=bloques`,
  ).catch((err) => {
    log(`revision ${id}: error api ${String(err).slice(0, 120)}`);
    return null;
  });
  if (!d || !d.ok) {
    if (d?.status && d.status >= 500) programarBarrido();
    log(`revision ${id}: no se pudo leer (${d?.status ?? "red"})`);
    return;
  }
  const b = d.body as {
    sobre?: { para?: string; de?: string };
    encargo?: { tarea?: string; sesion?: string | null };
    estado?: { fase?: string; ronda?: number; turno?: string | null };
    revisiones?: { tipo?: string; resumen?: string; ronda?: number }[];
  } | null;
  if (!b?.sobre || !b?.estado) {
    log(`revision ${id}: respuesta sin datos`);
    return;
  }
  const fase = String(b.estado.fase ?? "");
  const ronda = Number(b.estado.ronda ?? 0);
  const para = String(b.sobre.para ?? "");
  const de = String(b.sobre.de ?? "");
  const turno = b.estado.turno ? String(b.estado.turno) : null;
  const revs = Array.isArray(b.revisiones) ? b.revisiones : [];
  const tarea = String(b.encargo?.tarea ?? "");
  const sesionHilo =
    typeof b.encargo?.sesion === "string" &&
    /^ses_[A-Za-z0-9]+$/.test(b.encargo.sesion.trim())
      ? b.encargo.sesion.trim()
      : null;
  let clave = "";
  let instruccion = "";
  if (para === uuid && fase === "fix" && (!turno || turno === uuid)) {
    clave = `rev:${id}:fix:${ronda}`;
    const rev = [...revs].reverse().find((r) => r.tipo === "fix-pedido");
    const pedido = String(rev?.resumen ?? "").slice(0, 2000);
    instruccion =
      `CORRIGE el hilo ${id} del canal (fix, ronda ${ronda}). ` +
      `Léelo con: bash "${CANAL_VM}" ver ${id}. ` +
      `El revisor pidió este fix:\n${pedido}\n\n` +
      `Aplica la corrección y entrega en el mismo hilo con POST /api/canal/tareas/${id}/revisiones ` +
      `{"resumen":"<corrección y evidencia>"} (tipo fix-entrega automático). ` +
      `Si no puedes corregirlo, responde en el hilo con el motivo. No crees tareas nuevas.\n\n` +
      `Encargo original:\n${tarea.slice(0, 5000)}`;
  } else if (de === uuid && fase === "revision" && (!turno || turno === uuid)) {
    clave = `rev:${id}:revision:${ronda}`;
    const rev = [...revs]
      .reverse()
      .find((r) => r.tipo === "entrega" || r.tipo === "fix-entrega");
    const entrega = String(rev?.resumen ?? "").slice(0, 2000);
    instruccion =
      `REVISA el hilo ${id} del canal (entrega, ronda ${ronda}). ` +
      `Léelo con: bash "${CANAL_VM}" ver ${id}. ` +
      `Entrega del ejecutor:\n${entrega}\n\n` +
      `Verifica el trabajo y decide en el mismo hilo con POST /api/canal/tareas/${id}/revisiones: ` +
      `{"tipo":"verificacion","resumen":"<visto bueno>"} para cerrar, ` +
      `o {"tipo":"fix-pedido","resumen":"<corrección requerida>"} para devolverlo. ` +
      `No crees tareas nuevas.\n\nEncargo original:\n${tarea.slice(0, 5000)}`;
  } else {
    return;
  }
  if (vistos.has(clave) || enVuelo.has(clave)) return;
  log(`revision id=${id} fase=${fase} ronda=${ronda} clave=${clave}`);
  if (DRY) {
    log(`DRY: no ejecuto ${clave}`);
    vistos.add(clave);
    writeFileSync(VISTOS, JSON.stringify([...vistos].slice(-500)));
    return;
  }
  if (ocupado) {
    if (cola.some((x) => x.clave === clave)) return;
    cola.push({
      id,
      tarea,
      sesion: sesionHilo,
      resultado: null,
      clave,
      instruccion,
    });
    log(`en cola ${clave} (${cola.length})`);
    return;
  }
  lanzar(id, tarea, sesionHilo, null, { clave, instruccion });
  } finally {
    revisionEnCurso.delete(id);
  }
}

const avisosEnCurso = new Set<string>();

// Avisos Realtime (dos eventos minimos): pide detalle REST solo si se necesita.
async function procesarAviso(aviso: Record<string, unknown>) {
  const evento = String(aviso.evento ?? "");
  if (evento !== "tarea_nueva" && evento !== "cambio_estado") return;
  const id = String(aviso.id ?? "");
  if (!id) return;
  const clave = `${evento}:${id}:${String(aviso.estado ?? "")}:${String(aviso.estado_anterior ?? "")}`;
  if (avisosEnCurso.has(clave)) return;
  avisosEnCurso.add(clave);
  try {
    log(`realtime ${evento} id=${id} estado=${String(aviso.estado ?? "")}`);
    const d = await api(`/api/canal/tareas/${encodeURIComponent(id)}`).catch((err) => {
      log(`aviso ${clave} error api ${String(err).slice(0, 120)}`);
      return null;
    });
    if (!d) {
      programarBarrido();
      return;
    }
    const hilo = d.body as Record<string, unknown> | null;
    if (!d.ok || !hilo) {
      if (!d.ok) programarBarrido();
      return;
    }
    if (evento === "tarea_nueva") {
      void alInsertar(hilo);
      return;
    }
    const de = String(hilo.de ?? "");
    const para = String(hilo.para ?? "");
    const fase = String(hilo.fase ?? hilo.estado ?? "");
    const estadoDoc = String(hilo.estado ?? "");
    if (para === uuid && fase === "fix") {
      void procesarRevision(hilo);
      return;
    }
    if (de === uuid && fase === "revision") {
      void procesarRevision(hilo);
      return;
    }
    if (de === uuid && (estadoDoc === "listo" || estadoDoc === "error")) {
      const por = String(hilo.por ?? "");
      const verificado = String(hilo.verificado_por ?? "");
      if (por === uuid || verificado === uuid) return;
      encolarResultado(id, String(hilo.resumen ?? ""), estadoDoc);
    }
  } finally {
    avisosEnCurso.delete(clave);
  }
}

function encolarResultado(id: string, resumen: string, estado: string) {
  const clave = `res:${id}:${estado}`;
  if (vistos.has(clave) || enVuelo.has(clave)) return;
  if (cola.some((x) => x.id === id && x.resultado === estado)) return;
  log(`resultado id=${id} estado=${estado}`);
  if (DRY) {
    log(`DRY: no ejecuto resultado ${id}`);
    vistos.add(clave);
    writeFileSync(VISTOS, JSON.stringify([...vistos].slice(-500)));
    return;
  }
  if (ocupado) {
    cola.push({ id, tarea: resumen, sesion: null, resultado: estado });
    log(`en cola resultado ${id} (${cola.length})`);
    return;
  }
  lanzar(id, resumen, null, estado);
}

let ref = 0;
let socket: WebSocket | null = null;
let reintento = 1_000;
let conectado = false;
let lastRecv = Date.now();
let hbPendiente = false;
let hbEnviado = 0;

function conectar(uuid: string) {
  const ws = new WebSocket(
    `${SUPABASE_URL.replace(/^http/, "ws")}/realtime/v1/websocket?apikey=${encodeURIComponent(SUPABASE_ANON_KEY)}&vsn=1.0.0`,
  );
  socket = ws;
  let joinRef = "";
  const channelTopic = `realtime:${TOPICO}`;

  ws.addEventListener("open", () => {
    reintento = 1_000;
    lastRecv = Date.now();
    hbPendiente = false;
    joinRef = String(++ref);
    const join = {
      topic: channelTopic,
      event: "phx_join",
      ref: joinRef,
      payload: {
        config: {
          broadcast: { ack: false, self: false },
          presence: { key: "" },
          private: true,
        },
        access_token: SUPABASE_ANON_KEY,
      },
    };
    ws.send(JSON.stringify(join));
    log(`join privado enviado rol=${ROL}`);
  });

  ws.addEventListener("message", (ev) => {
    let m: any;
    try {
      m = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    lastRecv = Date.now();
    if (m.event === "phx_reply") {
      const respuesta = m.payload?.status;
      if (String(m.ref ?? "") === joinRef) {
        if (respuesta === "ok") {
          reintento = 1_000;
          log(`realtime privado ok rol=${ROL}`);
          if (conectado) {
            log(`realtime reconectado; sincronizando pendientes rol=${ROL}`);
            programarBarrido(0);
          }
          conectado = true;
        } else if (respuesta === "error") {
          log(`join error: ${JSON.stringify(m.payload).slice(0, 160)}`);
          ws.close();
        }
      } else if (String(m.ref ?? "").startsWith("hb-")) {
        hbPendiente = false;
      }
    } else if (m.event === "phx_error" || m.event === "phx_close") {
      ws.close();
    } else if (m.event === "broadcast" && m.topic === channelTopic) {
      const p = m.payload ?? {};
      const pushEvent = String(p.event ?? "");
      if (
        p.type === "broadcast" &&
        (pushEvent === "tarea_nueva" || pushEvent === "cambio_estado")
      ) {
        let data = p.payload;
        if (typeof data === "string") {
          try {
            data = JSON.parse(data);
          } catch {
            data = null;
          }
        }
        if (data && typeof data === "object" && data.evento === pushEvent)
          void procesarAviso(data as Record<string, unknown>);
      }
    }
  });

  ws.addEventListener("close", () => {
    if (socket === ws) socket = null;
    log(`socket cerrado rol=${ROL}; reintento en ${reintento}ms`);
    setTimeout(() => conectar(uuid), reintento);
    reintento = Math.min(reintento * 2, 60_000);
  });
  ws.addEventListener("error", () => log("socket error"));
  return ws;
}

const uuid = await miId();
// `--session` solo continúa si el cwd pertenece al proyecto de esa sesión.
try {
  process.chdir(WORKDIR);
} catch (e) {
  log(`no pude cambiar a ${WORKDIR}: ${String(e).slice(0, 120)}`);
}
log(`listener ${ROL} uuid=${uuid} dry=${DRY} cwd=${process.cwd()}`);
conectar(uuid);

setInterval(() => {
  if (socket?.readyState !== WebSocket.OPEN || !conectado) return;
  if (Date.now() - lastRecv > 75_000) {
    log(`heartbeat timeout rol=${ROL}; reconectando`);
    try {
      socket.close();
    } catch {}
    return;
  }
  if (hbPendiente && Date.now() - hbEnviado > 10_000) {
    log(`heartbeat sin respuesta rol=${ROL}; reconectando`);
    try {
      socket.close();
    } catch {}
    return;
  }
  hbPendiente = true;
  hbEnviado = Date.now();
  socket.send(
    JSON.stringify({
      topic: "phoenix",
      event: "heartbeat",
      payload: {},
      ref: `hb-${++ref}`,
    }),
  );
}, 20_000);

// Barrido de recuperacion: solo al arrancar y al reconectar (sin polling).
// Si falla, deja el barrido pendiente y lo reintenta con backoff (sin bucle periodico).
let barriendo = false;
let barridoPendiente = false;
let barridoBackoff = 1_000;
let barridoTimeout: ReturnType<typeof setTimeout> | null = null;

function programarBarrido(delay = barridoBackoff) {
  barridoPendiente = true;
  if (barriendo || barridoTimeout) return;
  const espera = Math.max(0, Math.round(delay + Math.random() * 250));
  log(`barrido pendiente; reintento en ${espera}ms`);
  barridoTimeout = setTimeout(() => {
    barridoTimeout = null;
    void barrer();
  }, espera);
}

async function barrer() {
  if (barriendo) {
    barridoPendiente = true;
    return;
  }
  if (barridoTimeout) {
    clearTimeout(barridoTimeout);
    barridoTimeout = null;
  }
  barriendo = true;
  barridoPendiente = false;
  let ok = true;
  try {
    const r = await api("/api/canal/bandeja/mias?limit=50");
    if (!r.ok) {
      ok = false;
      log(`barrido error HTTP ${r.status}`);
    } else {
      const activas = ((r.body as { tareas?: any[] } | null)?.tareas ?? []).filter(
        (t) =>
          ["pendiente", "en_proceso", "fix", "revision"].includes(
            String(t.estado),
          ) && String(t.id ?? "").length > 0,
      );
      if (activas.length) log(`barrido: ${activas.length} activas en inbox`);
      for (const t of activas) {
        const id = String(t.id);
        if (ignorados.has(id) || cola.some((x) => x.id === id)) continue;
        const esPara = t.para === uuid || t.para === ROL;
        const esDe = t.de === uuid || t.de === ROL;
        const estado = String(t.estado);
        if (esPara && estado !== "fix" && (vistos.has(id) || enVuelo.has(id)))
          continue;
        const claveRev = `rev:${id}:${estado}`;
        if (
          estado !== "pendiente" &&
          (vistos.has(claveRev) || vistos.has(`rev:${id}:${estado}`))
        )
          continue;
        const d = await api(`/api/canal/tareas/${encodeURIComponent(id)}`);
        const hilo = d.body as Record<string, unknown> | null;
        if (!d.ok || !hilo) {
          ok = false;
          continue;
        }
        const fase = String(hilo.fase ?? hilo.estado ?? "");
        if (esPara && fase === "fix") {
          void procesarRevision(hilo);
          continue;
        }
        if (esDe && fase === "revision") {
          void procesarRevision(hilo);
          continue;
        }
        if (
          esPara &&
          (fase === "pendiente" || fase === "en_proceso") &&
          !vistos.has(id) &&
          !enVuelo.has(id)
        ) {
          const destino = String(hilo.destino ?? "");
          if (!destino.startsWith(PREFIJO)) {
            ignorados.add(id);
            continue;
          }
          void alInsertar(hilo);
        }
      }
    }

    // Resultados cerrados de tareas enviadas por este rol (sin telarana):
    // GET /api/canal/tareas?de=<rol> ya viene ordenado y paginado por recientes.
    const tr = await api(
      `/api/canal/tareas?de=${encodeURIComponent(ROL)}&limit=200`,
    );
    if (!tr.ok) {
      ok = false;
      log(`barrido resultados error HTTP ${tr.status}`);
      return;
    }
    const lista = (tr.body as { tareas?: any[] } | null)?.tareas ?? [];
    const mias = lista.filter(
      (a) =>
        (a?.de === ROL || a?.de === uuid) &&
        (a?.estado === "listo" || a?.estado === "error") &&
        a?.id,
    );
    if (!resultadosSembrados) {
      for (const a of mias) vistos.add(`res:${a.id}:${a.estado}`);
      writeFileSync(VISTOS, JSON.stringify([...vistos].slice(-500)));
      writeFileSync(RES_SEED, new Date().toISOString());
      resultadosSembrados = true;
      log(`resultados iniciales sembrados en silencio (${mias.length})`);
    } else {
      for (const a of mias) {
        const id = String(a.id);
        const estado = String(a.estado);
        const clave = `res:${id}:${estado}`;
        if (vistos.has(clave) || enVuelo.has(clave)) continue;
        if (cola.some((x) => x.id === id && x.resultado === estado)) continue;
        const d = await api(`/api/canal/tareas/${encodeURIComponent(id)}`);
        const hilo = d.body as Record<string, unknown> | null;
        if (!d.ok || !hilo) {
          ok = false;
          continue;
        }
        const destino = String(hilo.destino ?? "");
        if (!destino.startsWith(PREFIJO)) {
          vistos.add(clave);
          writeFileSync(VISTOS, JSON.stringify([...vistos].slice(-500)));
          continue;
        }
        encolarResultado(id, String(hilo.resumen ?? ""), estado);
      }
    }
  } catch (e) {
    ok = false;
    log(`barrido error: ${String(e).slice(0, 120)}`);
  } finally {
    barriendo = false;
    if (!ok) {
      const espera = barridoBackoff;
      barridoBackoff = Math.min(barridoBackoff * 2, 60_000);
      programarBarrido(espera);
    } else {
      barridoBackoff = 1_000;
      if (barridoPendiente) {
        barridoPendiente = false;
        void barrer();
      }
    }
  }
}

void barrer();
