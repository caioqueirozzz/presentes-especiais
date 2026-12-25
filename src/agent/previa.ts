import type { BrindeMeClient } from "../integrations/brindeme/client.js";
import { previaCrm } from "../integrations/crm/previa.js";
import type { Logger } from "../logging/logger.js";
import type { ArquivoRecebido, ConversationState } from "./state.js";

/*
 * Gatilho da prévia automática (spec de 02/12, §5): no fim do turno, com uma logo em imagem e um produto definido,
 * o agente pede ao CRM a prévia da logo no produto. Decidido pelo código: o prompt da Lia não muda.
 */

/**
 * Marcadores que o evento previa_enviada grava no histórico (texto montado pelo worker do CRM, numa linha só).
 * São do sistema: a trava de envio não deixa o modelo repeti-los ao cliente.
 */
export const MARCADOR_PREVIA = "[Prévia enviada ao cliente:";
export const MARCADOR_PREVIA_FALHOU = "[Não foi possível gerar a prévia; o caso foi para a equipe de design]";

export const FRASE_PREVIA =(nome: string) => `Vou montar uma prévia com a sua logo no produto ${nome} e te mando aqui em instantes.`;

const MIMES_PREVIA = new Set(["image/png", "image/jpeg", "image/webp", "image/svg+xml"]);

/** O pedido atual: o mesmo par logo×produto num pedido novo ganha prévia nova. */
export const pedidoRef = (state: Pick<ConversationState, "novoPedidoIniciadoEm" | "conversaId">) => state.novoPedidoIniciadoEm ?? state.conversaId;

/** Os arquivos do pedido atual: num pedido novo, só os que chegaram depois que ele começou (arquivo sem data entra). */
export function arquivosDoPedido(state: Pick<ConversationState, "arquivosRecebidos" | "novoPedidoIniciadoEm">): ArquivoRecebido[] {
  const inicio = state.novoPedidoIniciadoEm;
  return (state.arquivosRecebidos ?? []).filter((a) => !inicio || !a.recebidoEm || a.recebidoEm >= inicio);
}

type Produto = { id: string; nome: string; cor?: string };

function itensDoPedido(state: ConversationState): Produto[] {
  const itens = state.fichaPedido?.resumo.itens ?? state.orcamentoEnviado?.itens;
  if (itens?.length) {
    return itens.flatMap((i) => {
      const id = state.subprodutoParaProduto[i.subproduto_id];
      return id ? [{ id, nome: i.nome_produto, cor: i.cor }] : [];
    });
  }
  const detalhados = state.produtosDetalhados ?? [];
  const escolhidos = (state.escolhidosSemFicha ?? []).flatMap((i) => {
    const p = [...detalhados, ...(state.ultimasOpcoes ?? [])].find((x) => x.cores?.some((c) => c.subproduto_id === i.subproduto_id));
    // O modelo copia o id da cor vizinha: a cor em texto decide, como em preparar_orcamento
    const cor = p?.cores?.find((c) => mesmaCor(c.cor, i.cor)) ?? p?.cores?.find((c) => c.subproduto_id === i.subproduto_id);
    return p ? [{ id: p.id, nome: p.nome, cor: cor?.cor }] : [];
  });
  if (escolhidos.length) return escolhidos;
  if (detalhados.length !== 1) return [];
  const [d] = detalhados;
  // Sem a cor, a prévia saía sobre a foto principal: ele pediu preto e recebeu vinho (teste real de 23/12)
  const cor = d.corPedida ?? state.ultimasOpcoes?.find((o) => o.id === d.id)?.corPedida;
  return [{ id: d.id, nome: d.nome, ...(cor ? { cor } : {}) }];
}

/** Por produto, na ordem em que o cliente citou: o nome e as cores distintas da ficha (ou do orçamento). */
function produtosDoPedido(state: ConversationState): Array<{ id: string; nome: string; cores: Array<string | undefined> }> {
  // Busca nova sem o produto: o cliente mudou de assunto e a ficha ficou do pedido anterior (teste real de 03/12)
  const opcoes = state.ultimasOpcoes ?? [];
  const grupos = new Map<string, { id: string; nome: string; cores: Array<string | undefined> }>();
  for (const p of itensDoPedido(state)) {
    if (opcoes.length > 0 && !opcoes.some((o) => o.id === p.id)) continue;
    const g = grupos.get(p.id) ?? grupos.set(p.id, { id: p.id, nome: p.nome, cores: [] }).get(p.id)!;
    if (!g.cores.some((c) => mesmaCor(c, p.cor))) g.cores.push(p.cor);
  }
  return [...grupos.values()];
}

const mesmaCor = (a?: string, b?: string) => (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();
const mesmoPar = (a: Produto, b: Produto) => a.id === b.id && mesmaCor(a.cor, b.cor);
const comCor = (p: { id: string; nome: string }, cor?: string): Produto => (cor ? { id: p.id, nome: p.nome, cor } : { id: p.id, nome: p.nome });

/** Sem cor, vale a prévia do produto em qualquer cor: a mesma peça saía de novo, sem ninguém pedir (fumaça de 24/12). */
export function jaPedida(state: ConversationState, arteRef: string, id: string, cor?: string): boolean {
  return state.previas?.some((p) => p.arteRef === arteRef && p.produtoId === id && (!cor || mesmaCor(p.cor, cor))) ?? false;
}

/** Uma prévia por produto, na 1ª cor citada; as outras cores do mesmo produto só quando o cliente pede (previa_outras_cores). */
export function produtosParaPrevia(state: ConversationState): Produto[] {
  const pedidas = state.coresPedidasNaPrevia ?? [];
  const semCorValida = (id: string) => state.produtosDetalhados?.some((d) => d.id === id && d.corRecusada) ?? false;
  const doPedido = produtosDoPedido(state).flatMap((g) => [
    ...g.cores.filter((c) => c || !semCorValida(g.id)).filter((c, i) => i === 0 || pedidas.some((x) => mesmaCor(x, c))).map((c) => comCor(g, c)),
    ...extrasDe(state, g).map((c) => comCor(g, c)),
  ]);
  const extras = (state.produtosExtrasNaPrevia ?? []).filter((e, i, todos) => ![...doPedido, ...todos.slice(0, i)].some((p) => mesmoPar(p, e)));
  return [...doPedido, ...extras];
}

/** Cores fora do pedido que o cliente pediu para ver neste produto. */
function extrasDe(state: ConversationState, g: { id: string; cores: Array<string | undefined> }): string[] {
  return (state.coresExtrasNaPrevia ?? []).filter((e) => e.produtoId === g.id && !g.cores.some((c) => mesmaCor(c, e.cor))).map((e) => e.cor);
}

/** Produtos do pedido que já têm prévia com a logo atual, e as cores já mostradas. */
export function produtosComPrevia(state: ConversationState): Array<{ id: string; nome: string; vistas: string[] }> {
  const arte = arteParaPrevia(state);
  if (!arte) return [];
  return produtosDoPedido(state).flatMap((g) => {
    const doPar = (state.previas ?? []).filter((p) => p.arteRef === arte.arteRef && p.produtoId === g.id);
    return doPar.length ? [{ id: g.id, nome: g.nome, vistas: doPar.flatMap((p) => (p.cor ? [p.cor] : [])) }] : [];
  });
}

/** Cores do pedido ainda sem prévia, nos produtos que já têm prévia com a logo atual. */
export function coresPendentes(state: ConversationState): Array<{ id: string; nome: string; cores: string[] }> {
  const arte = arteParaPrevia(state);
  if (!arte) return [];
  return produtosDoPedido(state).flatMap((g) => {
    const temPrevia = g.cores.some((c) => jaPedida(state, arte.arteRef, g.id, c));
    const cores = g.cores.filter((c): c is string => !!c && !jaPedida(state, arte.arteRef, g.id, c));
    return temPrevia && cores.length ? [{ id: g.id, nome: g.nome, cores }] : [];
  });
}

const juntar = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} e ${xs.at(-1)}` : (xs[0] ?? ""));

/** Uma frase por produto pedido no turno; oferece as cores que ainda faltam. */
function fraseDasPrevias(state: ConversationState, pedidas: Produto[]): string {
  const pendentes = coresPendentes(state);
  const porProduto = new Map<string, Produto[]>();
  for (const p of pedidas) porProduto.set(p.id, [...(porProduto.get(p.id) ?? []), p]);
  return [...porProduto.values()]
    .map((ps) => {
      const nome = ps[0].nome;
      const cores = ps.flatMap((p) => (p.cor ? [p.cor] : []));
      const faltam = pendentes.find((x) => x.id === ps[0].id)?.cores ?? [];
      const foraDoPedido = ps.some((p) => state.coresExtrasNaPrevia?.some((e) => e.produtoId === p.id && mesmaCor(e.cor, p.cor)));
      const outroProduto = ps.some((p) => state.produtosExtrasNaPrevia?.some((e) => mesmoPar(e, p)));
      const fim = `${outroProduto ? PEDIDO_IGUAL_PRODUTO : foraDoPedido ? PEDIDO_IGUAL : ""}${oferta(faltam)}`;
      if (cores.length > 1) return `Vou montar as prévias do produto ${nome} nas cores ${juntar(cores)} e te mando aqui em instantes.${fim}`;
      if (!fim) return FRASE_PREVIA(nome);
      return `Vou montar uma prévia com a sua logo no produto ${nome}${cores[0] ? ` na cor ${cores[0]}` : ""} e te mando aqui em instantes.${fim}`;
    })
    .join(" ");
}
const PEDIDO_IGUAL = " É só uma prévia, o pedido continua igual: se quiser incluir ou trocar a cor, me avise.";
const PEDIDO_IGUAL_PRODUTO = " É só uma prévia, o pedido continua igual: se quiser trocar ou incluir este produto, me avise.";
const oferta = (faltam: string[]) => (faltam.length ? ` Se quiser ver nas outras cores (${juntar(faltam)}), é só pedir.` : "");

/** A última arte registrada cujo arquivo chegou pelo WhatsApp em imagem (PDF não dispara). */
export function arteParaPrevia(state: ConversationState): { arteRef: string; arquivo: ArquivoRecebido; posicao?: string } | null {
  for (const arte of [...state.artes].reverse()) {
    const arquivo = state.arquivosRecebidos?.find((a) => a.caminho === arte.arquivo);
    // O modelo registra a mesma logo de novo com outra posição: a referência é a do 1º registro, senão as prévias dela somem
    const arteRef = state.artes.find((a) => a.arquivo === arte.arquivo)!.ref;
    if (arquivo && MIMES_PREVIA.has(arquivo.mime)) return { arteRef, arquivo, ...(arte.posicao ? { posicao: arte.posicao } : {}) };
  }
  return null;
}

/** Devolve a frase a acrescentar à resposta, ou null quando nenhuma prévia foi pedida. Nunca lança. */
export async function pedirPreviaNoFimDoTurno(state: ConversationState, client: BrindeMeClient, logger: Logger): Promise<string | null> {
  try {
    return await pedirPrevias(state, client, logger);
  } finally {
    // Vale uma vez: logo reenviada depois refaz a prévia do pedido, não a de todo produto que ele quis comparar
    state.produtosExtrasNaPrevia = undefined;
  }
}

async function pedirPrevias(state: ConversationState, client: BrindeMeClient, logger: Logger): Promise<string | null> {
  if (state.canal !== "whatsapp" || state.modo !== "ia") return null;
  const arte = arteParaPrevia(state);
  if (!arte) return null;
  const catalogo = new Map<string, ReturnType<BrindeMeClient["getProduct"]>>();
  const pedidas: Produto[] = [];
  for (const produto of produtosParaPrevia(state)) {
    if (jaPedida(state, arte.arteRef, produto.id, produto.cor)) continue;
    try {
      if (!catalogo.has(produto.id)) catalogo.set(produto.id, client.getProduct(produto.id));
      const p = await catalogo.get(produto.id)!;
      const imagemUrl = p.subproducts.find((s) => s.image_url && mesmaCor(s.color, produto.cor))?.image_url ?? p.images?.[0]?.url;
      if (!imagemUrl) {
        logger.log({ type: "state_change", change: "previa_sem_foto" });
        continue;
      }
      const ref = pedidoRef(state);
      const r = await previaCrm.pedir({
        telefone: state.telefone,
        pedidoRef: ref,
        idempotencia: `${ref}:${arte.arteRef}:${produto.id}${produto.cor ? `:${produto.cor}` : ""}:v1`,
        arteRef: arte.arteRef,
        logo: arte.arquivo,
        produto: { ...produto, imagemUrl },
        ...(arte.posicao ? { posicao: arte.posicao } : {}),
      });
      const sub = produto.cor ? p.subproducts.find((s) => s.status && mesmaCor(s.color, produto.cor)) : undefined;
      if (sub) state.subprodutoParaProduto[sub.id] = produto.id;
      (state.previas ??= []).push({
        arteRef: arte.arteRef,
        produtoId: produto.id,
        produtoNome: produto.nome,
        ...(produto.cor ? { cor: produto.cor } : {}),
        ...(sub ? { subprodutoId: sub.id } : {}),
        pedidas: r.versao,
        ultimaId: r.previaId,
      });
      // Logo reenviada para um par que o CRM já tem: a prévia que existe já saiu (ou não vai sair); prometer de novo seria falso
      if (r.status !== "PENDENTE" && r.status !== "GERADA") {
        logger.log({ type: "state_change", change: `previa_ja_existente: ${r.status}` });
        continue;
      }
      logger.log({ type: "state_change", change: "previa_pedida" });
      pedidas.push(produto);
    } catch (err) {
      logger.log({ type: "state_change", change: `previa_crm_falhou: ${String(err).slice(0, 200)}` });
    }
  }
  return pedidas.length ? fraseDasPrevias(state, pedidas) : null;
}
