import type { DB, Env } from "../env";
import { all, nowIso, one, run } from "../db/q";
import { aiConfigured } from "../integrations/aiproxy";
import { SLACK_DM_SCOPES, SlackError, slackApi, slackConfigured, slackErrorInfo, slackErrorText } from "../integrations/slack";
import { chat, type ChatMessage } from "./chat";
import { APP_URL } from "./slack";

// Perguntas por mensagem direta ao app Freeway no Slack. O app do GoDeploy exige login, então o Slack não consegue
// avisar o Freeway de cada mensagem: uma rotina de 1 minuto lê as conversas do app (im:read + im:history) e responde
// com o mesmo motor da aba Perguntar, como a pessoa que perguntou (pelo e-mail dela no Slack).

/** Quantas conversas lê por rodada (limite do Slack: ~50 leituras por minuto). */
const CHECK_PER_RUN = 30;
/** Respostas por rodada e tempo máximo respondendo; o resto fica para a próxima. */
const ANSWERS_PER_RUN = 4;
const ANSWER_BUDGET_MS = 40_000;
/** Conversa com mensagem da pessoa nos últimos 30 min é lida em toda rodada; as outras, em rodízio. */
const ACTIVE_MS = 30 * 60_000;
/** Lista de conversas do app relida a cada 2 min (pega quem escreve pela primeira vez). */
const LIST_EVERY_MS = 2 * 60_000;
/** Ao conhecer uma conversa, responde só o que chegou nos últimos 2 min (nada do passado). */
const FIRST_LOOK_S = 120;
/** Histórico que vai junto com a pergunta (o Perguntar usa as últimas 8 mensagens). */
const HISTORY = 8;
const HISTORY_MS = 12 * 3600_000;
const LOCK_MS = 3 * 60_000;

const setting = async (db: DB, key: string) => (await one<{ value: string }>(db, `SELECT value FROM settings WHERE key = ?`, [key]))?.value ?? null;
const setSetting = (db: DB, key: string, value: string) =>
  run(db, `INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [key, value]);
const delSetting = (db: DB, key: string) => run(db, `DELETE FROM settings WHERE key = ?`, [key]);

/** Texto da IA (markdown simples) para o mrkdwn do Slack, sem deixar passar menções como <!channel>. */
export function toMrkdwn(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "<$2|$1>")
    .replace(/\*\*(.+?)\*\*/g, "*$1*")
    .replace(/^#{1,6}\s+(.+)$/gm, "*$1*")
    .replace(/(^|[\s(])((?:GOC|BBI)\d{5})((?:\.\d+)?)\b/g, (_m, pre, code, part) => `${pre}<${APP_URL}/#/p/${code}|${code}${part}>`);
}

interface DmRow {
  channel: string;
  slack_user: string;
  email: string | null;
  last_ts: string;
}

interface SlackMsg {
  ts: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  text?: string;
}

/** Relê a lista de conversas diretas do app e cadastra as novas (a partir de agora). */
async function refreshChannels(db: DB, env: Env): Promise<number> {
  const start = `${Math.floor(Date.now() / 1000) - FIRST_LOOK_S}.000000`;
  let cursor = "";
  let n = 0;
  for (let page = 0; page < 5; page++) {
    const d = await slackApi(env, "conversations.list", { types: "im", exclude_archived: "true", limit: "200", ...(cursor ? { cursor } : {}) });
    for (const c of (d.channels ?? []) as { id: string; user?: string; is_user_deleted?: boolean }[]) {
      if (!c.user || c.user === "USLACKBOT" || c.is_user_deleted) continue;
      n++;
      await run(db, `INSERT INTO slack_dm (channel, slack_user, last_ts) VALUES (?, ?, ?) ON CONFLICT(channel) DO NOTHING`, [c.id, c.user, start]);
    }
    cursor = d.response_metadata?.next_cursor ?? "";
    if (!cursor) break;
  }
  return n;
}

/** E-mail da pessoa no Slack (users:read.email), guardado na conversa. */
async function emailOf(db: DB, env: Env, dm: DmRow): Promise<string | null> {
  if (dm.email) return dm.email;
  const known = await one<{ email: string }>(db, `SELECT email FROM slack_users WHERE slack_id = ?`, [dm.slack_user]);
  let email = known?.email ?? null;
  if (!email) {
    const d = await slackApi(env, "users.info", { user: dm.slack_user });
    if (d.user?.is_bot || d.user?.deleted) return null;
    email = d.user?.profile?.email ? String(d.user.profile.email).toLowerCase() : null;
  }
  if (email) await run(db, `UPDATE slack_dm SET email = ? WHERE channel = ?`, [email, dm.channel]);
  return email;
}

async function post(db: DB, env: Env, channel: string, text: string, raw = text): Promise<void> {
  const d = await slackApi(env, "chat.postMessage", { channel, text, unfurl_links: "false", unfurl_media: "false" });
  await run(db, `INSERT OR IGNORE INTO slack_dm_log (channel, ts, role, text, created_at) VALUES (?, ?, 'assistant', ?, ?)`, [channel, String(d.ts ?? Date.now()), raw.slice(0, 4000), nowIso()]);
}

/** Responde uma pergunta (uma ou mais mensagens seguidas da pessoa) com o motor do Perguntar. */
async function answer(db: DB, env: Env, dm: DmRow, msgs: SlackMsg[]): Promise<"ok" | "sem_acesso" | "erro"> {
  const question = msgs.map((m) => m.text ?? "").join("\n").trim();
  for (const m of msgs) await run(db, `INSERT OR IGNORE INTO slack_dm_log (channel, ts, role, text, created_at) VALUES (?, ?, 'user', ?, ?)`, [dm.channel, m.ts, (m.text ?? "").slice(0, 4000), nowIso()]);
  let email: string | null = null;
  try {
    email = await emailOf(db, env, dm);
    const known = email ? await one(db, `SELECT 1 AS ok FROM users WHERE email = ?`, [email]) : null;
    if (!email || !known) {
      await post(db, env, dm.channel, `Para eu responder por aqui, abra o Freeway uma vez com o seu e-mail da Gocase: ${APP_URL}`);
      return "sem_acesso";
    }
    const since = new Date(Date.now() - HISTORY_MS).toISOString();
    const earlier = await all<{ role: "user" | "assistant"; text: string }>(
      db,
      `SELECT role, text FROM (SELECT role, text, ts FROM slack_dm_log WHERE channel = ? AND created_at >= ? AND ts < ? ORDER BY ts DESC LIMIT ?) ORDER BY ts`,
      [dm.channel, since, msgs[0].ts, HISTORY],
    );
    const history: ChatMessage[] = [...earlier.map((r) => ({ role: r.role, content: r.text })), { role: "user", content: question }];
    const r = await chat(db, env, email, history);
    await post(db, env, dm.channel, toMrkdwn(r.answer), r.answer);
    console.log(`[slack-dm] ${email}: ${question.slice(0, 80)} → ${r.consultas.length} consulta(s)`);
    return "ok";
  } catch (e) {
    console.log(`[slack-dm] erro ${email}: ${(e as Error).message.slice(0, 200)}`);
    await post(db, env, dm.channel, `Não consegui responder agora (${(e as Error).message.slice(0, 150)}). Tente de novo em instantes ou pergunte no Freeway: ${APP_URL}`).catch(() => {});
    return "erro";
  }
}

/** Rodada da rotina de 1 minuto: lê as conversas diretas do app e responde as perguntas novas. */
export async function answerSlackDms(db: DB, env: Env): Promise<Record<string, unknown>> {
  if (!slackConfigured(env)) return { skipped: "Slack não configurado" };
  if (!aiConfigured(env)) return { skipped: "IA não configurada" };
  const lock = await setting(db, "slack_dm_lock");
  if (lock && Date.now() - Date.parse(lock) < LOCK_MS) return { skipped: "rodada anterior ainda em andamento" };
  await setSetting(db, "slack_dm_lock", nowIso());
  const started = Date.now();
  const r = { conversas: 0, lidas: 0, perguntas: 0, respondidas: 0, sem_acesso: 0, erros: 0 } as Record<string, number | string>;
  try {
    const listedAt = await setting(db, "slack_dm_list_at");
    if (!listedAt || Date.now() - Date.parse(listedAt) > LIST_EVERY_MS) {
      r.conversas = await refreshChannels(db, env);
      await setSetting(db, "slack_dm_list_at", nowIso());
    }
    const active = new Date(Date.now() - ACTIVE_MS).toISOString();
    const dms = await all<DmRow>(
      db,
      `SELECT channel, slack_user, email, last_ts FROM slack_dm
        ORDER BY (COALESCE(last_msg_at, '') >= ?) DESC, COALESCE(checked_at, '') ASC LIMIT ?`,
      [active, CHECK_PER_RUN],
    );
    let answered = 0;
    for (const dm of dms) {
      const d = await slackApi(env, "conversations.history", { channel: dm.channel, oldest: dm.last_ts, inclusive: "false", limit: "20" });
      r.lidas = Number(r.lidas) + 1;
      const all_ = ((d.messages ?? []) as SlackMsg[]).sort((a, b) => Number(a.ts) - Number(b.ts));
      const mine = all_.filter((m) => m.user === dm.slack_user && !m.bot_id && !m.subtype && (m.text ?? "").trim());
      const newest = all_.length ? all_[all_.length - 1].ts : dm.last_ts;
      if (!mine.length) {
        await run(db, `UPDATE slack_dm SET last_ts = ?, checked_at = ? WHERE channel = ?`, [newest, nowIso(), dm.channel]);
        continue;
      }
      r.perguntas = Number(r.perguntas) + 1;
      // Sem tempo nesta rodada: não avança; a conversa fica ativa e é a primeira da próxima.
      if (answered >= ANSWERS_PER_RUN || Date.now() - started > ANSWER_BUDGET_MS) {
        await run(db, `UPDATE slack_dm SET last_msg_at = ? WHERE channel = ?`, [nowIso(), dm.channel]);
        continue;
      }
      // Avança antes de responder: a mesma pergunta nunca é respondida duas vezes.
      await run(db, `UPDATE slack_dm SET last_ts = ?, last_msg_at = ?, checked_at = ? WHERE channel = ?`, [newest, nowIso(), nowIso(), dm.channel]);
      answered++;
      const res = await answer(db, env, dm, mine);
      if (res === "ok") r.respondidas = Number(r.respondidas) + 1;
      else if (res === "sem_acesso") r.sem_acesso = Number(r.sem_acesso) + 1;
      else r.erros = Number(r.erros) + 1;
    }
    await delSetting(db, "slack_dm_error");
  } catch (e) {
    const info = slackErrorInfo(env, e);
    r.parou = slackErrorText(info, SLACK_DM_SCOPES);
    if (!(e instanceof SlackError) || e.code !== "ratelimited") await setSetting(db, "slack_dm_error", JSON.stringify({ ...info, at: nowIso() }));
  } finally {
    await delSetting(db, "slack_dm_lock");
  }
  r.ms = Date.now() - started;
  return r;
}

/** Situação das respostas por mensagem, para o cartão do Slack na Configuração. */
export async function slackDmStatus(db: DB): Promise<{ dm_error: string | null; dm_answered_7d: number }> {
  const raw = await setting(db, "slack_dm_error");
  const week = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
  const n = await one<{ n: number }>(db, `SELECT COUNT(*) AS n FROM slack_dm_log WHERE role = 'assistant' AND created_at >= ?`, [week]);
  return { dm_error: raw ? slackErrorText(JSON.parse(raw), SLACK_DM_SCOPES) : null, dm_answered_7d: n?.n ?? 0 };
}
