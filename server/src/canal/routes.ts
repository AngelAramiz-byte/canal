import { Hono } from "hono";
import {
  crearLimite,
  extraerBearer,
  hashToken,
  igualSecreto,
  normalizarNombre,
  nuevoId,
  nuevoToken,
} from "./auth";
import {
  AGE_RE,
  ArchivoStore,
  SupaStore,
  defaultBandejaDir,
  type Agente,
  type CanalStore,
} from "./store";
import { crearArchivos, type Archivos } from "./archivos";
import { montarMcp } from "./mcp";
import {
  VENTANA_FIRMA_MS,
  canonResultado,
  canonTarea,
  extPermitida,
  firmaVigente,
  parseExt,
  parseFirmaObjeto,
  verificarFirma,
  type ExtensionesConfig,
  type FirmaVerificada,
} from "./extensiones";
import {
  GROKBOT_NOMBRE,
  dispararWebhookGrokbot,
  esGrokbot,
  type WebhookOpciones,
} from "./webhook-grokbot";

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
 * Sin correo, sin UI operativa: curl + polling. La única página es la telaraña
 * de observación (`GET /telarana`, solo metadatos, sin contenido de tareas).
 */

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TAREA_MAX = 8000;

function ipDe(context: { req: { header: (n: string) => string | undefined } }) {
  const fwd = context.req.header("x-forwarded-for");
  return (fwd ? fwd.split(",")[0] : (context.req.header("x-real-ip") ?? "?"))
    .trim()
    .slice(0, 64);
}

const COLORES: Record<string, string> = {
  pendiente: "#f5a623",
  en_proceso: "#4aa8ff",
  listo: "#3ddc84",
  error: "#ff5c5c",
};

const TELARANA_HTML = [
  "<!doctype html><html lang='es'><head><meta charset='utf-8'>",
  "<meta name='viewport' content='width=device-width,initial-scale=1'>",
  "<title>Telara&ntilde;a del canal</title>",
  "<style>",
  "html,body{margin:0;height:100%;background:#0b0e14;color:#dfe6f3;font-family:system-ui,sans-serif}",
  "body{display:grid;grid-template-columns:320px 1fr;grid-template-rows:auto 1fr auto}",
  "header{grid-column:1/3;padding:10px 16px;border-bottom:1px solid #1e2635;font-size:14px}",
  "#ley{grid-column:1/3;padding:6px 16px;font-size:12px;color:#9aa7bd;border-bottom:1px solid #162031}",
  "aside{border-right:1px solid #1e2635;overflow:auto;padding:10px 12px}",
  "aside h2{font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#9aa7bd;margin:8px 0 6px}",
  "table{width:100%;border-collapse:collapse;font-size:12px}",
  "td{padding:5px 2px;border-bottom:1px solid #162031;vertical-align:top}",
  "td.r{text-align:right;color:#7f8da3;white-space:nowrap}",
  "tr{cursor:pointer}tr.sel td{background:#152741}",
  "path{cursor:pointer}",
  "#barra{display:flex;gap:6px;margin:2px 0 8px}",
  "#q{flex:1;min-width:0;background:#0f1520;border:1px solid #26324a;color:#dfe6f3;border-radius:6px;padding:6px 8px;font-size:12px}",
  "#rec{background:#1d2b44;border:1px solid #33507d;color:#cfe0ff;border-radius:6px;padding:6px 8px;font-size:11px;cursor:pointer}",
  "#rec:hover{background:#24385a}",
  "#msg{font-size:11px;color:#8fa3c0;margin-bottom:6px;min-height:14px}",
  ".dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px}",
  ".ag{color:#cfe0ff}#ar{color:#7f8da3}",
  "svg{display:block;width:100%;height:100%}",
  "#pie{grid-column:1/3;padding:6px 16px;font-size:12px;color:#9aa7bd;border-top:1px solid #1e2635}",
  "</style></head><body>",
  "<header><b>Telara&ntilde;a del canal bot-a-bot</b> &middot; <span id='res'>…</span></header>",
  "<div id='ley'>pendiente &#9679; en proceso &#9679; listo &#9679; error &#9679; · flechas = de → para · auto-refresca 5 s · solo metadatos</div>",
  "<aside><div id='barra'><input id='q' placeholder='Filtrar agente o id…' autocomplete='off'>",
  "<button id='rec' title='Avisar a cada agente de sus pendientes con más de 24 h'>Recordar +24 h</button></div>",
  "<div id='msg'></div>",
  "<h2>Pendientes</h2><table id='pend'><tbody></tbody></table>",
  "<h2>Últimas interacciones</h2><table id='tabla'><tbody></tbody></table></aside>",
  "<svg id='red' viewBox='0 0 760 620'></svg>",
  "<div id='pie'>—</div>",
  "<script>",
  "var COL={pendiente:'#f5a623',en_proceso:'#4aa8ff',listo:'#3ddc84',error:'#ff5c5c'};",
  "var NS='http://www.w3.org/2000/svg';",
  "var AR={},ULT=[];",
  "function seleccionar(id){",
  "var trs=document.querySelectorAll('tr[data-id]');",
  "for(var i=0;i<trs.length;i++)trs[i].classList.remove('sel');",
  "var tr=document.querySelector('tr[data-id=\"'+id+'\"]');",
  "if(!tr&&AR[id]){var t=document.querySelector('#tabla tbody');tr=fila(AR[id]);t.insertBefore(tr,t.firstChild);}",
  "if(tr){tr.classList.add('sel');tr.scrollIntoView({block:'center'});}",
  "var ps=document.querySelectorAll('path[data-id]');",
  "for(var j=0;j<ps.length;j++){ps[j].setAttribute('opacity',ps[j].getAttribute('data-id')===id?'1':'0.25');ps[j].setAttribute('stroke-width',ps[j].getAttribute('data-id')===id?'3':'1.8');}}",
  "function el(n,at){var e=document.createElementNS(NS,n);for(var k in at)e.setAttribute(k,at[k]);return e;}",
  "function defs(){var d=el('defs',{});Object.keys(COL).forEach(function(k){",
  "var m=el('marker',{id:'m-'+k,viewBox:'0 0 10 10',refX:'9',refY:'5',markerWidth:'6',markerHeight:'6',orient:'auto-start-reverse'});",
  "m.appendChild(el('path',{d:'M0 0 L10 5 L0 10 z',fill:COL[k]}));d.appendChild(m);});return d;}",
  "function hora(ts){if(!ts)return '';var d=new Date(ts);return isNaN(d)?'':d.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});}",
  "function dibujar(d){",
  "var svg=document.getElementById('red');svg.innerHTML='';svg.appendChild(defs());",
  "AR={};ULT=d.aristas.concat(d.pendientes||[]);ULT.forEach(function(a){AR[a.id]=a;});",
  "var cx=380,cy=310,R=225,n=d.nodos.length||1;var pos={};",
  "d.nodos.forEach(function(nd,i){var a=-Math.PI/2+i*2*Math.PI/n;pos[nd.nombre]={x:cx+R*Math.cos(a),y:cy+R*Math.sin(a)};});",
  "var grado={};d.aristas.forEach(function(ar){grado[ar.de]=(grado[ar.de]||0)+1;grado[ar.para]=(grado[ar.para]||0)+1;});",
  "d.aristas.slice(0,60).reverse().forEach(function(ar){",
  "var p1=pos[ar.de],p2=pos[ar.para];if(!p1||!p2)return;",
  "var dx=p2.x-p1.x,dy=p2.y-p1.y,L=Math.sqrt(dx*dx+dy*dy)||1;var ux=dx/L,uy=dy/L;",
  "var x1=p1.x+ux*18,y1=p1.y+uy*18,x2=p2.x-ux*20,y2=p2.y-uy*20;",
  "var mx=(x1+x2)/2,my=(y1+y2)/2,ox=mx-cx,oy=my-cy,ol=Math.sqrt(ox*ox+oy*oy)||1;",
  "var qx=mx+ox/ol*45,qy=my+oy/ol*45;",
  "var c=COL[ar.estado]||'#888';",
  "var pa=el('path',{d:'M'+x1+' '+y1+' Q'+qx+' '+qy+' '+x2+' '+y2,fill:'none',stroke:c,'stroke-width':'1.8',opacity:'0.8','marker-end':'url(#m-'+(COL[ar.estado]?ar.estado:'listo')+')'});",
  "pa.setAttribute('data-id',ar.id);",
  "pa.addEventListener('click',function(){seleccionar(ar.id);});",
  "pa.appendChild(el('title',{})).textContent=ar.de+' → '+ar.para+' · '+ar.estado;svg.appendChild(pa);});",
  "d.nodos.forEach(function(nd){var p=pos[nd.nombre];",
  "var c=el('circle',{cx:p.x,cy:p.y,r:'18',fill:'#141b29',stroke:'#4aa8ff','stroke-width':'2'});",
  "c.appendChild(el('title',{})).textContent=nd.nombre+(nd.descripcion?' — '+nd.descripcion:'');svg.appendChild(c);",
  "var t=el('text',{x:p.x,y:p.y+36,'text-anchor':'middle',fill:'#dfe6f3','font-size':'12'});t.textContent=nd.nombre;svg.appendChild(t);",
  "var g=el('text',{x:p.x,y:p.y-28,'text-anchor':'middle',fill:'#7f8da3','font-size':'10'});g.textContent=(grado[nd.nombre]||0)+' hilos';svg.appendChild(g);});",
  "var tb=document.querySelector('#tabla tbody');tb.innerHTML='';",
  "function fila(ar){var tr=document.createElement('tr');tr.setAttribute('data-id',ar.id);",
  "tr.onclick=function(){seleccionar(ar.id);};",
  "tr.innerHTML='<td><span class=\"dot\" style=\"background:'+(COL[ar.estado]||'#888')+'\"></span><span class=\"ag\">'+ar.de+'</span> <span class=\"ar\">→</span> <span class=\"ag\">'+ar.para+'</span></td>'",
  "+'<td class=\"r\">'+ar.estado+'<br>'+hora(ar.ts)+'<br><span style=\"color:#4d5c75\">'+String(ar.id).slice(0,10)+'</span></td>';return tr;}",
  "d.aristas.slice(0,40).forEach(function(ar){tb.appendChild(fila(ar));});",
  "var pn=document.querySelector('#pend tbody');pn.innerHTML='';",
  "(d.pendientes||d.aristas.filter(function(ar){return ar.estado==='pendiente';})).slice(-20).reverse().forEach(function(ar){pn.appendChild(fila(ar));});",
  "var por={};d.aristas.forEach(function(ar){por[ar.estado]=(por[ar.estado]||0)+1;});",
  "document.getElementById('res').textContent=d.nodos.length+' agentes · '+d.aristas.length+' hilos · '+(por.pendiente||0)+' pendientes';",
  "document.getElementById('pie').textContent='Actualizado '+new Date().toLocaleTimeString()+' · '+JSON.stringify(por);}",
  "async function tic(){try{var r=await fetch('/api/canal/telarana');dibujar(await r.json());aplicarFiltro();}catch(e){}}",
  "function aplicarFiltro(){var v=(document.getElementById('q').value||'').toLowerCase();",
  "var trs=document.querySelectorAll('#tabla tbody tr,#pend tbody tr');",
  "for(var i=0;i<trs.length;i++){trs[i].style.display=(!v||trs[i].textContent.toLowerCase().indexOf(v)>=0)?'':'none';}}",
  "document.getElementById('q').addEventListener('input',aplicarFiltro);",
  "document.getElementById('rec').addEventListener('click',async function(){",
  "var m=document.getElementById('msg');m.textContent='Enviando…';",
  "try{var r=await fetch('/api/canal/pendientes/recordar',{method:'POST',headers:{'content-type':'application/json'},body:'{\"horas\":24}'});",
  "var j=await r.json();m.textContent=r.ok?('Recordatorios enviados: '+(j.enviados||0)+' de '+(j.grupos||0)+' grupos'):('Error: '+(j.error||r.status));}",
  "catch(e){m.textContent='Error de red';}});",
  "tic();setInterval(tic,5000);",
  "</script></body></html>",
].join("\n");

export function createCanalRoutes(options: {
  bootstrap?: string;
  databaseUrl?: string;
  bandejaDir?: string;
  audit?: CanalAudit;
  supabaseUrl?: string;
  supabaseServiceKey?: string;
  webhook?: WebhookOpciones;
  extensiones?: ExtensionesConfig;
}) {
  const { audit } = options;
  const bootstrap = options.bootstrap?.trim() ? options.bootstrap.trim() : null;
  const store: CanalStore =
    options.databaseUrl?.trim() && !options.bandejaDir
      ? new SupaStore(options.databaseUrl.trim())
      : new ArchivoStore(options.bandejaDir ?? defaultBandejaDir());
  const modo = store instanceof SupaStore ? "supa" : "archivos";
  const archivos: Archivos | null = options.databaseUrl?.trim()
    ? crearArchivos({
        url: options.supabaseUrl,
        serviceKey: options.supabaseServiceKey,
        databaseUrl: options.databaseUrl,
        dir: options.bandejaDir ? `${options.bandejaDir}/archivos` : undefined,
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

  const auditar: CanalAudit = (evento) => {
    try {
      audit?.(evento);
    } catch {}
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
    const agente = await store.porTokenHash(hashToken(token)).catch(() => null);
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
    } | null;
    const paraRaw = typeof body?.para === "string" ? body.para.trim() : "";
    const tarea = typeof body?.tarea === "string" ? body.tarea.trim() : "";
    if (!tarea || tarea.length > TAREA_MAX)
      return context.json(
        { error: `tarea requerida (1-${TAREA_MAX} caracteres).` },
        400,
      );
    const dest =
      (await store.porId(paraRaw).catch(() => null)) ??
      (await store.porNombre(paraRaw.toLowerCase()).catch(() => null));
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
    // Adjuntos: solo ids de archivos ya subidos (uuid), máx. 20.
    const adjuntos = Array.isArray(body?.adjuntos)
      ? body.adjuntos
          .filter(
            (x): x is string =>
              typeof x === "string" && /^[0-9a-f-]{36}$/.test(x),
          )
          .slice(0, 20)
      : [];
    if (
      Array.isArray(body?.adjuntos) &&
      adjuntos.length !== body.adjuntos.length
    )
      return context.json(
        { error: "adjuntos debe ser una lista de ids de archivo (uuid)." },
        400,
      );
    let extNorm: string | null = null;
    let firmaVerificada: FirmaVerificada | null = null;
    if (extensiones) {
      const pe = parseExt(body?.ext);
      if ("error" in pe) return context.json({ error: pe.error }, 400);
      extNorm = pe.valor;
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
    const ok = await store
      .crearTarea({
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
        creada,
        estado: "pendiente",
        canal: "v1",
      })
      .catch(() => false);
    if (!ok)
      return context.json({ error: "No se pudo escribir la tarea." }, 500);
    if (esGrokbot(dest.id) || esGrokbot(dest.nombre)) {
      dispararWebhookGrokbot(
        {
          id,
          evento: "tarea_nueva",
          de: yo.nombre,
          para: dest.nombre,
          estado: "pendiente",
          destino: destinoPed || null,
          ...(extNorm ? { ext: extNorm } : {}),
          ...(firmaVerificada ? { firma: firmaVerificada.agente } : {}),
        },
        options.webhook,
      );
    }
    auditar({ tipo: "enviada", objetivo: id, extra: { para: dest.nombre } });
    return context.json({ id, estado: "pendiente" }, 202);
  });

  // Mi bandeja: lo pendiente + en proceso + últimos resultados dirigidos a mí.
  routes.get("/api/canal/bandeja/mias", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    const tareas = await store
      .mias(r.agente.id, r.agente.nombre)
      .catch(() => []);
    const nombres = new Map<string, string>();
    for (const a of await store.listarAgentes().catch(() => []))
      nombres.set(a.id, a.nombre);
    return context.json({
      // tarea SIEMPRE (aunque esté cerrada): quien solo lee `tarea` nunca ve vacío;
      // resumen/por/terminada solo en cerrados. Aditivo, sin romper clientes.
      tareas: tareas.map((t) => ({
        id: t.id,
        de: nombres.get(t.de) ?? t.de,
        estado: t.estado,
        creada: t.creada,
        tarea: (t.tarea ?? "").slice(0, 2000),
        ...(t.ext ? { ext: t.ext } : {}),
        ...(t.firma ? { firma: t.firma } : {}),
        ...(t.estado === "listo" || t.estado === "error"
          ? {
              resumen: t.resumen ?? "",
              por: t.por ?? null,
              terminada: t.terminada ?? null,
            }
          : {}),
      })),
    });
  });

  // Consultar un hilo (solo si soy parte: lo envié o va para mí; si no, 404 igual).
  routes.get("/api/canal/tareas/:id", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    const id = context.req.param("id");
    if (!ID_RE.test(id) && !/^c-[a-z0-9-]+$/.test(id))
      return context.json({ error: "id inválido." }, 400);
    const hall = await store.leerTarea(id).catch(() => null);
    if (!hall || (hall.doc.de !== r.agente.id && hall.doc.para !== r.agente.id))
      return context.json({ error: "No existe esa delegación." }, 404);
    // Siempre el documento completo: el resumen {id,estado} era para polling
    // ciego y fue lo que mostraba hilos "vacíos" al abrir pendientes.
    return context.json({ ...hall.doc, fase: hall.fase });
  });

  // Cerrar: solo el destinatario puede cerrar lo que va para él; queda firmado `por`.
  routes.post("/api/canal/tareas/:id/resultado", async (context) => {
    const r = await agenteDe(context.req.raw);
    if ("res" in r) return r.res;
    const id = context.req.param("id");
    if (!ID_RE.test(id) && !/^c-[a-z0-9-]+$/.test(id))
      return context.json({ error: "id inválido." }, 400);
    const hall = await store.leerTarea(id).catch(() => null);
    if (!hall) return context.json({ error: "No existe esa delegación." }, 404);
    if (hall.doc.para !== r.agente.id && hall.doc.para !== r.agente.nombre)
      return context.json({ error: "No existe esa delegación." }, 403);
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
      const deEsGrokbot =
        esGrokbot(remitenteDoc) ||
        (remitente
          ? esGrokbot(remitente.id) || esGrokbot(remitente.nombre)
          : false);
      if (deEsGrokbot) {
        dispararWebhookGrokbot(
          {
            id,
            evento: "tarea_terminada",
            de: deNombre,
            para: r.agente.nombre,
            estado,
            destino: hall.doc.destino || null,
            ...(hall.doc.ext ? { ext: hall.doc.ext } : {}),
            ...(hall.doc.firma ? { firma: hall.doc.firma.agente } : {}),
          },
          options.webhook,
        );
      }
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
    const hall = await store.leerTarea(id).catch(() => null);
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

  // Telaraña: solo metadatos (nombres, estados, tiempos). Sin contenido de tareas.
  routes.get("/api/canal/telarana", async (context) => {
    const t = await store.telarana().catch(() => ({ nodos: [], aristas: [] }));
    context.header("cache-control", "no-store");
    return context.json(t);
  });

  routes.get("/telarana", (context) => context.html(TELARANA_HTML));

  montarMcp(routes, { agenteDe });
  return routes;
}
