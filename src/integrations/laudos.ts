import type { Env } from "../env";

// Laudos de Validação de Produto da Qualidade (laudos-gocase.devgogroup.com), também no GoDeploy.
// O gateway aceita a chave gdk_ do secret LAUDOS_API_KEY no lugar do login; o app de laudos confere
// se o dono da chave é gestor do qa-gocase. O Freeway só faz GET, nunca grava.
export const LAUDOS_BASE = "https://laudos-gocase.devgogroup.com";

export const laudosConfigured = (env: Env): boolean => !!env.LAUDOS_API_KEY?.trim();

async function laudosGet(env: Env, path: string, timeoutMs = 60_000): Promise<any> {
  const res = await fetch(`${LAUDOS_BASE}${path}`, {
    headers: { Authorization: `Bearer ${env.LAUDOS_API_KEY?.trim()}`, Accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (res.status === 401) throw new Error("a chave LAUDOS_API_KEY foi recusada (401)");
  if (res.status === 403) throw new Error("o dono da chave LAUDOS_API_KEY não tem acesso ao app de laudos (403)");
  if (!res.ok) throw new Error(`Laudos ${res.status}: ${text.slice(0, 200)}`);
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Laudos respondeu sem JSON (${res.status}): ${text.slice(0, 120)}`);
  }
  if (json && json.ok === false) throw new Error(`Laudos: ${String(json.error ?? "erro sem mensagem").slice(0, 200)}`);
  return json;
}

/** Um laudo completo: traz o envio ao Drive ({pdf, pasta_fotos, enviado_em…}), que a lista não traz. */
export async function laudoDetail(env: Env, id: string): Promise<Record<string, any> | null> {
  const json = await laudosGet(env, `/api/laudos/${encodeURIComponent(id)}`, 20_000);
  return json?.laudo ?? null;
}

/** Todos os laudos (abertos e finalizados) que a chave enxerga. */
export async function laudosList(env: Env): Promise<Record<string, any>[]> {
  const json = await laudosGet(env, "/api/laudos");
  return Array.isArray(json?.laudos) ? json.laudos : [];
}
