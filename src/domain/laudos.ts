import type { DB, Env } from "../env";
import { all, nowIso, one, run, upsertJson } from "../db/q";
import { hash } from "../sheet/sync";
import { laudoDetail, laudosConfigured, laudosList } from "../integrations/laudos";
import type { DevInfoView, LaudoCandidate, LaudoView } from "../shared/types";
import { nameWords, openDevInfos } from "./dev";

// Laudos de Validação da Qualidade, lidos do app laudos-gocase a cada 10 minutos (dentro de /cron/minuto).
// O laudo não traz o pedido nem o item do Monday: liga ao lançamento pelo nome do produto, só quando não
// há dúvida, e o time corrige à mão na etapa de Validação da amostra.

const EVERY_MS = 10 * 60_000;
const PDF_PER_RUN = 15;
const str = (v: unknown): string => (v === undefined || v === null ? "" : String(v).trim());

/** Link do PDF no Drive ({pdf, pasta_fotos, enviado_em…} no laudo completo). */
function driveLink(d: unknown): string | null {
  if (!d) return null;
  if (typeof d === "string") return /^https?:\/\//.test(d) ? d : null;
  if (typeof d === "object") {
    const o = d as Record<string, unknown>;
    for (const k of ["pdf", "url", "link", "webViewLink"]) if (typeof o[k] === "string" && /^https?:\/\//.test(o[k] as string)) return o[k] as string;
  }
  return null;
}

/** O essencial do laudo, sem fotos, anexos nem o checklist item a item. */
function slim(l: Record<string, any>): Record<string, unknown> {
  const { fotos, anexos, versoes, eventos, dados, drive, ...rest } = l;
  const { itens, trad, tamanhos, medidas, med_lista, mascara_pos, pers_local, amostras, ...d } = (dados ?? {}) as Record<string, unknown>;
  return { ...rest, dados: d };
}

// ---------- Ligação ao lançamento pelo nome ----------

/** Palavras que não dizem qual é o produto (o nome do lançamento fala do drop, não do produto). */
const GENERIC = new Set(["novas", "nova", "novo", "novos", "cores", "cor", "drop", "linha", "copy", "modelo", "mais"]);
const plain = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
/** Categoria do laudo → etiquetas do nome do lançamento ([TÊXTIL], [TÉRMICOS]…) que combinam com ela. */
const TAGS: Record<string, string[]> = {
  textil: ["textil"],
  termicos: ["termicos", "termico"],
  mala: ["mala", "malas"],
  acessorios: ["mimo", "acessorio", "acessorios", "charm", "charms", "textil"],
  pets: ["pet", "pets", "textil"],
};

const devTag = (name: string): string | null => {
  const m = name.match(/\[([^\]]+)\]/);
  return m ? plain(m[1]) : null;
};
const coreWords = (name: string): string[] => [...new Set(nameWords(name).filter((w) => !GENERIC.has(w)))];

/** Quanto do nome do lançamento aparece no nome do produto do laudo: palavras em comum e a fração delas. */
export function laudoScore(devName: string, produto: string, categoria: string | null): { common: number; cover: number } {
  const tag = devTag(devName);
  const allowed = categoria ? TAGS[plain(categoria)] : undefined;
  if (tag && allowed && !allowed.includes(tag)) return { common: 0, cover: 0 };
  const core = coreWords(devName);
  const words = new Set(nameWords(produto));
  if (!core.length || !words.size) return { common: 0, cover: 0 };
  const common = core.filter((w) => words.has(w)).length;
  return { common, cover: common / core.length };
}

/** O lançamento do laudo: pelo menos 2 palavras e 2/3 do nome em comum, e sem empate com outro. */
export function autoMatch(produto: string, categoria: string | null, devs: { item_id: string; name: string }[]): { item_id: string; score: number } | null {
  const scored = devs
    .map((d) => ({ d, ...laudoScore(d.name, produto, categoria) }))
    .filter((x) => x.common >= 2 && x.cover >= 2 / 3)
    .sort((a, b) => b.cover - a.cover || b.common - a.common);
  if (!scored.length) return null;
  const [a, b] = scored;
  if (b && b.cover === a.cover && b.common === a.common) return null;
  return { item_id: a.d.item_id, score: Math.round(a.cover * 100) / 100 };
}

async function relink(db: DB, infos?: DevInfoView[]): Promise<number> {
  const devs = (infos ?? (await openDevInfos(db))).map((i) => ({ item_id: i.item_id, name: i.name }));
  const rows = await all<{ id: string; produto: string | null; categoria: string | null; item_auto: string | null; auto_score: number | null }>(db, `SELECT id, produto, categoria, item_auto, auto_score FROM laudos`);
  let changed = 0;
  for (const r of rows) {
    const m = r.produto ? autoMatch(r.produto, r.categoria, devs) : null;
    if ((m?.item_id ?? null) === r.item_auto && (m?.score ?? null) === r.auto_score) continue;
    await run(db, `UPDATE laudos SET item_auto = ?, auto_score = ? WHERE id = ?`, [m?.item_id ?? null, m?.score ?? null, r.id]);
    changed++;
  }
  return changed;
}

// ---------- Leitura ----------

export async function refreshLaudos(db: DB, env: Env, force = false): Promise<Record<string, unknown>> {
  if (!laudosConfigured(env)) return { skipped: "LAUDOS_API_KEY não configurada" };
  if (!force) {
    const last = await one<{ value: string }>(db, `SELECT value FROM settings WHERE key = 'laudos_sync'`);
    const at = last ? Date.parse(JSON.parse(last.value).at ?? "") : 0;
    if (Date.now() - at < EVERY_MS) return { skipped: "lido há menos de 10 min" };
  }
  const started = Date.now();
  const save = (v: Record<string, unknown>) =>
    run(db, `INSERT INTO settings (key, value) VALUES ('laudos_sync', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [JSON.stringify({ at: nowIso(), ...v })]);
  let list: Record<string, any>[];
  try {
    list = await laudosList(env);
  } catch (e) {
    const erro = (e as Error).message.slice(0, 300);
    await save({ erro });
    return { erro };
  }
  const now = nowIso();
  const rows = list
    .filter((l) => str(l.id) && !l.deleted_at)
    .map((l) => {
      const d = (l.dados ?? {}) as Record<string, unknown>;
      const row: Record<string, unknown> = {
        id: str(l.id),
        solicitacao_id: str(l.solicitacao_id) || null,
        produto: str(l.produto) || null,
        produto_norm: nameWords(str(l.produto)).join(" ") || null,
        categoria: str(l.categoria) || null,
        fornecedor: str(l.fornecedor) || null,
        sku: str(d.sku).toUpperCase() || null,
        etapa: str(d.etapa) || null,
        status: str(l.status) || null,
        resultado: str(l.resultado) || null,
        versao: Number(l.versao) || 1,
        finalizado_em: str(l.finalizado_em) || null,
        finalizado_por: str(l.finalizado_por) || null,
        drive: driveLink(l.drive),
        updated_at: str(l.updated_at) || null,
        data: JSON.stringify(slim(l)),
      };
      return { ...row, row_hash: hash(JSON.stringify(row)), synced_at: now } as Record<string, unknown>;
    });
  const prev = new Map((await all<{ id: string; row_hash: string }>(db, `SELECT id, row_hash FROM laudos`)).map((r) => [r.id, r.row_hash]));
  const changed = rows.filter((r) => prev.get(r.id as string) !== r.row_hash);
  if (changed.length) {
    const cols = ["id", "solicitacao_id", "produto", "produto_norm", "categoria", "fornecedor", "sku", "etapa", "status", "resultado", "versao", "finalizado_em", "finalizado_por", "drive", "updated_at", "data", "row_hash", "synced_at"];
    await upsertJson(db, "laudos", cols, ["id"], changed);
  }
  // Laudo que sumiu da lista (excluído no app de laudos) deixa de valer.
  const ids = new Set(rows.map((r) => r.id as string));
  const gone = [...prev.keys()].filter((id) => !ids.has(id));
  if (gone.length) await run(db, `DELETE FROM laudos WHERE id IN (SELECT value FROM json_each(?))`, [JSON.stringify(gone)]);
  // Link do PDF: a lista só diz se o laudo está no Drive; o link vem do laudo completo ('' = sem link).
  const needPdf = await all<{ id: string }>(
    db,
    `SELECT id FROM laudos WHERE status = 'finalizado' AND drive IS NULL AND json_extract(data, '$.no_drive') = 1 ORDER BY finalizado_em DESC LIMIT ?`,
    [PDF_PER_RUN],
  );
  let pdfs = 0;
  for (const { id } of needPdf) {
    const full = await laudoDetail(env, id).catch(() => undefined);
    if (full === undefined) continue;
    const link = driveLink(full?.drive);
    await run(db, `UPDATE laudos SET drive = ? WHERE id = ?`, [link ?? "", id]);
    if (link) pdfs++;
  }
  const ligados = await relink(db);
  const out = { laudos: rows.length, gravados: changed.length, removidos: gone.length, pdfs, religados: ligados, ms: Date.now() - started };
  await save(out);
  return out;
}

export async function laudosSyncStatus(db: DB): Promise<Record<string, unknown> | null> {
  const row = await one<{ value: string }>(db, `SELECT value FROM settings WHERE key = 'laudos_sync'`);
  return row ? JSON.parse(row.value) : null;
}

// ---------- Laudos de cada lançamento ----------

interface LaudoRow {
  id: string;
  produto: string | null;
  categoria: string | null;
  fornecedor: string | null;
  etapa: string | null;
  status: string | null;
  resultado: string | null;
  versao: number | null;
  finalizado_em: string | null;
  drive: string | null;
  data: string | null;
  item_auto: string | null;
  auto_score: number | null;
  link_item: string | null;
  linked: number;
}

const LAUDO_COLS = `l.id, l.produto, l.categoria, l.fornecedor, l.etapa, l.status, l.resultado, l.versao, l.finalizado_em, l.drive, l.data, l.item_auto, l.auto_score, k.item_id AS link_item, (k.laudo_id IS NOT NULL) AS linked`;

function toView(r: LaudoRow): LaudoView {
  const data = JSON.parse(r.data ?? "{}");
  return {
    id: r.id,
    produto: r.produto ?? "",
    categoria: r.categoria,
    fornecedor: r.fornecedor,
    etapa: r.etapa,
    status: r.status ?? "aberto",
    resultado: r.resultado,
    versao: Number(r.versao) || 1,
    criado_em: data.created_at ?? null,
    finalizado_em: r.finalizado_em,
    pdf: r.drive || null,
    via: r.linked ? "manual" : "nome",
  };
}

/** Laudos ligados a cada lançamento (à mão vale mais que o automático). */
export async function laudosByItem(db: DB, itemIds: string[]): Promise<Map<string, LaudoView[]>> {
  const out = new Map<string, LaudoView[]>();
  if (!itemIds.length) return out;
  const rows = await all<LaudoRow>(
    db,
    `SELECT ${LAUDO_COLS} FROM laudos l LEFT JOIN laudo_links k ON k.laudo_id = l.id
      WHERE (k.laudo_id IS NOT NULL AND k.item_id IN (SELECT value FROM json_each(?)))
         OR (k.laudo_id IS NULL AND l.item_auto IN (SELECT value FROM json_each(?)))`,
    [JSON.stringify(itemIds), JSON.stringify(itemIds)],
  );
  for (const r of rows) {
    const item = r.linked ? r.link_item : r.item_auto;
    if (!item) continue;
    out.set(item, [...(out.get(item) ?? []), toView(r)]);
  }
  for (const list of out.values()) list.sort(byNewest);
  return out;
}

/** Mais recente primeiro: data de criação, depois o número do laudo. */
const byNewest = (a: { criado_em: string | null; id: string }, b: { criado_em: string | null; id: string }) => (b.criado_em ?? "").localeCompare(a.criado_em ?? "") || Number(b.id) - Number(a.id);

/** Laudos para ligar à mão, os mais parecidos com o nome do lançamento primeiro. */
export async function laudoCandidates(db: DB, itemId: string): Promise<LaudoCandidate[]> {
  const item = await one<{ name: string }>(db, `SELECT name FROM monday_items WHERE item_id = ?`, [itemId]);
  const name = item?.name ?? "";
  const rows = await all<LaudoRow>(db, `SELECT ${LAUDO_COLS} FROM laudos l LEFT JOIN laudo_links k ON k.laudo_id = l.id`);
  const linkedIds = [...new Set(rows.map((r) => (r.linked ? r.link_item : r.item_auto)).filter(Boolean) as string[])];
  const names = new Map(
    (linkedIds.length ? await all<{ item_id: string; name: string }>(db, `SELECT item_id, name FROM monday_items WHERE item_id IN (SELECT value FROM json_each(?))`, [JSON.stringify(linkedIds)]) : []).map((r) => [r.item_id, r.name]),
  );
  return rows
    .map((r) => {
      const v = toView(r);
      const at = r.linked ? r.link_item : r.item_auto;
      const s = laudoScore(name, v.produto, v.categoria);
      return { ...v, via: at ? v.via : null, item_id: at, item_name: at ? names.get(at) ?? null : null, score: s.common ? s.cover + s.common / 100 : 0 } as LaudoCandidate;
    })
    .sort((a, b) => b.score - a.score || byNewest(a, b))
    .slice(0, 80);
}

/** Liga o laudo a um lançamento à mão; com itemId null, desliga (e o automático não volta a ligar). */
export async function setLaudoLink(db: DB, laudoId: string, itemId: string | null, user: string): Promise<void> {
  if (!(await one(db, `SELECT 1 FROM laudos WHERE id = ?`, [laudoId]))) throw new Error("Laudo não encontrado");
  await run(
    db,
    `INSERT INTO laudo_links (laudo_id, item_id, by_email, at) VALUES (?, ?, ?, ?) ON CONFLICT(laudo_id) DO UPDATE SET item_id = excluded.item_id, by_email = excluded.by_email, at = excluded.at`,
    [laudoId, itemId, user, nowIso()],
  );
}

// ---------- Situação do laudo na Validação da amostra ----------

export const RESULTADO_LABEL: Record<string, string> = { A: "Aprovado", C: "Aprovado com concessão", R: "Reprovado" };

export interface LaudoState {
  state: "none" | "open" | "rejected" | "ok";
  text: string;
  /** O laudo mais recente de cada produto (cor), que é o que vale. */
  latest: LaudoView[];
}

/** Vale o laudo mais recente de cada produto: reprovado trava, aberto está em elaboração, aprovado (ou com concessão) libera. */
export function laudoState(list: LaudoView[]): LaudoState {
  if (!list.length) return { state: "none", text: "", latest: [] };
  const latest = new Map<string, LaudoView>();
  for (const l of [...list].sort(byNewest)) {
    const key = nameWords(l.produto).join(" ");
    if (!latest.has(key)) latest.set(key, l);
  }
  const cur = [...latest.values()];
  const of = (l: LaudoView) => `${l.produto}${l.etapa ? ` (${l.etapa})` : ""}`;
  const more = (n: number) => (n > 1 ? ` +${n - 1}` : "");
  const rejected = cur.filter((l) => l.status === "finalizado" && l.resultado === "R");
  if (rejected.length) return { state: "rejected", text: `Laudo técnico reprovado: ${of(rejected[0])}${more(rejected.length)}`, latest: cur };
  const open = cur.filter((l) => l.status !== "finalizado");
  if (open.length) return { state: "open", text: `Laudo técnico em elaboração: ${of(open[0])}${more(open.length)}`, latest: cur };
  const concessao = cur.some((l) => l.resultado === "C");
  return { state: "ok", text: `Laudo técnico aprovado${concessao ? " com concessão" : ""}${cur.length > 1 ? ` (${cur.length} produtos)` : ""}`, latest: cur };
}
