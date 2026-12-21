/** API base resolution: "" = same-origin (preview/dev/single Worker);
 *  absolute base = split deploy (frontend origin != api subdomain). */
export function resolveApiUrl(path: string, base: string): string {
  const cleanBase = base.replace(/\/+$/, "");
  if (!cleanBase) return path;
  return `${cleanBase}${path.startsWith("/") ? path : `/${path}`}`;
}
