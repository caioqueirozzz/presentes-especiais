import { z } from "zod";
import type { ConversationState } from "../agent/state.js";
import type { BrindeMeClient } from "../integrations/brindeme/client.js";
import { arteParaPrevia, jaPedida } from "../agent/previa.js";
import { corCasa } from "../catalogo/cores.js";
import { ehSobDemanda } from "../catalogo/sobDemanda.js";

export const previaOutroProdutoSchema = z.object({
  produto_id: z.string().min(1).describe("Id do produto que o cliente apontou, como veio de buscar_produtos ou detalhar_produto"),
  cor: z.string().min(1).max(40).optional().describe("Cor em que ele quer ver; omita se não citou nenhuma"),
});

export type PreviaOutroProdutoInput = z.infer<typeof previaOutroProdutoSchema>;

type Saida = {
  status: "previas_pedidas" | "produto_desconhecido" | "cor_indisponivel" | "ja_enviada" | "sem_logo";
  produto?: string;
  cor?: string;
  cores_do_produto?: string[];
  instrucao?: string;
};

/** Há logo em imagem para aplicar: sem ela a ferramenta nem aparece para o modelo. */
export const podeVerOutroProduto = (state: ConversationState) => state.canal === "whatsapp" && arteParaPrevia(state) !== null;

function conhecido(state: ConversationState, id: string): boolean {
  return (
    Object.values(state.subprodutoParaProduto).includes(id) ||
    [...(state.ultimasOpcoes ?? []), ...(state.produtosDetalhados ?? [])].some((p) => p.id === id) ||
    (state.produtosMostrados ?? []).includes(id)
  );
}

/** Só marca o produto: a prévia sai do código no fim do turno, com a frase. O pedido não muda. */
export async function previaOutroProdutoHandler(input: PreviaOutroProdutoInput, state: ConversationState, client: BrindeMeClient): Promise<Saida> {
  const arte = arteParaPrevia(state);
  if (!arte) return { status: "sem_logo", instrucao: "Ainda não há logo em imagem nesta conversa. Peça a logo ao cliente." };
  if (!conhecido(state, input.produto_id)) {
    return { status: "produto_desconhecido", instrucao: "Use o id de um produto já mostrado. Se o cliente quer um que ainda não viu, chame buscar_produtos antes." };
  }

  const p = await client.getProduct(input.produto_id);
  const cores = p.subproducts.filter((s) => s.status && s.color && (s.stock > 0 || ehSobDemanda(p.id))).map((s) => s.color);
  const exata = (cor: string) => cores.find((c) => c.trim().toLowerCase() === cor.trim().toLowerCase()) ?? cores.find((c) => corCasa(cor, c));
  if (input.cor && !exata(input.cor)) {
    return { status: "cor_indisponivel", cores_do_produto: [...new Set(cores)], instrucao: "Nenhuma prévia foi pedida. Diga que esse produto não tem nessa cor e pergunte em qual de cores_do_produto ele quer ver." };
  }
  // Sem cor citada, a da prévia anterior, se este produto também a tem: o cliente está comparando os dois
  const anterior = [...(state.previas ?? [])].reverse().find((x) => x.cor)?.cor;
  const cor = input.cor ? exata(input.cor) : anterior && exata(anterior);

  if (jaPedida(state, arte.arteRef, p.id, cor)) {
    return { status: "ja_enviada", instrucao: "A prévia desse produto já foi pedida nesta conversa. Diga isso e pergunte se ele quer ver em outra cor ou em outro produto." };
  }
  (state.produtosExtrasNaPrevia ??= []).push({ id: p.id, nome: p.name, ...(cor ? { cor } : {}) });
  return { status: "previas_pedidas", produto: p.name, ...(cor ? { cor } : {}) };
}
