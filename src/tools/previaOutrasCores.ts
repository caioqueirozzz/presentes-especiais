import { z } from "zod";
import type { ConversationState } from "../agent/state.js";
import type { BrindeMeClient } from "../integrations/brindeme/client.js";
import { coresPendentes, produtosComPrevia } from "../agent/previa.js";
import { ehSobDemanda } from "../catalogo/sobDemanda.js";

export const previaOutrasCoresSchema = z.object({
  cores: z
    .array(z.string().min(1).max(40))
    .max(20)
    .optional()
    .describe("Só as cores que o cliente citou. Se ele disse apenas 'outras cores', deixe vazio (= todas as do pedido que faltam)"),
});

export type PreviaOutrasCoresInput = z.infer<typeof previaOutrasCoresSchema>;

type Saida = {
  status: "previas_pedidas" | "cor_indisponivel" | "sem_cores_pendentes";
  cores?: string[];
  cores_indisponiveis?: string[];
  cores_do_produto?: string[];
  instrucao?: string;
};

const semAcento = (t: string) => t.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
/** "preto", "preta" e "pretas" são a mesma cor. */
const chave = (cor: string) => semAcento(cor).split(/\s+/).map((p) => p.replace(/s$/, "").replace(/[oa]$/, "")).join(" ");
const COR_COMUM =
  /\b(?:pret[oa]|branc[oa]|azu(?:l|i)|verde|vermelh[oa]|amarel[oa]|rosa|rox[oa]|laranja|cinza|prata|pratead[oa]|dourad[oa]|marro[mn]|bege|vinho|lilas|grafite|transparente)s?\b/;

/**
 * Só marca as cores: as prévias saem do código no fim do turno, com a frase.
 * Cor do pedido sai sempre. Cor do produto fora do pedido sai quando o cliente a citou ("e em verde?"): o modelo também
 * manda cores do catálogo quando ele só disse "outras cores" (03/12), e essas são descartadas.
 */
export async function previaOutrasCoresHandler(input: PreviaOutrasCoresInput, state: ConversationState, client: BrindeMeClient): Promise<Saida> {
  const comPrevia = produtosComPrevia(state);
  if (!comPrevia.length) return { status: "sem_cores_pendentes", instrucao: "Não há prévia do pedido atual. Siga o atendimento normal." };

  const validas = [...new Set(coresPendentes(state).flatMap((p) => p.cores))];
  const pedidas = input.cores ?? [];
  const doPedido = [...new Set(pedidas.flatMap((c) => validas.find((v) => chave(v) === chave(c)) ?? []))];
  const fora = pedidas.filter((c) => !validas.some((v) => chave(v) === chave(c)));

  const jaVistas = comPrevia.flatMap((p) => p.vistas).map(chave);
  const mensagem = chave([...state.historico].reverse().find((m) => m.role === "user")?.content.replace(/[^\p{L}\s]/gu, " ") ?? "");
  const naMensagem = (cor: string) => ` ${mensagem} `.includes(` ${chave(cor)} `);
  const ultima = semAcento([...state.historico].reverse().find((m) => m.role === "user")?.content ?? "");
  const daLia = chave([...state.historico].reverse().find((m) => m.role === "assistant")?.content.replace(/[^\p{L}\s]/gu, " ") ?? "");
  // "A primeira que você falou", "pode ser": uma cor só, que a Lia acabou de citar. Em "outra cor" a escolha seria do modelo, não dele
  const apontada =
    fora.length === 1 && ` ${daLia} `.includes(` ${chave(fora[0])} `) && !COR_COMUM.test(ultima) && !/\boutr[ao]s?\b/.test(ultima);
  const citadas = fora.filter((c) => (apontada || naMensagem(c)) && !jaVistas.includes(chave(c)));
  const citouOutraCor = citadas.length > 0 || (ultima.match(new RegExp(COR_COMUM, "g")) ?? []).some((c) => !jaVistas.includes(chave(c)));

  // Só consulta o catálogo quando o pedido não resolve sozinho
  const extras: Array<{ produtoId: string; cor: string }> = [];
  let doProduto: string[] = [];
  if (citadas.length || (!doPedido.length && fora.length) || !validas.length) {
    const catalogo = await Promise.all(
      comPrevia.map(async (p) => ({
        id: p.id,
        cores: (await client.getProduct(p.id)).subproducts.filter((s) => s.status && s.color && (s.stock > 0 || ehSobDemanda(p.id))).map((s) => s.color),
      }))
    );
    doProduto = [...new Set(catalogo.flatMap((p) => p.cores))];
    for (const c of citadas) for (const p of catalogo) {
      const cor = p.cores.find((x) => chave(x) === chave(c));
      if (cor) extras.push({ produtoId: p.id, cor });
    }
  }

  if (!doPedido.length && !extras.length) {
    if (fora.length && citouOutraCor) {
      return {
        status: "cor_indisponivel",
        cores_do_produto: doProduto,
        instrucao:
          "Nenhuma prévia foi pedida. Se a cor que o cliente disse está em cores_do_produto, chame de novo com ela. Se não está, diga que não temos esse produto nessa cor e cite as que temos.",
      };
    }
    if (!validas.length) {
      return {
        status: "sem_cores_pendentes",
        cores_do_produto: doProduto.filter((c) => !jaVistas.includes(chave(c))),
        instrucao: "O pedido não tem outra cor sem prévia. Se o cliente quer ver outra cor, pergunte qual de cores_do_produto; não prometa prévia antes de ele dizer.",
      };
    }
  }

  const cores = doPedido.length || extras.length ? doPedido : validas;
  if (cores.length) state.coresPedidasNaPrevia = [...new Set([...(state.coresPedidasNaPrevia ?? []), ...cores])];
  if (extras.length) state.coresExtrasNaPrevia = [...(state.coresExtrasNaPrevia ?? []), ...extras];
  const indisponiveis = citadas.filter((c) => !extras.some((e) => chave(e.cor) === chave(c)));
  return {
    status: "previas_pedidas",
    cores: [...new Set([...cores, ...extras.map((e) => e.cor)])],
    ...(indisponiveis.length ? { cores_indisponiveis: indisponiveis } : {}),
  };
}
