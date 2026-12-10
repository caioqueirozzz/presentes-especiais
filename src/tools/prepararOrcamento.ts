import { z } from "zod";
import type { BrindeMeClient } from "../integrations/brindeme/client.js";
import { translateApiError } from "../integrations/brindeme/errors.js";
import { arredondar } from "../integrations/brindeme/mappers.js";
import type { ConversationState } from "../agent/state.js";
import { cotacaoValida, cotarAoVivo, cotou, guardarCotacoes, type Cotacao } from "../catalogo/cotacao.js";
import { ehSobDemanda } from "../catalogo/sobDemanda.js";
import { normalizar } from "../busca/texto.js";
import { SEM_ESTOQUE_OFERECA_HUMANO } from "./cartao.js";
import { lembrarDetalhado, marcaUltimaMensagemCliente, type FichaPedido } from "../agent/state.js";

// Sem CPF, CNPJ nem endereço: quem emite o orçamento coleta no fechamento (decisão de 25/10, LGPD).
export const prepararOrcamentoSchema = z.object({
  tipo: z.enum(["PF", "PJ"]).describe("Tipo de pessoa: PF (física) ou PJ (jurídica)"),
  nome: z.string().min(2).describe("Nome do cliente ou da empresa"),
  email: z.string().optional().describe("E-mail que o cliente escreveu; omita se ele ainda não deu: a estimativa sai sem ele e o e-mail é pedido junto da confirmação"),
  itens: z.array(z.object({
    subproduto_id: z.string(),
    cor: z.string().max(60).optional().describe("Cor que o cliente pediu, como aparece na lista de cores (ex.: 'Preto'); o código confere com o subproduto_id"),
    quantidade: z.number().int().min(1),
  })).min(1).max(100),
  prazo_desejado: z.string().max(100).optional().describe("Prazo nas palavras do cliente, sem converter para data (ex.: 'até 20/11'); omita se ele não disse"),
  personalizacao: z.string().max(200).optional().describe("Se já tem a arte e quantas cores, ou se precisa de arte; omita se ele não disse"),
  observacoes: z.string().max(300).optional().describe("Observações adicionais (máx. 300 chars)"),
  escolha_do_cliente: z.string().max(200).optional().describe("Trecho da mensagem em que o cliente escolheu este produto entre as opções mostradas, com as palavras dele (ex.: 'a primeira', 'quero a de 44,89'). Obrigatório quando você mostrou mais de uma opção"),
});

export type PrepararOrcamentoInput = z.infer<typeof prepararOrcamentoSchema>;

export const AVISO_ESTIMATIVA =
  "Valor do site com personalização padrão. Personalização fora do padrão, frete e prazo a equipe confirma ao emitir o orçamento.";

export const reais = (v: number) => v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

/** A mesma linha vai ao cliente e à ficha da equipe: os dois veem o mesmo produto e a mesma cor. */
export function linhaDoItem(i: FichaPedido["resumo"]["itens"][number]): string {
  return `• ${i.quantidade}× ${i.nome_produto}${i.cor ? ` (${i.cor})` : ""} — ${reais(i.preco_unitario)} cada = ${reais(i.subtotal)}`;
}

const DIA = 86_400_000;

/**
 * O "dd/mm" do prazo já passou? O modelo recebe a data de hoje e mesmo assim aceitou 20/11 em 30/11 (fumaça).
 * Sem ano e mais de 60 dias atrás, é do ano que vem ("15/01" em dezembro).
 */
export function prazoJaPassou(prazo: string | undefined, agora = new Date()): boolean {
  const m = prazo?.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?\b/);
  if (!m) return false;
  const hoje = Date.parse(agora.toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" }));
  const ano = m[3] ? Number(m[3].length === 2 ? `20${m[3]}` : m[3]) : new Date(hoje).getUTCFullYear();
  const data = Date.UTC(ano, Number(m[2]) - 1, Number(m[1]));
  if (Number.isNaN(data) || data >= hoje) return false;
  return Boolean(m[3]) || hoje - data <= 60 * DIA;
}

export async function prepararOrcamentoHandler(
  input: PrepararOrcamentoInput,
  state: ConversationState,
  client: BrindeMeClient
) {
  if (prazoJaPassou(input.prazo_desejado)) {
    return {
      erro: "prazo_no_passado",
      prazo_desejado: input.prazo_desejado,
      hoje: new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" }),
      instrucao: "A data que o cliente pediu já passou. Diga isso a ele com a data de hoje e confirme o prazo antes do orçamento; depois chame preparar_orcamento de novo.",
    };
  }
  try {
    const itensSumario = [];
    let totalEstimado = 0;

    // Cache por produto: vários itens podem vir do mesmo produto.
    const cache = new Map<string, Awaited<ReturnType<typeof client.getProduct>>>();

    for (const pedido of input.itens) {
      const item = { ...pedido };
      // A listagem não traz subprodutos, então não dá para varrer o catálogo:
      // o produto de origem vem do mapa preenchido por buscar/detalhar.
      let produtoId = state.subprodutoParaProduto[item.subproduto_id];
      // buscar_produtos só mostra o id do produto; o modelo às vezes manda esse no lugar da cor.
      if (!produtoId && state.produtosDiscutidos.includes(item.subproduto_id)) {
        const produto = await client.getProduct(item.subproduto_id);
        for (const s of produto.subproducts) state.subprodutoParaProduto[s.id] = produto.id;
        // Resultado de ferramenta some no turno seguinte: sem isto, o "Aceito" do cliente voltava ao id do produto (#28).
        lembrarDetalhado(state, {
          id: produto.id,
          nome: produto.name,
          cores: produto.subproducts.filter((s) => s.status).map((s) => ({ subproduto_id: s.id, cor: s.color })),
        });
        const opcoes = produto.subproducts
          .filter((s) => s.status && (ehSobDemanda(produto.id) || s.stock > 0))
          .map((s) => ({ subproduto_id: s.id, cor: s.color, estoque: s.stock }));
        const cobrem = opcoes.filter((o) => ehSobDemanda(produto.id) || o.estoque >= item.quantidade);
        // Uma cor só, ou só uma cobre a quantidade: não há o que perguntar (loop de "confirma a cor?" no dogfooding de 09/11).
        const unica = opcoes.length === 1 ? opcoes[0] : cobrem.length === 1 ? cobrem[0] : undefined;
        if (!unica) {
          return {
            erro: "informe_a_cor",
            produto: produto.name,
            opcoes,
            instrucao:
              "Esse id é do produto, não da cor. Use o subproduto_id da cor que o cliente pediu; se ele aceitou qualquer cor, use uma com estoque que cubra a quantidade; se ele não disse, pergunte. Depois chame preparar_orcamento de novo.",
          };
        }
        item.subproduto_id = unica.subproduto_id;
        produtoId = produto.id;
      }
      if (!produtoId) {
        return {
          erro: "subproduto_desconhecido",
          subproduto_id: item.subproduto_id,
          instrucao:
            "Chame detalhar_produto para esse produto antes de preparar o orçamento.",
        };
      }

      let p = cache.get(produtoId);
      if (!p) {
        p = await client.getProduct(produtoId);
        cache.set(produtoId, p);
      }

      let sub = p.subproducts.find((x) => x.id === item.subproduto_id);
      if (!sub) {
        return { erro: "subproduto_nao_encontrado", subproduto_id: item.subproduto_id };
      }
      // O modelo copia o UUID da cor vizinha na lista (teste de 19/11): a cor em texto decide
      // Sem variação de cor (color vazio), a cor citada é do nome do produto ("brim preto", teste real de 03/12)
      if (pedido.cor && sub.color.trim() && normalizar(pedido.cor) !== normalizar(sub.color)) {
        const daCor = p.subproducts.find((x) => x.status && normalizar(x.color) === normalizar(pedido.cor!));
        if (!daCor) {
          return {
            erro: "cor_nao_encontrada",
            cor_pedida: pedido.cor,
            cores_disponiveis: p.subproducts.filter((x) => x.status).map((x) => x.color),
            instrucao: "Essa cor não existe neste produto. Ofereça ao cliente as cores_disponiveis e chame preparar_orcamento de novo com a que ele escolher.",
          };
        }
        sub = daCor;
        item.subproduto_id = daCor.id;
      }
      // Produto desativado na loja com a cor ainda ativa: buscar_produtos já não o sugere, o orçamento também não.
      if (!p.status) {
        return {
          erro: "produto_inativo",
          subproduto_id: item.subproduto_id,
          mensagem: `"${p.name}" não está mais disponível na loja.`,
        };
      }
      if (!sub.status) {
        return {
          erro: "subproduto_inativo",
          subproduto_id: item.subproduto_id,
          mensagem: `O subproduto "${sub.color}" de "${p.name}" está inativo.`,
        };
      }
      if (!ehSobDemanda(p.id) && sub.stock < item.quantidade) {
        const coresQueAtendem = p.subproducts
          .filter((s) => s.status && s.stock >= item.quantidade)
          .map((s) => ({ subproduto_id: s.id, cor: s.color }));
        // Sem a cor e as alternativas, o modelo chutava a cor no texto e inventava outra quantidade (25/10).
        return {
          erro: "estoque_insuficiente",
          subproduto_id: item.subproduto_id,
          cor: sub.color,
          estoque_disponivel: sub.stock,
          quantidade_solicitada: item.quantidade,
          cores_que_atendem: coresQueAtendem,
          instrucao: coresQueAtendem.length
            ? "Diga ao cliente qual cor não tem estoque. Se ele aceitou qualquer cor, prepare de novo com uma de cores_que_atendem; senão, ofereça essas cores. Nunca mude a quantidade sem ele pedir."
            : `Nenhuma cor tem estoque para essa quantidade. ${SEM_ESTOQUE_OFERECA_HUMANO} Nunca mude a quantidade sem ele pedir.`,
        };
      }
      if (item.quantidade < p.min_quantity) {
        return {
          erro: "abaixo_do_minimo",
          subproduto_id: item.subproduto_id,
          min_quantity: p.min_quantity,
          quantidade_solicitada: item.quantidade,
        };
      }

      const cotacao = cotacaoValida(state, item.subproduto_id, item.quantidade) ?? (await cotarUma(client, state, item.subproduto_id, item.quantidade));
      if (!cotacao || cotacao.centavos === 0) {
        return {
          erro: "preco_indisponivel",
          subproduto_id: item.subproduto_id,
          quantidade_solicitada: item.quantidade,
          instrucao: "transferir",
          motivo_sugerido: "outro",
          mensagem: "O site não deu o preço desta cor nesta quantidade: quem fecha o valor é a equipe.",
        };
      }
      const price = cotacao.centavos / 100;

      const subtotal = arredondar(price * item.quantidade);
      totalEstimado = arredondar(totalEstimado + subtotal);
      itensSumario.push({
        subproduto_id: item.subproduto_id,
        cor: sub.color,
        nome_produto: p.name,
        quantidade: item.quantidade,
        preco_unitario: price,
        subtotal,
      });
    }

    // O modelo às vezes prepara de novo no turno do "pode enviar": a mesma ficha já foi vista, a confirmação vale.
    const anterior = state.fichaPedido;
    // Sem o campo, vale o e-mail que o cliente já deu nesta conversa: o modelo omitia o do estado (replay de 02/12).
    const email = input.email?.trim() || state.cliente.email || "";
    // O e-mail que chega depois do resumo completa a mesma ficha (D4a de 02/12); outro e-mail é outro pedido.
    const emailNovo = anterior !== undefined && !anterior.resumo.email && email !== "";
    const mesmoPedido =
      anterior !== undefined &&
      anterior.resumo.tipo === input.tipo &&
      (emailNovo || anterior.resumo.email.toLowerCase() === email.toLowerCase()) &&
      chaveDosItens(anterior.resumo.itens) === chaveDosItens(itensSumario);

    // O nome chega conferido (runTurn): a correção do cliente entra na ficha que vai à equipe (SP-21 de 02/12)
    if (mesmoPedido && marcaUltimaMensagemCliente(state) !== anterior.mensagemDoResumo) {
      anterior.resumo.nome = input.nome;
      state.cliente.nome = input.nome;
    }

    if (mesmoPedido && emailNovo && marcaUltimaMensagemCliente(state) !== anterior.mensagemDoResumo) {
      anterior.resumo.email = email;
      state.cliente.email = email;
      return {
        status: "ficha_ja_apresentada",
        resumo: anterior.resumo,
        instrucao:
          'O cliente mandou o e-mail que faltava para enviar a estimativa que ele já viu: chame transferir_humano com motivo "orcamento_para_emitir" agora, sem mostrar o resumo de novo.',
      };
    }

    // Já mostrada e o cliente respondeu: vai à equipe a ficha que ele viu, não a reescrita (20/11 virou 2023-11-20),
    // e pedir confirmação de novo prendia o cliente num laço de "pode enviar" (conversas reais de 25/10).
    if (mesmoPedido && marcaUltimaMensagemCliente(state) !== anterior.mensagemDoResumo) {
      return {
        status: "ficha_ja_apresentada",
        resumo: anterior.resumo,
        instrucao:
          'O cliente já viu esta ficha. Se a última mensagem dele aceita o envio (qualquer forma: "pode enviar", "pode mandar pra equipe", "sim", "fechado"), chame transferir_humano com motivo "orcamento_para_emitir" agora, sem mostrar o resumo de novo. Se não confirma, responda só ao que ele disse, sem mostrar o resumo de novo nem pedir o e-mail de novo (o e-mail é pedido de novo quando ele aceitar o envio).',
      };
    }

    const ficha: FichaPedido = {
      mensagemDoResumo: mesmoPedido ? anterior.mensagemDoResumo : marcaUltimaMensagemCliente(state),
      resumo: {
        tipo: input.tipo,
        nome: input.nome,
        email,
        // Do número da conversa: a ficha não vai no nome de outro telefone.
        telefone: state.telefone,
        itens: itensSumario,
        total_estimado: totalEstimado,
        prazo_desejado: input.prazo_desejado,
        personalizacao: input.personalizacao,
        observacoes: input.observacoes,
        arte_refs: state.artes.map((a) => a.ref),
      },
    };

    state.fichaPedido = ficha;
    state.cliente.tipo = input.tipo;
    state.cliente.nome = input.nome;
    if (email) state.cliente.email = email;

    return {
      status: "estimativa_pronta",
      resumo: ficha.resumo,
      aviso: AVISO_ESTIMATIVA,
      // Pronto e literal: o modelo reescrevia o produto pedido no lugar do estimado, tirava a cor e trocava palavras do aviso (#26).
      resumo_para_cliente: [
        ...itensSumario.map(linhaDoItem),
        `Total estimado: ${reais(totalEstimado)}`,
        `_${AVISO_ESTIMATIVA}_`,
      ].join("\n"),
      instrucao: email
        ? 'Mostre resumo_para_cliente ao cliente exatamente como veio, sem reescrever produto, cor, valores nem o aviso, e pergunte se pode enviar para a equipe emitir o orçamento. Quando ele aceitar o envio numa nova mensagem, com quaisquer palavras ("pode enviar", "pode mandar pra equipe", "sim"), chame transferir_humano com motivo "orcamento_para_emitir".'
        : "Mostre resumo_para_cliente ao cliente exatamente como veio, sem reescrever produto, cor, valores nem o aviso, e na mesma mensagem peça o e-mail para a equipe enviar o orçamento. Quando ele mandar o e-mail, chame preparar_orcamento de novo com os mesmos itens e o e-mail.",
    };
  } catch (err) {
    return { erro: translateApiError(err) };
  }
}

function chaveDosItens(itens: Array<{ subproduto_id: string; quantidade: number }>): string {
  return itens.map((i) => `${i.subproduto_id}:${i.quantidade}`).sort().join("|");
}

async function cotarUma(client: BrindeMeClient, state: ConversationState, subprodutoId: string, quantidade: number): Promise<Cotacao | undefined> {
  const [r] = await cotarAoVivo(client, [{ subprodutoId, quantidade }]);
  guardarCotacoes(state, [r]);
  return cotou(r) ? r : undefined;
}
