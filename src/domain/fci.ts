import type { DB, Env } from "../env";
import { all, nowIso, run, upsertJson } from "../db/q";
import { gdiGet, itapevaConfigured } from "../integrations/itapeva";
import { hash } from "../sheet/sync";
import type { ItemCell } from "../shared/types";

// FCI pelo GDI (rota /api/v1/gdi/fci, criada pelo dono do GDI em 01/12/2026): cadastro do WebGex
// dos itens com posição de estoque em Itapeva (unidade 50001), com NCM, CEST, origem e se exige FCI
// (origem 3, 5 ou 8). Número, % de conteúdo importado e os valores da FCI vêm null até o WebGex
// expor a FCI na API; quando vierem, o item fica com FCI sozinho, sem mudar nada aqui.
const BASE = /^([A-Z]{2}\d{6})(NA|BR|NF|MN|QR|QM)?$/;
// Código do item no WebGex: número de 13 dígitos (0087568000002).
const WEBGEX_CODE = /^\d{8,14}$/;
const MAX_CALLS = 4;

export interface FciRow {
  cod_webgex: string;
  base_code: string | null;
  sku_wms: string | null;
  descricao: string | null;
  marca: string | null;
  ncm: string | null;
  origem: string | null;
  exige_fci: number;
  numero_fci: string | null;
  percentual: number | null;
  data_emissao: string | null;
  situacao: string | null;
}

const str = (v: unknown) => (v === undefined || v === null || v === "" ? null : String(v).trim() || null);
const numOrNull = (v: unknown) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** Códigos WebGex da planilha de produtos (Cód. Manual, Cód. QR Code Itapeva…) → código base do item. */
async function sheetCodes(db: DB): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const r of await all<{ base_code: string; webgex: string | null }>(db, `SELECT base_code, webgex FROM product_codes WHERE webgex IS NOT NULL AND webgex <> '{}'`)) {
    let codes: Record<string, string> = {};
    try {
      codes = JSON.parse(r.webgex ?? "{}");
    } catch {
      continue;
    }
    for (const v of Object.values(codes)) {
      for (const c of String(v).split(/[\s,;/]+/)) if (WEBGEX_CODE.test(c) && !out.has(c)) out.set(c, r.base_code);
    }
  }
  return out;
}

/** Código base do item: pelo SKU do WMS (TR004015MN → TR004015) ou pela planilha de produtos. */
function baseOf(sku: string | null, cod: string, sheet: Map<string, string>): string | null {
  const m = sku?.toUpperCase().match(BASE);
  return m ? m[1] : sheet.get(cod) ?? sheet.get(cod.replace(/^0+/, "")) ?? null;
}

/** Espelha o cadastro fiscal do GDI. Com `completo: false` o GDI ainda está carregando: chama de novo. */
export async function refreshFci(db: DB, env: Env): Promise<Record<string, unknown>> {
  if (!itapevaConfigured(env)) return { skipped: "ITAPEVA_API_KEY não configurada" };
  let r: Record<string, any> = {};
  for (let i = 0; i < MAX_CALLS; i++) {
    r = await gdiGet(env, "/api/v1/gdi/fci", {});
    if (r.completo !== false) break;
  }
  const linhas: Record<string, any>[] = r.linhas ?? [];
  const sheet = await sheetCodes(db);
  const prev = new Map((await all<{ cod_webgex: string; row_hash: string }>(db, `SELECT cod_webgex, row_hash FROM webgex_fci`)).map((x) => [x.cod_webgex, x.row_hash]));
  const now = nowIso();
  const rows: Record<string, unknown>[] = [];
  const seen: string[] = [];
  for (const l of linhas) {
    const cod = str(l.cod_webgex ?? l.id);
    if (!cod) continue;
    seen.push(cod);
    const sku = str(l.sku_wms);
    const row = {
      cod_webgex: cod,
      base_code: baseOf(sku, cod, sheet),
      sku_wms: sku,
      descricao: str(l.descricao),
      marca: str(l.marca),
      gtin: str(l.gtin),
      ncm: str(l.ncm),
      cest: str(l.cest),
      origem: str(l.origem),
      exige_fci: l.exige_fci ? 1 : 0,
      numero_fci: str(l.numero_fci),
      percentual: numOrNull(l.percentual_conteudo_importacao),
      valor_parcela_importada: numOrNull(l.valor_parcela_importada),
      valor_saida: numOrNull(l.valor_saida),
      data_emissao: str(l.data_emissao),
      situacao: str(l.situacao),
      numero_fci_anterior: str(l.numero_fci_anterior),
      atualizado_em: str(l.atualizado_em),
    };
    const h = hash(JSON.stringify(row));
    if (prev.get(cod) !== h) rows.push({ ...row, row_hash: h, updated_at: now });
  }
  const cols = ["cod_webgex", "base_code", "sku_wms", "descricao", "marca", "gtin", "ncm", "cest", "origem", "exige_fci", "numero_fci", "percentual", "valor_parcela_importada", "valor_saida", "data_emissao", "situacao", "numero_fci_anterior", "atualizado_em", "row_hash", "updated_at"];
  for (let i = 0; i < rows.length; i += 200) await upsertJson(db, "webgex_fci", cols, ["cod_webgex"], rows.slice(i, i + 200));
  // Só apaga o que saiu do cadastro quando a carga veio inteira.
  let removidos = 0;
  if (r.completo !== false && seen.length) {
    const gone = [...prev.keys()].filter((c) => !seen.includes(c));
    if (gone.length) await run(db, `DELETE FROM webgex_fci WHERE cod_webgex IN (SELECT value FROM json_each(?))`, [JSON.stringify(gone)]);
    removidos = gone.length;
  }
  const exigem = linhas.filter((l) => l.exige_fci);
  const out = {
    itens: linhas.length,
    completo: r.completo !== false,
    exigem_fci: exigem.length,
    com_numero: exigem.filter((l) => str(l.numero_fci)).length,
    ligados_ao_sku: linhas.filter((l) => baseOf(str(l.sku_wms), String(l.cod_webgex ?? l.id ?? ""), sheet)).length,
    gravados: rows.length,
    removidos,
  };
  console.log(`[fci] ${JSON.stringify(out)}`);
  return out;
}

/** Cadastro fiscal do WebGex pelos códigos base dos itens. */
export async function loadFci(db: DB, codes: string[]): Promise<Map<string, FciRow[]>> {
  const out = new Map<string, FciRow[]>();
  if (!codes.length) return out;
  const rows = await all<FciRow>(
    db,
    `SELECT cod_webgex, base_code, sku_wms, descricao, marca, ncm, origem, exige_fci, numero_fci, percentual, data_emissao, situacao
       FROM webgex_fci WHERE base_code IN (SELECT value FROM json_each(?)) ORDER BY exige_fci DESC, sku_wms, cod_webgex`,
    [JSON.stringify([...new Set(codes.map((c) => c.toUpperCase()))])],
  );
  for (const r of rows) out.set(r.base_code!, [...(out.get(r.base_code!) ?? []), r]);
  return out;
}

const ORIGEM: Record<string, string> = { "3": "mais de 40% importado", "5": "até 40% importado", "8": "mais de 70% importado" };
export const fmtNcm = (n: string | null) => (n && /^\d{8}$/.test(n) ? `${n.slice(0, 4)}.${n.slice(4, 6)}.${n.slice(6)}` : n ?? "");
const label = (r: FciRow) => r.sku_wms ?? r.cod_webgex;
const pct = (p: number | null) => (p == null ? "" : ` · ${p.toLocaleString("pt-BR", { maximumFractionDigits: 2 })}% importado`);

/** Todos os códigos do item que exigem FCI já têm o número no WebGex. */
export function fciDone(rows: FciRow[] | undefined): boolean {
  const need = (rows ?? []).filter((r) => r.exige_fci);
  return need.length > 0 && need.every((r) => r.numero_fci);
}

/** Célula da FCI pelo WebGex; null quando nenhum código do item exige FCI (vale a marcação e a etapa). */
export function fciCell(rows: FciRow[] | undefined): ItemCell | null {
  const need = (rows ?? []).filter((r) => r.exige_fci);
  if (!need.length) return null;
  const ok = need.filter((r) => r.numero_fci);
  if (ok.length === need.length) {
    return { state: "done", detail: `FCI no WebGex: ${need.map((r) => `${label(r)} nº ${r.numero_fci}${pct(r.percentual)}`).join(" · ")}` };
  }
  const origens = [...new Set(need.map((r) => r.origem ?? ""))].map((o) => `origem ${o}${ORIGEM[o] ? `, ${ORIGEM[o]}` : ""}`).join(" / ");
  const ncms = [...new Set(need.map((r) => fmtNcm(r.ncm)).filter(Boolean))].join(", ");
  const falta = need.filter((r) => !r.numero_fci).map(label).join(", ");
  return {
    state: ok.length ? "doing" : "todo",
    pct: ok.length / need.length,
    detail: `Exige FCI no WebGex (${origens}${ncms ? ` · NCM ${ncms}` : ""}) · sem número ainda: ${falta}`,
  };
}
