import type { DB } from "../env";
import { all, run } from "../db/q";
import { SKU_CODE } from "../sheet/normalize";

// Itens da planilha de importação sem código (coluna Chave vazia, e nem outra linha nem o nome no
// GoProduct deram o código): o Freeway completa pelo código da PO do pedido (lista de SKUs lida da
// PO do FileMaker), casando a descrição da PO com a do fornecedor (Item Supplier) ou com o SKU único.
// A planilha continua sem o código: os próximos passos cobram o preenchimento da Chave.

/** Descrição comparável: sem acento, minúscula, só letras e números ("WHITE CLOUD - IPHONE 17 PRO/18 PRO" → "whitecloudiphone17pro18pro"). */
export function compactName(s: string | null | undefined): string {
  return (s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

type PoIndex = Map<string, Map<string, Set<string>>>;

/** Códigos da PO por pedido e por descrição comparável. */
async function poIndex(db: DB): Promise<PoIndex> {
  const rows = await all<{ scope: string; code: string | null; name: string | null }>(db, `SELECT scope, code, name FROM sku_lists WHERE source = 'po' AND code IS NOT NULL`, []);
  const out: PoIndex = new Map();
  for (const r of rows) {
    const code = r.code!.trim().toUpperCase();
    if (!SKU_CODE.test(code) || !r.name) continue;
    const byName = out.get(r.scope) ?? new Map<string, Set<string>>();
    // A PO grava "descrição · cor" ("WHITE CLOUD - IPHONE 17 PRO/18 PRO · White"): vale com e sem a cor.
    const names = new Set([compactName(r.name), compactName(r.name.replace(/\s*·[^·]*$/, ""))].filter(Boolean));
    for (const name of names) byName.set(name, (byName.get(name) ?? new Set()).add(code));
    out.set(r.scope, byName);
  }
  return out;
}

/** Código da PO para um item: a descrição do fornecedor ou o SKU único igual à descrição de uma linha da PO (só quando é um código só). */
export function poCodeFor(index: PoIndex, item: { process_code: string; item_supplier?: string | null; sku?: string | null }): string | null {
  const byName = index.get(item.process_code);
  if (!byName) return null;
  for (const n of [compactName(item.item_supplier), compactName(item.sku)]) {
    const codes = n ? byName.get(n) : undefined;
    if (codes?.size === 1) return [...codes][0];
  }
  return null;
}

/**
 * Grava nos itens sem código o código da PO. Roda depois de cada leitura da planilha (que regrava
 * os itens alterados com o código da própria planilha) e depois de cada leitura das POs.
 */
export async function fillCodesFromPo(db: DB): Promise<{ itens: number; itens_embarque: number }> {
  const index = await poIndex(db);
  if (!index.size) return { itens: 0, itens_embarque: 0 };
  const processes = JSON.stringify([...index.keys()]);
  const out = { itens: 0, itens_embarque: 0 };
  for (const [table, label] of [["order_items", "itens"], ["shipment_items", "itens_embarque"]] as const) {
    const items = await all<{ id: string; process_code: string; item_supplier: string | null; sku: string | null }>(
      db,
      `SELECT id, process_code, item_supplier, sku FROM ${table} WHERE removed_at IS NULL AND (sku_code IS NULL OR sku_code = '') AND process_code IN (SELECT value FROM json_each(?))`,
      [processes],
    );
    const found = items.map((i) => ({ id: i.id, code: poCodeFor(index, i) })).filter((x) => x.code);
    if (!found.length) continue;
    const list = JSON.stringify(found);
    await run(
      db,
      `UPDATE ${table} SET sku_code = (SELECT json_extract(value, '$.code') FROM json_each(?) WHERE json_extract(value, '$.id') = ${table}.id)
        WHERE id IN (SELECT json_extract(value, '$.id') FROM json_each(?))`,
      [list, list],
    );
    out[label] = found.length;
  }
  return out;
}
