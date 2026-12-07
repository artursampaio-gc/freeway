import type { Env } from "../env";
import { all } from "../db/q";
import { defineMcp, type McpTool, type ToolContext } from "../mcp/define";
import { fmtDate } from "../shared/labels";
import type { NextStep } from "../shared/types";
import { runTool, TOOLS, unitLine } from "./chat-tools";
import { TEAM_LABEL } from "./steps";
import { loadViews } from "./view";

// MCP do Freeway em /_mcp: só leitura. Reaproveita as consultas da aba Perguntar
// e soma as listas pessoais (pedidos seguidos, próximos passos, notificações).
// O gateway do GoDeploy exige login (OAuth ou chave gdk_) e manda o e-mail de quem chama.

const date = { type: "string", description: "Data AAAA-MM-DD" };
const text = (description: string) => ({ type: "string", description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });

const SCHEMAS: Record<string, Record<string, unknown>> = {
  pedido: obj({ codigo: text("Código do pedido: GOC12345 ou BBI12345") }, ["codigo"]),
  buscar_pedidos: obj({
    texto: text("Produto, SKU, descrição ou código"),
    fornecedor: text("Parte do nome do fornecedor"),
    status: { type: "string", enum: ["Aberta", "Finalizada", "Cancelada"], description: "Status da importação" },
  }),
  fretes: obj({
    status: text("pronto, booking, transito, desembaraco, agendada, entregue, on_hold (lista por vírgula)"),
    eta_desde: date,
    eta_ate: date,
    fornecedor: text("Parte do nome do fornecedor"),
    incluir_entregues: { type: "boolean", description: "Incluir fretes já entregues" },
  }),
  itapeva_ordens: obj({
    item: text("Código WMS (SKU + BR, ex.: TX241001BR)"),
    status: text("aguardando_planejamento, aguardando_separacao, em_separacao, abastecido, em_producao, pausado, concluido, cancelado (lista por vírgula)"),
    desde: date,
    ate: date,
    campo: { type: "string", enum: ["criado_em", "separacao_em", "abastecido_em", "producao_em", "concluido_em", "fiscal_em"], description: "Data usada no filtro (padrão criado_em)" },
    numero: text("Número da OP"),
    pedido: text("Número do pedido no GDI"),
  }),
  itapeva_estoque: obj({ busca: text("Código ou parte da descrição") }, ["busca"]),
  webgex_fci: obj({ busca: text("SKU (TR004015), código WebGex ou descrição; vazio = resumo") }),
  itapeva_romaneios: obj({ desde: date, ate: date }),
  itapeva_pausas: obj({ desde: date, ate: date }),
  estoque_wms: obj({ busca: text("Código (TX221004) ou parte do nome") }, ["busca"]),
  monday: obj({ busca: text("Texto no nome, nas colunas ou código do pedido"), quadro: text("Parte do nome do quadro") }, ["busca"]),
};

function who(ctx: ToolContext): { env: Env; user: string } {
  if (!ctx.userEmail) throw new Error("Faça login no Freeway para usar estas ferramentas.");
  return { env: ctx.env as unknown as Env, user: ctx.userEmail.toLowerCase() };
}

const fromChat: McpTool[] = Object.entries(TOOLS).map(([name, t]) => ({
  name,
  description: t.doc.replace(/^\w+ \{[^}]*\}:\s*/, ""),
  inputSchema: SCHEMAS[name] ?? obj({}),
  async handler(args, ctx) {
    const { env, user } = who(ctx);
    return runTool(env.DB, env, name, args, user);
  },
}));

async function watched(env: Env, user: string): Promise<string[]> {
  const rows = await all<{ process_code: string }>(env.DB, `SELECT process_code FROM watchers WHERE user_email = ? ORDER BY created_at DESC`, [user]);
  return rows.map((r) => r.process_code);
}

async function teamsOf(env: Env, user: string): Promise<string[]> {
  const rows = await all<{ team_key: string }>(env.DB, `SELECT team_key FROM team_members WHERE user_email = ?`, [user]);
  return rows.map((r) => r.team_key);
}

const stepLine = (n: NextStep) => `${n.unit_display} · ${n.label}${n.team ? ` · time ${TEAM_LABEL[n.team] ?? n.team}` : ""}${n.ai ? " · sugerido pela IA" : ""}`;

const personal: McpTool[] = [
  {
    name: "seguindo",
    description: "Pedidos que você segue no Freeway (Minhas Observações), com progresso, saúde, etapa atual e próximo marco.",
    inputSchema: obj({}),
    async handler(_args, ctx) {
      const { env, user } = who(ctx);
      const views = await loadViews(env.DB, await watched(env, user), user);
      const units = views.flatMap((v) => v.units);
      return units.length ? `${units.length} pedidos/fretes seguidos:\n${units.map(unitLine).join("\n")}` : "Você não segue nenhum pedido.";
    },
  },
  {
    name: "meus_proximos_passos",
    description: "Seus próximos passos: os dos pedidos que você segue (sem time ou do seu time) e, se você está num time, os do time nos pedidos seguidos por outras pessoas.",
    inputSchema: obj({}),
    async handler(_args, ctx) {
      const { env, user } = who(ctx);
      const codes = await watched(env, user);
      const teams = await teamsOf(env, user);
      const steps = (codes: string[]) => loadViews(env.DB, codes, user).then((vs) => vs.flatMap((v) => v.units.flatMap((u) => u.next_steps)));
      const mine = (await steps(codes)).filter((n) => !n.team || teams.includes(n.team));
      let team: NextStep[] = [];
      if (teams.length) {
        const mineSet = new Set(codes);
        const others = (await all<{ process_code: string }>(env.DB, `SELECT DISTINCT process_code FROM watchers`)).map((r) => r.process_code).filter((c) => !mineSet.has(c));
        team = (await steps(others)).filter((n) => n.team && teams.includes(n.team));
      }
      const out = [`Seus times: ${teams.map((t) => TEAM_LABEL[t] ?? t).join(", ") || "nenhum"}`];
      out.push(mine.length ? `## Nos pedidos que você segue (${mine.length})\n${mine.map(stepLine).join("\n")}` : "Nenhum próximo passo nos pedidos que você segue.");
      if (teams.length) out.push(team.length ? `## Do seu time em outros pedidos (${team.length})\n${team.map(stepLine).join("\n")}` : "Nada pendente do seu time em outros pedidos.");
      return out.join("\n");
    },
  },
  {
    name: "notificacoes",
    description: "Suas notificações recentes do Freeway (mudanças de etapa, fretes, prazos), mais novas primeiro. Só leitura: não marca como lidas.",
    inputSchema: obj({
      nao_lidas: { type: "boolean", description: "Só as não lidas" },
      limite: { type: "integer", minimum: 1, maximum: 100, description: "Quantas (padrão 30)" },
    }),
    async handler(args, ctx) {
      const { env, user } = who(ctx);
      const limit = Math.min(100, Math.max(1, Number(args.limite) || 30));
      const rows = await all<{ process_code: string | null; pi_number: string | null; title: string; body: string | null; created_at: string; read_at: string | null }>(
        env.DB,
        `SELECT n.process_code, n.pi_number, n.title, n.body, n.created_at, r.read_at
           FROM notification_recipients r JOIN notifications n ON n.id = r.notification_id
          WHERE r.user_email = ? AND (? = 0 OR r.read_at IS NULL) ORDER BY n.id DESC LIMIT ?`,
        [user, args.nao_lidas ? 1 : 0, limit],
      );
      if (!rows.length) return args.nao_lidas ? "Nenhuma notificação não lida." : "Nenhuma notificação.";
      return rows
        .map((r) => `${fmtDate(r.created_at.slice(0, 10), true)}${r.read_at ? "" : " · NÃO LIDA"} · ${r.pi_number ?? r.process_code ?? "-"} · ${r.title}${r.body ? ` · ${r.body.slice(0, 200)}` : ""}`)
        .join("\n");
    },
  },
];

export const mcp = defineMcp({ name: "freeway", version: "1.0.0", tools: [...fromChat, ...personal] });
