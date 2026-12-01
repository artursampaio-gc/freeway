import type { DB } from "../env";
import { all, nowIso, upsertJson } from "../db/q";
import { HttpError } from "./actions";

// E-mails da caixa importacoes@indbb.com.br. Um Apps Script dentro da própria caixa manda ao
// Freeway (POST /api/inbound/email, com uma chave gdk_ de administrador) os e-mails novos que
// citam um pedido (GOC/BBI) ou falam de embarque. O Freeway guarda sem duplicar (pelo id do
// Gmail), liga cada e-mail aos pedidos e fretes citados e mostra na página do pedido; a leitura
// da IA passa a ler os mais recentes de cada pedido.

export interface InboundEmail {
  id: string;
  thread?: string;
  date?: string;
  from?: string;
  to?: string;
  cc?: string;
  subject?: string;
  body?: string;
  attachments?: { name?: string; mime?: string; size?: number }[];
}

const MAX_BATCH = 50;
const MAX_BODY = 20_000;

/** Pedidos (BBI25286) e fretes (BBI25286-2) citados: "BBI25286.2", "BBI 25286-2", "bbi25286". */
export function codesIn(text: string): { processes: string[]; pis: string[] } {
  const processes = new Set<string>();
  const pis = new Set<string>();
  for (const m of text.matchAll(/\b(GOC|BBI)\s?-?(\d{5})(?:\s?[.-]\s?(\d{1,2})(?!\d))?/gi)) {
    const code = `${m[1].toUpperCase()}${m[2]}`;
    processes.add(code);
    if (m[3]) pis.add(`${code}-${Number(m[3])}`);
  }
  return { processes: [...processes], pis: [...pis] };
}

/** Parte nova do e-mail, sem a conversa citada abaixo (resposta, encaminhado de novo, "> ..."). */
export function topOf(body: string): string {
  const lines = body.replace(/\r/g, "").split("\n");
  const cut = lines.findIndex((l) =>
    /^\s*>/.test(l) ||
    /^\s*(De|From)\s*:/i.test(l) ||
    /^\s*(Em|On)\s.+(escreveu|wrote)\s*:\s*$/i.test(l) ||
    /^-{2,}\s*(Original Message|Mensagem original)/i.test(l) ||
    /^_{10,}/.test(l),
  );
  return (cut > 0 ? lines.slice(0, cut) : lines).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

/** Liga os e-mails aos pedidos: códigos GOC/BBI no assunto ou no texto e a Ref. trading / BL dos fretes. */
async function linksFor(db: DB, emails: { id: string; text: string }[]): Promise<{ email_id: string; process_code: string; pi_number: string | null }[]> {
  const refs = await all<{ process_code: string; pi_number: string; ref_bl: string }>(
    db,
    `SELECT process_code, pi_number, ref_bl FROM shipments WHERE removed_at IS NULL AND ref_bl IS NOT NULL AND length(trim(ref_bl)) >= 8`,
  );
  const known = new Set((await all<{ process_code: string }>(db, `SELECT process_code FROM orders`)).map((r) => r.process_code));
  const out = new Map<string, { email_id: string; process_code: string; pi_number: string | null }>();
  const add = (email_id: string, process_code: string, pi_number: string | null) => {
    if (!known.has(process_code)) return;
    out.set(`${email_id}|${process_code}|${pi_number ?? ""}`, { email_id, process_code, pi_number });
  };
  for (const e of emails) {
    const { processes, pis } = codesIn(e.text);
    for (const p of processes) if (!pis.some((pi) => pi.startsWith(`${p}-`))) add(e.id, p, null);
    for (const pi of pis) add(e.id, pi.split("-")[0], pi);
    const upper = e.text.toUpperCase();
    for (const r of refs) if (upper.includes(r.ref_bl.trim().toUpperCase())) add(e.id, r.process_code, r.pi_number);
  }
  return [...out.values()];
}

/** Grava os e-mails recebidos (sem duplicar) e as ligações com os pedidos. */
export async function ingestEmails(db: DB, payload: unknown, by: string): Promise<{ recebidos: number; novos: number; ligados: number; religados: number }> {
  const list = Array.isArray((payload as any)?.messages) ? ((payload as any).messages as InboundEmail[]) : [];
  if (list.length > MAX_BATCH) throw new HttpError(400, `Mande no máximo ${MAX_BATCH} e-mails por vez`);
  const clean = list
    .filter((m) => typeof m?.id === "string" && /^[\w.-]{6,200}$/.test(m.id))
    .map((m) => ({
      id: m.id,
      thread_id: str(m.thread, 200) || null,
      sent_at: str(m.date, 40) || null,
      from_addr: str(m.from, 300),
      to_addr: str(m.to, 1000),
      cc: str(m.cc, 1000),
      subject: str(m.subject, 500),
      body: str(m.body, MAX_BODY),
      attachments: JSON.stringify(
        (Array.isArray(m.attachments) ? m.attachments : []).slice(0, 30).map((a) => ({ name: str(a?.name, 200), mime: str(a?.mime, 100), size: Number(a?.size) || null })),
      ),
      received_at: nowIso(),
      received_by: by,
    }));
  const ids = clean.map((m) => m.id);
  const seen = new Set(
    ids.length ? (await all<{ id: string }>(db, `SELECT id FROM inbound_emails WHERE id IN (SELECT value FROM json_each(?))`, [JSON.stringify(ids)])).map((r) => r.id) : [],
  );
  const fresh = clean.filter((m) => !seen.has(m.id));
  if (fresh.length) {
    await upsertJson(db, "inbound_emails", ["id", "thread_id", "sent_at", "from_addr", "to_addr", "cc", "subject", "body", "attachments", "received_at", "received_by"], ["id"], fresh, { updateCols: [] });
  }
  const links = await linksFor(db, fresh.map((m) => ({ id: m.id, text: `${m.subject}\n${m.body}` })));
  // E-mails sem pedido dos últimos 60 dias: tenta de novo (o frete e a Ref. trading podem ter chegado depois na planilha).
  const orphans = await all<{ id: string; subject: string; body: string }>(
    db,
    `SELECT id, subject, body FROM inbound_emails e WHERE NOT EXISTS (SELECT 1 FROM email_links l WHERE l.email_id = e.id)
        AND e.received_at >= ? AND e.id NOT IN (SELECT value FROM json_each(?)) LIMIT 300`,
    [new Date(Date.now() - 60 * 86400_000).toISOString(), JSON.stringify(fresh.map((m) => m.id))],
  );
  const relinks = await linksFor(db, orphans.map((m) => ({ id: m.id, text: `${m.subject}\n${m.body}` })));
  const all_ = [...links, ...relinks];
  if (all_.length) await upsertJson(db, "email_links", ["email_id", "process_code", "pi_number"], ["email_id", "process_code", "pi_number"], all_.map((l) => ({ ...l, pi_number: l.pi_number ?? "" })), { updateCols: [] });
  return { recebidos: clean.length, novos: fresh.length, ligados: new Set(links.map((l) => l.email_id)).size, religados: new Set(relinks.map((l) => l.email_id)).size };
}

export interface EmailView {
  id: string;
  sent_at: string | null;
  from: string;
  subject: string;
  /** Parte nova do e-mail, sem a conversa citada. */
  text: string;
  attachments: { name: string; mime: string; size: number | null }[];
  /** Fretes citados (BBI25286-2), quando o e-mail fala de um frete. */
  pis: string[];
}

/** E-mails ligados a um pedido, o mais recente primeiro. */
export async function emailsOf(db: DB, code: string, limit = 40, chars = 6000): Promise<EmailView[]> {
  const rows = await all<Record<string, any>>(
    db,
    `SELECT e.id, e.sent_at, e.from_addr, e.subject, e.body, e.attachments, group_concat(NULLIF(l.pi_number, ''), ',') AS pis
       FROM email_links l JOIN inbound_emails e ON e.id = l.email_id
      WHERE l.process_code = ?
      GROUP BY e.id ORDER BY COALESCE(e.sent_at, e.received_at) DESC LIMIT ?`,
    [code, limit],
  );
  return rows.map((r) => ({
    id: r.id,
    sent_at: r.sent_at ?? null,
    from: r.from_addr ?? "",
    subject: r.subject ?? "",
    text: topOf(r.body ?? "").slice(0, chars),
    attachments: JSON.parse(r.attachments ?? "[]"),
    pis: r.pis ? [...new Set(String(r.pis).split(","))] : [],
  }));
}

/** Quantos e-mails a caixa já mandou e quando chegou o último (para Configuração → Integrações). */
export async function emailStatus(db: DB): Promise<{ total: number; ligados: number; ultimo: string | null }> {
  const r = await all<{ total: number; ligados: number; ultimo: string | null }>(
    db,
    `SELECT (SELECT COUNT(*) FROM inbound_emails) AS total,
            (SELECT COUNT(DISTINCT email_id) FROM email_links) AS ligados,
            (SELECT MAX(received_at) FROM inbound_emails) AS ultimo`,
  );
  return r[0] ?? { total: 0, ligados: 0, ultimo: null };
}
