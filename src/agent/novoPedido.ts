import { GRUPOS_SINONIMOS, sinonimosDe } from "../busca/sinonimos.js";
import { normalizar, radical, tokenizar } from "../busca/texto.js";
import type { ConversationState } from "./state.js";

const PEDE_NOVO =
  /\b(novo pedido|pedido novo|outro pedido|mais um pedido|outro produto|outro item|outra coisa|(mudar|trocar) (de|o) produto|em vez d[eao]s?|ao inves d[eao]s?)\b/;

const VOCABULARIO = new Set(GRUPOS_SINONIMOS.flat().map((p) => radical(normalizar(p))));

/** Radicais do texto, mais os pares vizinhos colados ("guarda chuva" → "guardachuva"). */
function radicais(texto: string): string[] {
  const soltos = normalizar(texto).split(" ").filter(Boolean);
  const colados = soltos.slice(1).map((p, i) => radical(soltos[i] + p));
  return [...tokenizar(texto), ...colados];
}

/** A mensagem cita um produto do vocabulário de brindes que não está (nem por sinônimo) nas opções mostradas. */
function citaOutroProduto(mensagem: string, mostrados: string[]): boolean {
  const naTela = new Set(mostrados.flatMap(radicais).flatMap((r) => [r, ...sinonimosDe(r)]));
  return radicais(mensagem).some((r) => VOCABULARIO.has(r) && !naTela.has(r));
}

/**
 * Com opções mostradas e sem estimativa, o pedido novo só abre se o cliente pediu com palavras ou citou outro produto:
 * o modelo abria pedido novo quando o cliente mandava a logo, o nome ou pedia o orçamento, e zerava a escolha (02/12).
 */
export function novoPedidoIndevido(state: ConversationState): boolean {
  const mostrados = [...(state.ultimasOpcoes ?? []), ...(state.produtosDetalhados ?? [])].map((p) => p.nome);
  if (!mostrados.length || state.fichaPedido || state.orcamentoEnviado) return false;
  let i = state.historico.length;
  while (i > 0 && state.historico[i - 1].role !== "user") i--;
  let inicio = i;
  while (inicio > 0 && state.historico[inicio - 1].role === "user") inicio--;
  // O nome do arquivo não é fala do cliente: "caneca-logo.png" abria pedido novo
  const mensagem = state.historico.slice(inicio, i).map((m) => m.content).join(" ").replace(/\[ARQUIVO recebido: [^\]]*\]/g, " ");
  return !PEDE_NOVO.test(normalizar(mensagem)) && !citaOutroProduto(mensagem, mostrados);
}
