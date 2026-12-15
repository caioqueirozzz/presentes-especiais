import { config } from "../../config.js";

/** Score do lead no CRM, para a Lia decidir se faz as perguntas de design. */
export interface ScoreDoLead {
  score: number | null;
  /** O CRM não respondeu (diferente de lead sem score, que é normal num lead novo). */
  indisponivel: boolean;
}

const PRAZO_MS = 3_000;
/** O score muda a cada turno, por isso dura menos que o histórico de pedidos. */
const VALIDADE_MS = 15_000;

type Buscar = (telefone: string) => Promise<number | null>;

async function buscarNoCrm(telefone: string): Promise<number | null> {
  const res = await fetch(`${config.crm.url}/api/integracao/lead`, {
    method: "POST",
    headers: { "x-crm-secret": config.crm.segredo, "content-type": "application/json" },
    body: JSON.stringify({ telefone }),
    signal: AbortSignal.timeout(PRAZO_MS),
  });
  if (!res.ok) throw new Error(`CRM respondeu ${res.status}`);
  return ((await res.json()) as { score: number | null }).score;
}

let buscar: Buscar = buscarNoCrm;
const cache = new Map<string, { em: number; resultado: ScoreDoLead }>();

/** Injetável para teste (null volta ao CRM de verdade). Limpa o cache. */
export function setBuscarScoreDoLead(fn: Buscar | null): void {
  buscar = fn ?? buscarNoCrm;
  cache.clear();
}

export async function scoreDoLead(telefone: string): Promise<ScoreDoLead> {
  // A falta de configuração só barra a busca real: a injetada (testes, evals) não depende do .env
  if (buscar === buscarNoCrm && (!config.crm.url || config.crm.segredo.length < 16)) return { score: null, indisponivel: false };
  const guardado = cache.get(telefone);
  if (guardado && Date.now() - guardado.em < VALIDADE_MS) return guardado.resultado;
  let resultado: ScoreDoLead;
  try {
    const v: unknown = await buscar(telefone);
    const valido = v === null || (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 100);
    resultado = valido ? { score: v as number | null, indisponivel: false } : { score: null, indisponivel: true };
  } catch {
    resultado = { score: null, indisponivel: true }; // guardado também: com o CRM fora, não espera 3 s a cada mensagem
  }
  cache.set(telefone, { em: Date.now(), resultado });
  if (cache.size > 2_000) cache.delete(cache.keys().next().value!);
  return resultado;
}
