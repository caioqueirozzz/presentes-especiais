/**
 * Cartão de produto no formato do Dudu (ClickUp, 04/11): foto e legenda com nome, cores, preço unitário e
 * condição para mais unidades. Sem SKU e sem mínimo. O preço vem só da cotação exata do site.
 */
import { cotou, type Cotacao, type ResultadoCotacao } from "../catalogo/cotacao.js";
import { palavrasDoModelo } from "../busca/texto.js";
import type { ItemResposta } from "../contrato/esquemas.js";
import { formatarParaWhatsApp } from "../contrato/texto.js";
import { reais } from "./prepararOrcamento.js";

export interface Cartao {
  produto_id: string;
  imagem_url: string | null;
  legenda: string;
}

export interface DadosCartao {
  produto_id: string;
  nome: string;
  imagem_url: string | null;
  /** Sem quantidade, o cartão sai sem preço. */
  quantidade?: number;
  /** A quantidade é o pedido mínimo do produto, não um número que o cliente deu. */
  no_minimo?: boolean;
  /** Cores conferidas no site (até 6), na ordem de exibição. */
  cotadas: Array<{ cor: string; cotacao: ResultadoCotacao }>;
  /** Cores disponíveis além das conferidas. */
  outras: string[];
  /** Cor pedida que não tem foto própria: o cartão sai sem imagem e diz isso. */
  cor_sem_foto?: string;
  /** Cor pedida que o produto não tem: o cartão sai sem imagem e diz isso, mesmo que o modelo não diga. */
  cor_inexistente?: string;
}

export const SEM_PRECO = "Valor a confirmar com a equipe.";
export const CONDICAO_ESPECIAL = "Para quantidades maiores, a equipe faz uma condição especial.";
export const DEMAIS_CORES = "Demais cores: valor confirmo quando escolher.";

/** Frase única de "sem estoque": detalhar_produto e preparar_orcamento mandam o agente oferecer o humano. */
export const SEM_ESTOQUE_OFERECA_HUMANO =
  "Diga que não tem no estoque e ofereça o atendimento humano para confirmar (transferir_humano com motivo outro se ele aceitar).";

const porUnidade = (centavos: number) => `${reais(centavos / 100)}/un`;

export function montarCartao(d: DadosCartao): Cartao {
  const cores = [...d.cotadas.map((c) => c.cor), ...d.outras].filter(Boolean);
  const linhas = [`*${d.nome}*`];
  if (cores.length) linhas.push(`Cores: ${cores.join(", ")}`);
  if (d.cor_inexistente) linhas.push(`Este modelo não tem na cor ${d.cor_inexistente}.`);
  if (d.cor_sem_foto) linhas.push(`Não tenho foto na cor ${d.cor_sem_foto}.`);
  if (d.quantidade !== undefined) {
    linhas.push(...linhasDePreco(d.cotadas, d.quantidade, d.no_minimo ?? false));
    if (d.outras.length) linhas.push(DEMAIS_CORES);
  }
  return { produto_id: d.produto_id, imagem_url: d.imagem_url, legenda: linhas.join("\n") };
}

/** "para 50 un." quando o cliente deu o número; "no pedido mínimo de 50 un." quando o número é do produto. */
const paraQuantas = (quantidade: number, noMinimo: boolean) =>
  noMinimo ? `no pedido mínimo de ${quantidade} un.` : `para ${quantidade} un.`;

function linhasDePreco(cotadas: DadosCartao["cotadas"], quantidade: number, noMinimo = false): string[] {
  const comPreco = cotadas.filter(
    (c): c is { cor: string; cotacao: Cotacao } => cotou(c.cotacao) && c.cotacao.centavos > 0
  );
  if (comPreco.length === 0) return [SEM_PRECO];

  const linhas: string[] = [];
  const porValor = new Map<number, string[]>();
  for (const c of comPreco) porValor.set(c.cotacao.centavos, [...(porValor.get(c.cotacao.centavos) ?? []), c.cor]);
  if (porValor.size === 1) {
    linhas.push(`${porUnidade(comPreco[0].cotacao.centavos)} ${paraQuantas(quantidade, noMinimo)}`);
  } else {
    linhas.push(noMinimo ? `No pedido mínimo de ${quantidade} un.:` : `Para ${quantidade} un.:`);
    for (const [centavos, nomes] of [...porValor].sort((a, b) => a[0] - b[0])) {
      linhas.push(`${nomes.join(", ")}: ${porUnidade(centavos)}`);
    }
  }
  const semPreco = cotadas.filter((c) => !comPreco.includes(c as { cor: string; cotacao: Cotacao })).map((c) => c.cor);
  if (semPreco.length) linhas.push(`${semPreco.join(", ")}: ${SEM_PRECO.toLowerCase()}`);
  linhas.push(condicao(comPreco));
  return linhas;
}

/** Decisão 7 da spec: só o próximo degrau mais barato; sem ele, a frase da condição especial. */
function condicao(comPreco: Array<{ cotacao: Cotacao }>): string {
  const degraus = comPreco.map((c) => c.cotacao.proximo).filter((p): p is NonNullable<Cotacao["proximo"]> => !!p);
  if (degraus.length === 0) return CONDICAO_ESPECIAL;
  const quantidade = Math.min(...degraus.map((p) => p.quantidade));
  const centavos = Math.min(...degraus.filter((p) => p.quantidade === quantidade).map((p) => p.centavos));
  return `A partir de ${quantidade} un.: ${porUnidade(centavos)}`;
}

const urlDeImagem = (u: string | null): u is string => !!u && /^https?:\/\//i.test(u) && URL.canParse(u);

/** Tópico ou linha com rótulo de campo do cartão: "- **Preço:** a confirmar", "• *Camisa*", "1. Camisa — R$ 42,41". */
const ROTULO_DO_CARTAO = /^\s*(?:(?:[-•·*]|\d+[.)])\s*)?\**\s*(?:cor(?:es)?|imagens?|fotos?|quantidade|pre[çc]o[^:\n]*|valor[^:\n]*|condi[çc][ãa]o[^:\n]*|a partir de[^:\n]*)\s*\**\s*:/i;
const TOPICO_DE_PRODUTO = /^\s*(?:[-•·]|\d+[.)])\s*(?:\*{1,2}[^*\n]+\*{1,2}\s*:?\s*$|.*R\$)/;
/** Linhas da legenda copiadas do histórico: título sozinho em negrito e o preço "R$ X/un". */
const LINHA_DE_LEGENDA = /^\s*\*{1,2}[^*\n]+\*{1,2}\s*$|\/un\b/i;
export const SO_PERGUNTA = "Qual dessas opções te agrada?";
/** Foto em markdown ("- ![Imagem 1](url)"): o WhatsApp não mostra e sobrava o tópico vazio (SP-28 de 03/12). */
const IMAGEM_MARKDOWN = /^\s*(?:[-•·*]|\d+[.)])?\s*!\[[^\]\n]*\]\([^)\n]*\)\s*$/;
/** Título markdown ("### Valor:") ou rótulo sozinho em negrito ("**Valor:**"). */
const TITULO = /^\s*(?:#{1,6}\s+.+|\*{1,2}[^*\n]+:\s*\*{1,2})\s*$/;

/**
 * O modelo redigita o cartão mesmo proibido pelo prompt, e sem o preço inventa "a confirmar" (dogfooding de 09/11).
 * Vale em todo turno: sem chamar a busca, ele também copia o cartão que está no histórico.
 */
export function semRepetirCartoes(texto: string): string {
  // Resposta vazia é falha do modelo e tem tratamento próprio: não vira pergunta.
  if (!texto.trim()) return texto;
  const linhas = texto.split("\n");
  const sai = linhas.map((l) => ROTULO_DO_CARTAO.test(l) || TOPICO_DE_PRODUTO.test(l) || LINHA_DE_LEGENDA.test(l) || IMAGEM_MARKDOWN.test(l));
  // Título cujas linhas embaixo saíram todas ficava sozinho ("### Valor:" vazio, fumaça de 30/11)
  linhas.forEach((l, i) => {
    if (!TITULO.test(l)) return;
    let fim = i + 1;
    while (fim < linhas.length && linhas[fim].trim() && !TITULO.test(linhas[fim])) fim++;
    if (fim > i + 1 && sai.slice(i + 1, fim).every(Boolean)) sai[i] = true;
  });
  const limpo = linhas
    .filter((_, i) => !sai[i])
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return limpo || SO_PERGUNTA;
}

/** O texto traz um produto escrito à mão (título ou preço do cartão), não só um rótulo solto como "Quantidade: 50". */
export function temProdutoRedigitado(texto: string): boolean {
  return texto.split("\n").some((l) => TOPICO_DE_PRODUTO.test(l) || (LINHA_DE_LEGENDA.test(l) && !TITULO.test(l)));
}

/** URL ruim derrubaria o parse da resposta na ponte e o turno inteiro: aí o cartão vai como texto. */
export function itensDosCartoes(cartoes: Cartao[]): ItemResposta[] {
  return cartoes.map((c) => (urlDeImagem(c.imagem_url) ? { imagem_url: c.imagem_url, legenda: c.legenda } : c.legenda));
}

/** "Não encontramos camisa polo entre as opções" → "camisa polo". Só o que é dito da loja: "não tenho certeza" fica fora. */
const DIZ_QUE_NAO_TEM =
  /\bn[ãa]o\s+(?:temos|trabalhamos\s+com|encontrei|encontramos|achei|achamos)\s+(?:(?:o|a|os|as|um|uma|nenhum|nenhuma)\s+)?([^.,;:!?()\n]{3,80})/i;
const FIM_DO_MODELO = /\s+(?:entre|mas|por[ée]m|no momento|no cat[áa]logo|no nosso|nas op[çc][õo]es|em estoque|dispon[íi]ve(?:l|is)|para)\s.*$|\s+(?:no momento|no cat[áa]logo|em estoque|dispon[íi]ve(?:l|is))$/i;
const NAO_E_MODELO = /\d|\b(?:prazo|pre[çc]o|valor|estoque|unidade|quantidade|informa[çc]|cart[ãa]o|cart[õo]es|op[çc][ãa]o|op[çc][õo]es)/i;

export { palavrasDoModelo };

/** Mesma palavra com uma letra a mais, a menos ou trocada: o site escreve "Dray Fit". */
function quaseIgual(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 3 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const [x, y] = [a.slice(i), b.slice(i)];
  return x.slice(1) === y.slice(1) || x.slice(1) === y || x === y.slice(1);
}

/**
 * O modelo específico que a loja não tem, tirado da resposta da IA: a frase fixa dos cartões a apagava, e a camisa dry
 * fit saía como se fosse a polo pedida. Só vale se o cliente pediu aquilo e se os cartões não trazem. A IA só viu os
 * produtos mostrados: quem chama ainda confere o catálogo inteiro (catalogoTemModelo).
 */
export function modeloQueNaoTemos(texto: string, doCliente: string, cartoes: Cartao[]): string | undefined {
  const modelo = texto.match(DIZ_QUE_NAO_TEM)?.[1].replace(FIM_DO_MODELO, "").trim();
  if (!modelo || NAO_E_MODELO.test(modelo)) return undefined;
  const palavras = palavrasDoModelo(modelo);
  const pedidas = new Set(palavrasDoModelo(doCliente));
  if (!palavras.length || !palavras.every((p) => pedidas.has(p))) return undefined;
  // O que distingue o modelo é o complemento ("dry fit"): o objeto varia entre camisa e camiseta
  const distintivas = palavras.length > 1 ? palavras.slice(1) : palavras;
  const nosCartoes = cartoes.flatMap((c) => palavrasDoModelo(c.legenda));
  return distintivas.every((p) => nosCartoes.some((n) => quaseIgual(p, n))) ? undefined : modelo;
}

/** O que a busca encontrou além dos cartões: vira o texto que vai antes deles (reunião com a loja, 22/12). */
export interface ApresentacaoDaBusca {
  /** O que foi buscado, como o cliente lê: "guarda-chuva". */
  rotulo?: string;
  cor?: string;
  quantidade?: number;
  /** Quantos produtos do catálogo atendem ao pedido. Ausente quando a busca não foi por tipo: o número não diria nada. */
  total?: number;
  /** Ainda há opções que o cliente não viu. */
  tem_mais: boolean;
  /** O cliente já tinha visto outras desta mesma busca. */
  repeticao: boolean;
  /** A cor pedida não serviu e os cartões são de outras: a loja não tem, ou tem e não atende (estoque, mínimo, valor). */
  cor_ausente?: "nao_existe" | "nao_atende";
  link: string;
  /** Nome da categoria quando o link é dela; ausente quando é a página inicial. */
  categoria?: string;
}

/** "na cor preta", não "na cor pretos": o cliente e o modelo escrevem a cor de qualquer jeito. */
const corNoTexto = (cor: string): string => cor.replace(/^(pret|branc|vermelh|amarel|rox|dourad|pratead)[oa]s?$/i, "$1a");

function fraseDaBusca(quantos: number, b: ApresentacaoDaBusca): string {
  const opcoes = (n: number) => (n === 1 ? "opção" : "opções");
  const estas = quantos === 1 ? "esta opção" : "estas opções";
  if (b.cor_ausente) {
    const oQue = `${b.rotulo ?? "opções"} na cor ${corNoTexto(b.cor ?? "")}`;
    return `Não temos ${oQue}${b.cor_ausente === "nao_atende" ? " para o seu pedido" : ""}, mas separei ${estas} em outra cor.`;
  }
  if (b.total === undefined) return b.repeticao ? `Separei mais ${quantos} ${opcoes(quantos)} para você.` : `Separei ${estas} para você.`;
  const alvo = `${b.rotulo ? ` de ${b.rotulo}` : ""}${b.cor ? ` na cor ${corNoTexto(b.cor)}` : ""}${b.quantidade ? ` para ${b.quantidade} unidades` : ""}`;
  const total = Math.max(b.total, quantos);
  if (b.repeticao) return `Separei mais ${quantos} das ${total} ${opcoes(total)}${alvo}.${b.tem_mais ? "" : " Com estas, você já viu todas."}`;
  return `Temos ${total} ${opcoes(total)}${alvo}.${total > quantos ? ` Separei ${quantos} para te mostrar.` : ""}`;
}

/**
 * Com cartão no turno o texto é fixo: o modelo vazava jargão ("cartões enviados") e listava o produto (dogfooding de 09/11).
 * `naoTemos`: o modelo pedido que a loja não tem, dito antes da alternativa.
 */
export function textoDosCartoes(quantos: number, saudacao?: string, naoTemos?: string, busca?: ApresentacaoDaBusca): string {
  const estas = quantos === 1 ? "esta opção" : "estas opções";
  const frase = naoTemos
    ? `Não temos ${naoTemos}, mas separei ${estas} para você.`
    : busca
      ? fraseDaBusca(quantos, busca)
      : `Separei ${estas} para você.`;
  const partes = [
    ...(saudacao ? [saudacao] : []),
    frase,
    quantos === 1 ? "Te agrada?" : "Qual te agrada?",
    ...(busca?.tem_mais ? ["Se não gostar, é só me dizer que mostro outras."] : []),
  ];
  const site = busca && (busca.categoria ? `Você também pode ver a categoria ${busca.categoria} no nosso site: ${busca.link}` : `Nosso catálogo completo está no site: ${busca.link}`);
  return [partes.join(" "), ...(site ? [site] : [])].join("\n\n");
}

/** Com cartão: o texto do modelo num balão só, antes dos cartões (dogfooding de 09/11: 4 balões era carga demais). */
export function respostasDoTurno(cartoes: Cartao[], texto: string): ItemResposta[] {
  const partes = formatarParaWhatsApp(texto);
  if (cartoes.length === 0) return partes;
  return [...(partes.length ? [partes.join("\n\n")] : []), ...itensDosCartoes(cartoes)];
}
