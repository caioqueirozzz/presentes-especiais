import { z } from "zod";
import type { BrindeMeClient } from "../integrations/brindeme/client.js";
import { ApiError, translateApiError } from "../integrations/brindeme/errors.js";
import { discutirProduto, lembrarDetalhado, type ConversationState } from "../agent/state.js";
import { cotarAoVivo, cotou, guardarCotacoes, MAX_CORES_COTADAS, type ResultadoCotacao } from "../catalogo/cotacao.js";
import { corCasa } from "../catalogo/cores.js";
import { proximoDegrau } from "../catalogo/faixasDeVenda.js";
import { ehSobDemanda } from "../catalogo/sobDemanda.js";
import { montarCartao, palavrasDoModelo, SEM_ESTOQUE_OFERECA_HUMANO, type Cartao } from "./cartao.js";

export const detalharProdutoSchema = z.object({
  produto_id: z.string().describe("ID do produto"),
  quantidade: z.number().int().positive().optional().describe("Quantidade desejada para calcular o preço"),
  cor: z.string().optional().describe("Cor que o cliente pediu para ver: o cartão sai com a foto dessa cor. Preencha sempre que ele citar uma cor deste produto"),
});

export type DetalharProdutoInput = z.infer<typeof detalharProdutoSchema>;

const AVISO_ESTOQUE = `Nenhuma cor tem estoque para essa quantidade. ${SEM_ESTOQUE_OFERECA_HUMANO} Nunca mude a quantidade sem ele pedir.`;

/** A cor cadastrada que o cliente citou ("preta" → Preto). Mais de uma possível: nenhuma. */
function acharCor<T extends { color: string }>(subs: T[], pedida: string): T | undefined {
  const alvo = palavrasDoModelo(pedida);
  if (!alvo.length) return undefined;
  const candidatas = subs.filter((s) => alvo.every((p) => palavrasDoModelo(s.color).includes(p)));
  return candidatas.find((s) => palavrasDoModelo(s.color).length === alvo.length) ?? (candidatas.length === 1 ? candidatas[0] : undefined);
}

export async function detalharProdutoHandler(
  input: DetalharProdutoInput,
  state: ConversationState,
  client: BrindeMeClient
) {
  try {
    const p = await client.getProduct(input.produto_id);
    const activeSubs = p.subproducts.filter((s) => s.status);
    const sobDemanda = ehSobDemanda(p.id);
    const q = input.quantidade;

    // Guarda de onde veio cada subproduto: preparar_orcamento precisa disso
    // para resolver o item sem varrer o catálogo inteiro.
    for (const s of p.subproducts) state.subprodutoParaProduto[s.id] = p.id;
    discutirProduto(state, p.id, p.name);
    const atende = (s: (typeof activeSubs)[number]) => sobDemanda || (q ? s.stock >= q : s.stock > 0);
    const daCor = input.cor ? acharCor(activeSubs, input.cor) : undefined;
    lembrarDetalhado(state, {
      id: p.id,
      nome: p.name,
      cores: activeSubs.map((s) => ({ subproduto_id: s.id, cor: s.color })),
      ...(daCor && atende(daCor) ? { corPedida: daCor.color } : input.cor && activeSubs.some((s) => s.color.trim()) ? { corRecusada: true } : {}),
    });

    const disponiveis = activeSubs.filter(atende);
    const precos = new Map<string, number>();
    let cotadas: Array<{ cor: string; cotacao: ResultadoCotacao }> = [];
    // Abaixo do mínimo não há preço a dar: nada é cotado.
    if (q && q >= p.min_quantity) {
      const aCotar = disponiveis.slice(0, MAX_CORES_COTADAS);
      const cotacoes = await cotarAoVivo(client, aCotar.map((s) => ({ subprodutoId: s.id, quantidade: q, proximoDegrau: proximoDegrau(s.prices, q) })));
      guardarCotacoes(state, cotacoes);
      for (const c of cotacoes) if (cotou(c) && c.centavos > 0) precos.set(c.subproduto_id, c.centavos / 100);
      cotadas = aCotar.map((s, i) => ({ cor: s.color, cotacao: cotacoes[i] }));
    }

    const subprodutos = activeSubs.map((s) => ({
      subproduto_id: s.id,
      cor: s.color,
      estoque: s.stock,
      disponivel: sobDemanda || s.stock > 0,
      preco_para_quantidade: precos.get(s.id) ?? null,
      // O modelo errou a conta (112 ≥ 100) e transferiu: a comparação sai pronta.
      atende_quantidade: q ? atende(s) : null,
    }));

    // "Quero em azul" com Azul claro e Azul escuro: nenhuma é "a" cor, mas dizer que não tem azul seria falso
    const parecidas = input.cor && !daCor ? activeSubs.filter((s) => corCasa(input.cor!, s.color)) : [];
    const corInexistente = Boolean(input.cor) && !daCor && parecidas.length === 0;
    // Foto de outra cor nunca vai como se fosse a pedida
    const corSemFoto = input.cor && !daCor?.image_url ? (daCor?.color ?? input.cor) : undefined;
    const semEstoqueNaCor = daCor && !atende(daCor) && disponiveis.length > 0;

    const cartoes: Cartao[] = [
      montarCartao({
        produto_id: p.id,
        nome: p.name,
        imagem_url: corSemFoto ? null : (daCor?.image_url ?? p.images[0]?.url ?? null),
        ...(corInexistente ? { cor_inexistente: input.cor } : { cor_sem_foto: corSemFoto }),
        quantidade: cotadas.length ? q : undefined,
        cotadas,
        outras: disponiveis.slice(cotadas.length).map((s) => s.color),
      }),
    ];

    return {
      id: p.id,
      nome: p.name,
      descricao: p.description,
      min_quantity: p.min_quantity,
      subprodutos_ativos: subprodutos,
      cores_que_atendem_quantidade: q ? subprodutos.filter((s) => s.atende_quantidade).map((s) => s.cor) : null,
      ...(q && disponiveis.length === 0 ? { aviso_estoque: AVISO_ESTOQUE } : {}),
      preco_para_quantidade_a_partir_de: precos.size ? Math.min(...precos.values()) : null,
      ...(!q
        ? { aviso: "Sem a quantidade não há preço: pergunte quantas unidades." }
        : q < p.min_quantity
          ? { aviso: `Abaixo do pedido mínimo de ${p.min_quantity} un.: não há preço para essa quantidade. Diga o mínimo ao cliente.` }
          : {}),
      imagens: p.images.map((i) => i.url),
      ...(corInexistente
        ? { aviso_cor: `Este produto não existe na cor "${input.cor}". Diga isso com clareza, cite as cores de subprodutos_ativos e ofereça buscar outros modelos nessa cor (buscar_produtos com cor).` }
        : parecidas.length
          ? { aviso_cor: `Há mais de uma cor parecida: ${parecidas.map((s) => s.color).join(", ")}. Pergunte qual delas.` }
          : semEstoqueNaCor
            ? { aviso_cor: `A cor ${daCor.color} existe, mas está sem estoque${q ? ` para ${q} un.` : ""}. Diga isso, cite as cores ${q ? "de cores_que_atendem_quantidade" : "disponíveis"} e ofereça o atendimento humano para confirmar.` }
            : {}),
      ...(daCor && corSemFoto ? { aviso_foto: `Não temos foto na cor ${daCor.color}. Diga isso; não apresente foto de outra cor como se fosse esta.` } : {}),
      personalizacoes: p.customizations.map((c) => `${c.type}: ${c.description}`),
      cartoes,
    };
  } catch (err) {
    // Id inventado pelo modelo não é a API fora do ar: não conta para a transferência por falha.
    if (err instanceof ApiError && err.status === 404) {
      return {
        resultado: "produto_nao_encontrado" as const,
        instrucao_ao_agente: "Esse produto_id não existe. Ache o produto com buscar_produtos e use o id que ele devolver; nunca invente id.",
      };
    }
    return { erro: translateApiError(err) };
  }
}
