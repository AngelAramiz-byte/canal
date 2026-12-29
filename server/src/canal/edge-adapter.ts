/** Adaptador HTTP para Supabase Edge: quita `/functions/v1/canal` antes de Hono. */

const PREFIJO_EDGE = "/functions/v1/canal";
const PREFIJO_SLUG = "/canal";

export function normalizarPathCanal(pathname: string): string {
  const p = pathname || "/";
  if (
    p === PREFIJO_EDGE ||
    p === `${PREFIJO_EDGE}/` ||
    p === PREFIJO_SLUG ||
    p === `${PREFIJO_SLUG}/`
  )
    return "/";
  if (p.startsWith(`${PREFIJO_EDGE}/`))
    return p.slice(PREFIJO_EDGE.length) || "/";
  // En algunos despliegues el runtime deja solo /<slug>/... en req.url.
  if (p.startsWith(`${PREFIJO_SLUG}/`))
    return p.slice(PREFIJO_SLUG.length) || "/";
  return p;
}

/** Reescribe la URL manteniendo método, headers, query y body. */
export function normalizarPeticionCanal(request: Request): Request {
  const url = new URL(request.url);
  const pathname = normalizarPathCanal(url.pathname);
  if (pathname === url.pathname) return request;
  const nueva = new URL(url);
  nueva.pathname = pathname;
  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers: request.headers,
    body: request.body,
    signal: request.signal,
  };
  if (request.body) init.duplex = "half";
  return new Request(nueva.toString(), init);
}
