import type { Env } from "../env";

// GoProduct: catálogo de produtos (InvenTree 1.x, interface em /web). A API e as imagens
// exigem login; o Freeway usa o token de API do secret GOPRODUCT_TOKEN.
export const GOPRODUCT_BASE = "https://goproduct.gogroupbr.com";

export function goproductConfigured(env: Env): boolean {
  return !!env.GOPRODUCT_TOKEN;
}

const auth = (env: Env) => ({ Authorization: `Token ${env.GOPRODUCT_TOKEN}` });

export interface GpPart {
  pk: number;
  IPN: string | null;
  name: string;
  thumbnail: string | null;
  image: string | null;
  active: boolean;
  /** Cor do cadastro (nome em português e hexadecimal), quando a API manda. */
  cor: string | null;
  cor_hex: string | null;
  /** Número da cor no cadastro (para saber se só faltou o detalhe). */
  cor_id?: number | null;
  cor_en?: string | null;
}

/** Hexadecimal da cor, sem o vermelho provisório que o cadastro usa enquanto não tem o Pantone. */
function realHex(d: any): string | null {
  const hex = typeof d?.hex_code === "string" ? d.hex_code.toLowerCase() : null;
  if (!hex) return null;
  const placeholder = (d.pantones ?? []).some((p: any) => /place\s*holder/i.test(String(p?.codigo ?? "")));
  return placeholder && (hex === "#ff0000" || (d.pantones ?? []).every((p: any) => /place\s*holder/i.test(String(p?.codigo ?? "")))) ? null : hex;
}

export interface GpColor {
  pk: number;
  nome_pt: string | null;
  nome_en: string | null;
  hex: string | null;
  /** Hexadecimal de cada pantone da cor, na ordem do cadastro (cor composta tem mais de um). */
  pantones: string[];
  /** Código de cada pantone ("705 c", "White 100%"), na ordem do cadastro. */
  pantone_codes: string[];
  /** Imagem da textura (estampa), quando a cor é uma textura. */
  textura: string | null;
}

/** Catálogo de cores do GoProduct (part/cor/), em páginas de 200, sem os pantones provisórios. */
export async function gpColors(env: Env): Promise<GpColor[]> {
  const out: GpColor[] = [];
  for (let offset = 0; offset < 10_000; offset += 200) {
    const res = await fetch(`${GOPRODUCT_BASE}/api/part/cor/?limit=200&offset=${offset}`, { headers: { ...auth(env), Accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`GoProduct cores ${res.status}: ${text.slice(0, 200)}`);
    const json = JSON.parse(text);
    const rows: any[] = json.results ?? (Array.isArray(json) ? json : []);
    for (const r of rows) {
      const real = (Array.isArray(r.pantones) ? r.pantones : []).filter((p: any) => !/place\s*holder/i.test(String(p?.codigo ?? "")));
      const pantones = real.filter((p: any) => /^#[0-9a-f]{6}$/i.test(String(p?.hex_code ?? ""))).map((p: any) => String(p.hex_code).toLowerCase());
      const pantone_codes = real.map((p: any) => String(p?.codigo ?? "").trim()).filter(Boolean);
      out.push({ pk: r.pk, nome_pt: r.nome_pt || null, nome_en: r.nome_en || null, hex: realHex(r), pantones, pantone_codes, textura: typeof r.textura_url === "string" && r.textura_url ? r.textura_url : null });
    }
    if (!json.next || rows.length === 0) break;
  }
  return out;
}

/** Todos os produtos (pk, IPN, nome e imagens), em páginas de 200. */
export async function gpParts(env: Env): Promise<GpPart[]> {
  const out: GpPart[] = [];
  for (let offset = 0; offset < 20_000; offset += 200) {
    const res = await fetch(`${GOPRODUCT_BASE}/api/part/?limit=200&offset=${offset}&cor_detail=true`, { headers: { ...auth(env), Accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`GoProduct ${res.status}: ${text.slice(0, 200)}`);
    const json = JSON.parse(text);
    const rows: any[] = json.results ?? (Array.isArray(json) ? json : []);
    for (const r of rows) {
      out.push({
        pk: r.pk, IPN: r.IPN || null, name: r.name, thumbnail: r.thumbnail || null, image: r.image || null, active: r.active !== false,
        cor: r.cor_detail?.nome_pt || null, cor_hex: realHex(r.cor_detail), cor_id: typeof r.cor === "number" ? r.cor : null, cor_en: r.cor_detail?.nome_en || null,
      });
    }
    if (!json.next || rows.length === 0) break;
  }
  return out;
}

export interface GpAttachment {
  pk: number;
  /** pk do produto a que o anexo pertence. */
  part: number;
  filename: string;
  comment: string | null;
  size: number | null;
  upload_date: string | null;
  /** Caminho (/media/...) ou URL do arquivo; vazio quando o anexo é só um link. */
  file: string | null;
}

function attachmentRow(r: any, legacy: boolean): GpAttachment | null {
  const part = Number(legacy ? r.part : String(r.model_type).toLowerCase() === "part" ? r.model_id : NaN);
  if (!Number.isSafeInteger(part) || part <= 0 || !Number.isSafeInteger(Number(r.pk))) return null;
  const file = typeof r.attachment === "string" && r.attachment ? r.attachment : null;
  const fromPath = file ? decodeURIComponent(file.split("?")[0].split("/").pop() ?? "") : "";
  const filename = (typeof r.filename === "string" && r.filename.trim() ? r.filename.trim().split("/").pop()! : fromPath) || "";
  return {
    pk: Number(r.pk), part, filename, file,
    comment: typeof r.comment === "string" && r.comment.trim() ? r.comment.trim() : null,
    size: Number.isSafeInteger(r.file_size) ? r.file_size : null,
    upload_date: typeof r.upload_date === "string" ? r.upload_date.slice(0, 10) : null,
  };
}

/**
 * Todos os anexos de produtos, em páginas de 200. O InvenTree atual guarda os anexos numa tabela
 * única (attachment/?model_type=part); o antigo, em part/attachment/. Tenta o atual e cai no antigo.
 */
export async function gpAttachments(env: Env): Promise<GpAttachment[]> {
  for (const legacy of [false, true]) {
    const out: GpAttachment[] = [];
    let missing = false;
    for (let offset = 0; offset < 50_000; offset += 200) {
      const path = legacy ? `/api/part/attachment/?limit=200&offset=${offset}` : `/api/attachment/?model_type=part&limit=200&offset=${offset}`;
      const res = await fetch(`${GOPRODUCT_BASE}${path}`, { headers: { ...auth(env), Accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
      const text = await res.text();
      if (offset === 0 && !legacy && [400, 404, 405].includes(res.status)) { missing = true; break; }
      if (!res.ok) throw new Error(`GoProduct anexos ${res.status}: ${text.slice(0, 200)}`);
      const json = JSON.parse(text);
      const rows: any[] = json.results ?? (Array.isArray(json) ? json : []);
      for (const r of rows) {
        const a = attachmentRow(r, legacy);
        if (a) out.push(a);
      }
      if (!json.next || rows.length === 0) break;
    }
    if (!missing) return out;
  }
  return [];
}

/**
 * Abre o arquivo de um anexo para repassar ao navegador. O token só vai para o próprio GoProduct
 * (caminho /media/); arquivo guardado fora (URL pré-assinada https) é buscado sem o token.
 */
export async function gpOpenAttachment(env: Env, file: string): Promise<Response> {
  const target = new URL(file, GOPRODUCT_BASE);
  const internal = target.origin === GOPRODUCT_BASE && target.pathname.startsWith("/media/") && !target.pathname.includes("..");
  if (!internal && target.protocol !== "https:") throw new Error("endereço do anexo não permitido");
  const res = await fetch(internal ? `${GOPRODUCT_BASE}${target.pathname}${target.search}` : target.toString(), {
    headers: internal ? auth(env) : {}, redirect: "manual", signal: AbortSignal.timeout(30_000),
  });
  if (res.status !== 200) {
    await res.body?.cancel();
    throw new Error(res.status >= 300 && res.status < 400 ? "o GoProduct pediu login para entregar o arquivo" : `GoProduct anexo ${res.status}`);
  }
  return res;
}

/** Baixa uma imagem do GoProduct (caminho /media/... da API). */
export async function gpImage(env: Env, path: string): Promise<{ type: string; bytes: Uint8Array }> {
  const url = path.startsWith("http") ? path : `${GOPRODUCT_BASE}${path}`;
  const res = await fetch(url, { headers: auth(env), signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`GoProduct imagem ${res.status}`);
  return { type: res.headers.get("Content-Type") ?? "image/png", bytes: new Uint8Array(await res.arrayBuffer()) };
}
