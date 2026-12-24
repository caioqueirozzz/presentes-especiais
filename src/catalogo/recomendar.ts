/**
 * Lógica de recomendação (Fase 3). Os cinco passos do planejamento:
 *
 *  1. Coletar o essencial — é conversa, vive no prompt; aqui chega pronto.
 *  2. Filtrar com regras rígidas (mínimo, estoque, orçamento) — oferta.ts.
 *  3. Ordenar por relevância: etiqueta de ocasião, similaridade, destaque.
 *  4. Apresentar até 3 opções, com preço e total na quantidade pedida.
 *  5. Sem resultado: dizer o que não fechou e propor o ajuste mais próximo,
 *     sem inventar produto.
 *
 * O índice só escolhe candidatos. Antes de qualquer produto virar sugestão,
 * `GET /product/{id}` confirma estoque e preço, e as regras rodam de novo sobre
 * o dado fresco. Produto que não pode ser verificado não é sugerido.
 */
import { IndiceBM25, type TermoConsulta, type PontuacaoDocumento } from "../busca/bm25.js";
import { palavrasDoModelo, tokenizar } from "../busca/texto.js";
import { sinonimosDe } from "../busca/sinonimos.js";
import type { BrindeMeClient } from "../integrations/brindeme/client.js";
import type { Product } from "../integrations/brindeme/types.js";
import { translateApiError, ApiError, type FalhaApi } from "../integrations/brindeme/errors.js";
import type { FaixaPreco, IndiceCatalogo, ProdutoIndexado } from "./indice.js";
import { construirRegistro } from "./indice.js";
import { cotarAoVivo, cotou, MAX_CORES_COTADAS, type ResultadoCotacao } from "./cotacao.js";
import { proximoDegrau } from "./faixasDeVenda.js";
import { logarPrecoDivergente } from "./logPrecos.js";
import { arredondar } from "../integrations/brindeme/mappers.js";
import {
  calcularOferta,
  tetoUnitarioCentavos,
  type MotivoInelegivel,
  type Orcamento,
  type OfertaOk,
} from "./oferta.js";
import {
  detectarOcasioes,
  normalizarOcasiao,
  radicaisDasOcasioes,
  type OccasionTagStore,
} from "./ocasioes.js";
import { pontuarCatalogo, semNotaSemantica, tipoDaConsulta, type MotorSemantico } from "./semantica.js";
import { logarBuscaDegradada } from "./logBusca.js";
import { canonizarTipo } from "./tipos.js";
import { soNaCor } from "./cores.js";
import { categoriaDaMaioria } from "./site.js";

/** Quantas opções o agente apresenta (Fase 1: no máximo 3 por vez). */
export const MAX_OPCOES = 3;
/** Produtos conferidos na API por rodada, e teto de conferências por pergunta. */
const TAMANHO_LOTE = 4;
const MAX_REVALIDACOES = 12;
/** Candidatos relevantes examinados para explicar um "sem resultado". */
const MAX_PARA_EXPLICAR = 40;

// Destaque só desempata: pesa menos que a penalidade de casar por sinônimo
// (PESO_SINONIMO = 0.7 → 0.3 × PESO_SIMILARIDADE), senão um "copo" em destaque
// passaria na frente da caneca que o cliente pediu.
const PESO_SIMILARIDADE = 0.5;
const PESO_OCASIAO = 0.42;
const PESO_DESTAQUE = 0.08;

export interface PedidoRecomendacao {
  consulta: string;
  quantidade?: number;
  precoMaxUnitario?: number;
  orcamentoTotal?: number;
  ocasiao?: string;
  /** Tipo que o cliente nomeou ("camiseta", "caneca"). Com ele, só produtos desse tipo são candidatos. */
  tipoProduto?: string;
  /** Cor pedida: só entram produtos que a têm, e a oferta traz só ela. */
  cor?: string;
  /** Produtos que o cliente já viu e não quis: contam no total, mas não voltam. */
  jaVistos?: string[];
}

export interface Dependencias {
  /** Já carregado: ler do banco a cada pergunta custaria uma ida e volta; a mesma referência mantém o cache do BM25. */
  indice: IndiceCatalogo;
  tags: OccasionTagStore;
  client: BrindeMeClient;
  agora?: () => Date;
  /** Ausente, ou sem vetores gravados: a busca roda no BM25 de sempre. */
  semantica?: MotorSemantico;
}

export interface ItemRecomendado {
  /** Registro construído do detalhe recém-buscado na API. */
  produto: ProdutoIndexado;
  oferta: OfertaOk;
  /** O produto está etiquetado com a ocasião pedida. */
  ocasiaoConfere: boolean;
  /** Relevância 0..1 usada na ordenação. */
  relevancia: number;
  /** Cotação exata do site das primeiras cores de `oferta.cores` (até 6), na mesma ordem. Vazio sem quantidade. */
  cotacoes: ResultadoCotacao[];
  /** Só com cor pedida: a foto dela, ou `null` se o site não tem (foto de outra cor não vai como se fosse a pedida). */
  fotoDaCor?: string | null;
  /** Só com cor pedida: as demais cores que atendem ao pedido. */
  outrasCores?: OfertaOk["cores"];
}

export type Ajuste = (
  | {
      tipo: "aumentar_quantidade";
      produto_id: string;
      nome: string;
      quantidade: number;
      preco_unitario?: number;
      total_estimado?: number;
    }
  | {
      tipo: "reduzir_quantidade";
      produto_id: string;
      nome: string;
      quantidade: number;
      preco_unitario?: number;
      total_estimado?: number;
    }
  | {
      tipo: "aumentar_orcamento";
      produto_id: string;
      nome: string;
      quantidade: number;
      preco_unitario_minimo?: number;
      total_estimado?: number;
    }
  | {
      // O índice não tem faixa para a quantidade; o preço só sai se o site cotar, senão a equipe confirma
      tipo: "valor_com_equipe";
      produto_id: string;
      nome: string;
      quantidade: number;
      preco_unitario?: number;
      total_estimado?: number;
    }
) & {
  /** Cor que o preço cota (a mais barata pelo índice): sem ela o modelo falaria o valor de uma cor como se fosse de todas. */
  cor?: string;
  /**
   * Id do subproduto dessa cor. É o que deixa o produto do ajuste entrar em
   * `ultimasOpcoes`: sem ele, o "quero 200 dessa" do dogfooding virava busca
   * nova e trazia outro produto, porque o id do ajuste não existia no estado.
   */
  subproduto_id?: string;
};

export type Recomendacao =
  | {
      tipo: "encontrados";
      itens: ItemRecomendado[];
      quantidadeConsiderada: number | null;
      quantidadeInformada: boolean;
      ocasioes: string[];
      /** Candidatos que não puderam ser conferidos na API (não foram sugeridos). */
      naoVerificados: number;
      /** Candidatos que passaram no índice mas falharam nas regras com o dado fresco. */
      descartadosNaRevalidacao: number;
      /** Produtos que atendem ao pedido. `null` sem filtro de tipo: aí entra o catálogo quase todo e o número não diz nada. */
      total: number | null;
      /** O total conta só os que têm o complemento da consulta ("garrafa térmica"), não o tipo inteiro. */
      totalDoComplemento: boolean;
      temMais: boolean;
      /** Parte do que atende o cliente já viu antes. */
      repeticao: boolean;
      /** Categoria do site de onde vem a maioria. */
      categoria: string | null;
    }
  /** O cliente já viu tudo o que atende ao pedido. */
  | { tipo: "sem_mais"; vistos: number; categoria: string | null; ocasioes: string[] }
  /** Há produtos do que ele pediu, mas nenhum cadastrado na cor. */
  | { tipo: "nenhum_na_cor"; ocasioes: string[] }
  | {
      tipo: "nenhum";
      motivo: "sem_correspondencia" | "regras_nao_fecham";
      candidatosRelevantes: number;
      eliminadosPor: Partial<Record<MotivoInelegivel, number>>;
      ajustes: Ajuste[];
      ocasioes: string[];
      descartadosNaRevalidacao: number;
    }
  /**
   * O cliente nomeou um tipo e o catálogo não tem NENHUM produto desse tipo.
   * Separado de "nenhum" de propósito: aqui não há vizinho de outro tipo para
   * oferecer, e mostrar um seria repetir o erro que o dogfooding pegou.
   */
  | { tipo: "nenhum_do_tipo"; tipoPedido: string; ocasioes: string[] }
  | { tipo: "falha_api"; erro: FalhaApi }
  | { tipo: "indice_vazio" };

// ---------------------------------------------------------------------------
// Consulta
// ---------------------------------------------------------------------------

interface ConsultaInterpretada {
  termos: TermoConsulta[];
  /** Termos que dizem o QUE é o produto (exclui as palavras que só nomeiam a ocasião). */
  termosDeConteudo: Set<string>;
  ocasioes: string[];
}

function interpretar(consulta: string, ocasiaoParam?: string): ConsultaInterpretada {
  const ocasioes = new Set(detectarOcasioes(consulta));
  if (ocasiaoParam) {
    for (const o of detectarOcasioes(ocasiaoParam)) ocasioes.add(o);
    const n = normalizarOcasiao(ocasiaoParam);
    if (n) ocasioes.add(n);
  }
  const radicaisOcasiao = radicaisDasOcasioes([...ocasioes]);

  const vistos = new Set<string>();
  const termos: TermoConsulta[] = [];
  for (const t of tokenizar(`${consulta} ${ocasiaoParam ?? ""}`, { semGenericasDeProduto: true })) {
    if (vistos.has(t)) continue;
    vistos.add(t);
    termos.push({ termo: t, alternativas: sinonimosDe(t) });
  }
  const termosDeConteudo = new Set(termos.map((t) => t.termo).filter((t) => !radicaisOcasiao.has(t)));
  return { termos, termosDeConteudo, ocasioes: [...ocasioes] };
}

// ---------------------------------------------------------------------------
// Motor de busca (BM25 por referência do índice)
// ---------------------------------------------------------------------------

const motores = new WeakMap<object, IndiceBM25>();

function motorDe(produtos: ProdutoIndexado[]): IndiceBM25 {
  let motor = motores.get(produtos);
  if (!motor) {
    motor = new IndiceBM25(
      produtos.map((p) => ({
        id: p.id,
        campos: [
          { tokens: tokenizar(p.nome), peso: 3 },
          // O slug guarda o nome real mesmo quando o nome vem vazio ou genérico.
          { tokens: tokenizar(p.slug.replace(/-/g, " ")), peso: 3 },
          { tokens: tokenizar(p.categorias.join(" ")), peso: 2 },
          { tokens: tokenizar(p.personalizacoes.join(" ")), peso: 1 },
          { tokens: tokenizar(p.descricao), peso: 1 },
        ],
      }))
    );
    motores.set(produtos, motor);
  }
  return motor;
}

// ---------------------------------------------------------------------------
// Recomendação
// ---------------------------------------------------------------------------

function etiquetadoCom(p: ProdutoIndexado, ocasioes: string[], tags: OccasionTagStore): boolean {
  const etiquetas = tags.etiquetasDe(p);
  return ocasioes.some((o) => etiquetas.includes(o));
}

interface Candidato {
  produto: ProdutoIndexado;
  similaridade: number;
  ocasiaoConfere: boolean;
}

/**
 * Candidatos pelo BM25 — o caminho de sempre, que agora é a RESERVA.
 *
 * Continua valendo quando não há motor semântico, quando os vetores não foram
 * gerados, quando a OpenAI falha e para o produto que ainda não tem vetor.
 */
function candidatosLexicais(
  produtos: ProdutoIndexado[],
  consulta: ConsultaInterpretada,
  deps: Dependencias
): Candidato[] {
  const pontuacoes: Map<string, PontuacaoDocumento> = consulta.termos.length
    ? motorDe(produtos).pontuar(consulta.termos)
    : new Map();
  const maxScore = Math.max(0, ...[...pontuacoes.values()].map((p) => p.score));

  const candidatos: Candidato[] = [];
  for (const p of produtos) {
    const pont = pontuacoes.get(p.id);
    const ocasiaoConfere = consulta.ocasioes.length > 0 && etiquetadoCom(p, consulta.ocasioes, deps.tags);

    const casouConteudo = pont?.casados.some((t) => consulta.termosDeConteudo.has(t)) ?? false;
    const temConteudo = consulta.termosDeConteudo.size > 0;
    const temFiltroDeTexto = consulta.termos.length > 0 || consulta.ocasioes.length > 0;

    // Com "caneca" na pergunta, só caneca (ou sinônimo) é candidata: a ocasião ordena, não admite.
    // Sem tipo de produto ("algo para professores"), vale a etiqueta ou o texto.
    const relevante = !temFiltroDeTexto
      ? true
      : temConteudo
        ? casouConteudo
        : ocasiaoConfere || pont !== undefined;
    if (!relevante) continue;

    candidatos.push({
      produto: p,
      similaridade: pont && maxScore > 0 ? pont.score / maxScore : 0,
      ocasiaoConfere,
    });
  }
  return candidatos;
}

/**
 * Candidatos pelo motor semântico. `null` quer dizer "não deu, use o BM25" —
 * e nesse caso a degradação já foi logada por quem a detectou.
 *
 * `nenhumDoTipo` é diferente de lista vazia: significa que o filtro por tipo
 * rodou e não sobrou nada. Aí não existe segunda opção honesta para oferecer.
 */
async function candidatosSemanticos(
  produtos: ProdutoIndexado[],
  pedido: PedidoRecomendacao,
  consulta: ConsultaInterpretada,
  deps: Dependencias
): Promise<{ candidatos: Candidato[]; nenhumDoTipo: boolean; porTipo: boolean } | null> {
  const motor = deps.semantica;
  if (!motor) return null;

  const retrato = await motor.retrato();
  if (!retrato) return null;

  const vetorConsulta = await motor.embedding(pedido.consulta);
  if (!vetorConsulta) return null;

  // Mesma forma dos tipos do catálogo: "Camisetas" e "camiseta" não podem dar cossenos diferentes.
  const tipoPedido = canonizarTipo(pedido.tipoProduto ?? "");
  let vetorTipo: Float32Array | null = null;
  if (tipoPedido) {
    if (!retrato.vetoresTipo) {
      // Sem os vetores de tipo não há filtro; melhor o BM25 do que fingir que filtrou.
      logarBuscaDegradada({ motivo: "sem_vetores_de_tipo", tipo_pedido: tipoPedido });
      return null;
    }
    vetorTipo = await motor.embedding(tipoPedido);
    if (!vetorTipo) return null;
  } else if (tipoDaConsulta(retrato, vetorConsulta)) {
    // A consulta é o nome de um tipo ("camisa"): filtra como se o modelo tivesse mandado tipo_produto.
    vetorTipo = vetorConsulta;
  }

  const pontuacoes = pontuarCatalogo(
    produtos.map((p) => p.id),
    retrato,
    vetorConsulta,
    vetorTipo,
    motor.piso,
    motor.margem
  );

  // Quem a semântica não pontua entra pelo BM25 até a próxima geração (spec §3.6).
  const filtrando = vetorTipo !== null;
  const reserva = candidatosLexicais(
    produtos.filter((p) => semNotaSemantica(p.id, retrato, filtrando)),
    consulta,
    deps
  );

  // Com tipo pedido e nada acima do piso: o catálogo não tem esse tipo de produto.
  if (tipoPedido && pontuacoes.size === 0 && reserva.length === 0) return { candidatos: [], nenhumDoTipo: true, porTipo: true };

  const admitidos: Candidato[] = [];
  for (const p of produtos) {
    const nota = pontuacoes.get(p.id);
    if (!nota) continue;
    const ocasiaoConfere = consulta.ocasioes.length > 0 && etiquetadoCom(p, consulta.ocasioes, deps.tags);
    // Sem tipo, entra quem passa do piso de texto OU tem a etiqueta da ocasião, como no BM25
    // ("produtos para natal" não lembra produto nenhum pelo texto, mas a etiqueta admite).
    if (!filtrando && nota.similaridade < motor.pisoTexto && !ocasiaoConfere) continue;
    admitidos.push({ produto: p, similaridade: nota.similaridade, ocasiaoConfere });
  }

  // Normalizada pela melhor da rodada, como o BM25 (score/maxScore): o cosseno cru
  // fica em ~0,2–0,6 e deixaria o peso da ocasião mandar na ordem.
  const melhor = Math.max(0, ...admitidos.map((c) => c.similaridade));
  const candidatos = admitidos.map((c) => ({ ...c, similaridade: melhor > 0 ? c.similaridade / melhor : 0 }));
  return { candidatos: [...candidatos, ...reserva], nenhumDoTipo: false, porTipo: filtrando };
}

const MAX_PALAVRAS_DO_COMPLEMENTO = 2;

/**
 * Os aprovados que trazem o complemento da consulta: "garrafa térmica" filtra pelo tipo "garrafa", e o total de garrafas
 * não é o de térmicas. `null` sem complemento ou com um texto longo demais para ser só o nome do produto.
 */
function comComplemento<T extends { produto: ProdutoIndexado }>(aprovados: T[], pedido: PedidoRecomendacao): T[] | null {
  const fora = new Set(palavrasDoModelo(`${pedido.tipoProduto ?? ""} ${pedido.cor ?? ""} ${pedido.ocasiao ?? ""}`));
  const uteis = new Set(tokenizar(pedido.consulta, { semGenericasDeProduto: true }));
  const complemento = tokenizar(pedido.consulta)
    .filter((t) => uteis.has(t) && !/\d/.test(t))
    .flatMap((t) => palavrasDoModelo(t))
    .filter((t) => !fora.has(t));
  if (!pedido.tipoProduto || complemento.length === 0 || complemento.length > MAX_PALAVRAS_DO_COMPLEMENTO) return null;
  return aprovados.filter(({ produto: p }) => {
    const doProduto = new Set(palavrasDoModelo([p.nome, p.slug.replace(/-/g, " "), ...p.categorias, p.descricao].join(" ")));
    return complemento.every((c) => doProduto.has(c));
  });
}

function orcamentoDe(p: PedidoRecomendacao): Orcamento {
  // Total sem quantidade não vira teto unitário: cada produto seria avaliado na
  // sua própria quantidade mínima e o "total" perderia o sentido.
  return {
    unitarioMax: p.precoMaxUnitario,
    totalMax: p.quantidade !== undefined ? p.orcamentoTotal : undefined,
  };
}

export async function recomendar(
  pedido: PedidoRecomendacao,
  deps: Dependencias
): Promise<Recomendacao> {
  const agora = deps.agora ?? (() => new Date());
  const { produtos } = deps.indice;
  if (produtos.length === 0) return { tipo: "indice_vazio" };

  const consulta = interpretar(pedido.consulta, pedido.ocasiao);
  const orcamento = orcamentoDe(pedido);

  // --- candidatos por relevância -------------------------------------------------
  const semantico = await candidatosSemanticos(produtos, pedido, consulta, deps);

  if (semantico?.nenhumDoTipo) {
    return { tipo: "nenhum_do_tipo", tipoPedido: pedido.tipoProduto ?? "", ocasioes: consulta.ocasioes };
  }

  const deTodasAsCores: Candidato[] = semantico
    ? semantico.candidatos
    : candidatosLexicais(produtos, consulta, deps);
  const cor = pedido.cor;
  const candidatos = cor
    ? deTodasAsCores.flatMap((c) => {
        const produto = soNaCor(c.produto, cor);
        return produto ? [{ ...c, produto }] : [];
      })
    : deTodasAsCores;

  if (candidatos.length === 0 && deTodasAsCores.length > 0) return { tipo: "nenhum_na_cor", ocasioes: consulta.ocasioes };
  if (candidatos.length === 0) {
    return {
      tipo: "nenhum",
      motivo: "sem_correspondencia",
      candidatosRelevantes: 0,
      eliminadosPor: {},
      ajustes: [],
      ocasioes: consulta.ocasioes,
      descartadosNaRevalidacao: 0,
    };
  }

  const relevancia = (c: Candidato): number =>
    PESO_SIMILARIDADE * c.similaridade +
    PESO_OCASIAO * (c.ocasiaoConfere ? 1 : 0) +
    PESO_DESTAQUE * (c.produto.destaque ? 1 : 0);

  // --- passo 2: regras rígidas sobre o índice ------------------------------------
  const aprovados: Array<Candidato & { relevancia: number; preco: number }> = [];
  const reprovados: Array<{ c: Candidato; relevancia: number; motivo: MotivoInelegivel }> = [];
  const eliminadosPor: Partial<Record<MotivoInelegivel, number>> = {};

  for (const c of candidatos) {
    const oferta = calcularOferta(c.produto, pedido.quantidade, orcamento);
    const r = relevancia(c);
    if (oferta.ok) aprovados.push({ ...c, relevancia: r, preco: oferta.preco_unitario });
    else {
      eliminadosPor[oferta.motivo] = (eliminadosPor[oferta.motivo] ?? 0) + 1;
      reprovados.push({ c, relevancia: r, motivo: oferta.motivo });
    }
  }

  // --- passo 3: ordem -------------------------------------------------------------
  aprovados.sort(
    (a, b) =>
      b.relevancia - a.relevancia ||
      a.preco - b.preco ||
      a.produto.nome.localeCompare(b.produto.nome, "pt-BR")
  );

  const jaVistos = new Set(pedido.jaVistos ?? []);
  const fila = aprovados.filter((c) => !jaVistos.has(c.produto.id));
  const vistos = aprovados.length - fila.length;
  const semMais = (): Recomendacao => ({
    tipo: "sem_mais",
    vistos,
    categoria: semantico?.porTipo ? categoriaDaMaioria(aprovados.map((c) => c.produto), produtos, pedido.consulta) : null,
    ocasioes: consulta.ocasioes,
  });
  if (vistos > 0 && fila.length === 0) return semMais();

  // --- revalidação ao vivo --------------------------------------------------------
  const itens: ItemRecomendado[] = [];
  let naoVerificados = 0;
  let descartados = 0;
  let verificados = 0;
  let sucessosNaApi = 0;
  let primeiraFalha: FalhaApi | null = null;

  for (
    let cursor = 0;
    itens.length < MAX_OPCOES && cursor < fila.length && verificados < MAX_REVALIDACOES;
    cursor += TAMANHO_LOTE
  ) {
    const lote = fila.slice(cursor, cursor + TAMANHO_LOTE);
    verificados += lote.length;

    const respostas = await Promise.all(
      lote.map(async (c) => {
        try {
          return { c, fresco: await deps.client.getProduct(c.produto.id) };
        } catch (err) {
          return { c, erro: err };
        }
      })
    );

    for (const r of respostas) {
      if (itens.length >= MAX_OPCOES) break;
      if ("erro" in r) {
        // 404: o produto saiu do ar desde a sincronização — é dado, não falha.
        if (r.erro instanceof ApiError && r.erro.status === 404) {
          descartados++;
          continue;
        }
        naoVerificados++;
        primeiraFalha ??= translateApiError(r.erro);
        continue;
      }
      sucessosNaApi++;
      if (!r.fresco.status) {
        descartados++;
        continue;
      }
      const completo = construirRegistro(r.fresco, agora(), r.c.produto.etiquetas_embutidas);
      const registro = cor ? soNaCor(completo, cor) : completo;
      if (!registro) {
        descartados++;
        continue;
      }
      const oferta = calcularOferta(registro, pedido.quantidade, orcamento);
      if (!oferta.ok) {
        descartados++;
        continue;
      }
      let cotacoes: ResultadoCotacao[] = [];
      let cores = oferta.cores;
      {
        // Sem quantidade, cota no pedido MÍNIMO do próprio produto (oferta.quantidade):
        // antes o cartão saía sem preço nenhum e o modelo preenchia o vazio com valor
        // inventado ou com "a confirmar" (dogfooding de 09/11). Com o preço do mínimo,
        // ele tem o que dizer e ainda precisa perguntar a quantidade.
        const q = oferta.quantidade;
        const cotadas = oferta.cores.slice(0, MAX_CORES_COTADAS);
        cotacoes = await cotarAoVivo(
          deps.client,
          cotadas.map((c) => ({
            subprodutoId: c.subproduto_id,
            quantidade: q,
            proximoDegrau: proximoDegrau(r.fresco.subproducts.find((s) => s.id === c.subproduto_id)?.prices ?? [], q),
          })),
          agora
        );
        corrigirIndice(r.c.produto, cotacoes, q);
        // O orçamento é conferido de novo com o preço exato; sem preço conhecido não dá para conferir, e o produto fica.
        const teto = tetoUnitarioCentavos(orcamento, q);
        const acima = (x: ResultadoCotacao) => cotou(x) && x.centavos > 0 && x.centavos > teto;
        const comPreco = cotacoes.filter((x) => cotou(x) && x.centavos > 0);
        if (comPreco.length > 0 && comPreco.every(acima)) {
          descartados++;
          continue;
        }
        const manter = cotacoes.map((x) => !acima(x));
        cores = [...cotadas.filter((_, i) => manter[i]), ...oferta.cores.slice(MAX_CORES_COTADAS)];
        cotacoes = cotacoes.filter((_, i) => manter[i]);
      }
      itens.push({
        produto: registro,
        oferta: { ...oferta, cores },
        ocasiaoConfere: r.c.ocasiaoConfere,
        relevancia: relevancia(r.c),
        cotacoes,
        ...(cor ? daCorPedida(r.fresco, completo, cores, pedido.quantidade, orcamento) : {}),
      });
    }
  }

  if (itens.length > 0) {
    const doComplemento = semantico?.porTipo ? comComplemento(aprovados, pedido) : null;
    const mostrados = new Set(itens.map((i) => i.produto.id));
    // Só vale contar pelo complemento se tudo o que vai na tela o tem
    const totalDoComplemento = doComplemento !== null && itens.every((i) => doComplemento.some((c) => c.produto.id === i.produto.id));
    const contados = totalDoComplemento ? doComplemento : aprovados;
    return {
      tipo: "encontrados",
      itens,
      // Sem quantidade, cada oferta usa o mínimo do próprio produto (ver oferta.quantidade).
      quantidadeConsiderada: pedido.quantidade ?? null,
      quantidadeInformada: pedido.quantidade !== undefined,
      ocasioes: consulta.ocasioes,
      naoVerificados,
      descartadosNaRevalidacao: descartados,
      total: semantico?.porTipo ? Math.max(itens.length, contados.length - descartados) : null,
      totalDoComplemento,
      temMais: fila.filter((c) => !mostrados.has(c.produto.id)).length > descartados,
      repeticao: vistos > 0,
      categoria: semantico?.porTipo ? categoriaDaMaioria(contados.map((c) => c.produto), produtos, pedido.consulta) : null,
    };
  }

  // Nada confirmado. Se a API falhou e nenhuma conferência deu certo, o problema
  // é de infraestrutura, não de catálogo — o agente não deve dizer "não temos".
  if (primeiraFalha && sucessosNaApi === 0) return { tipo: "falha_api", erro: primeiraFalha };

  if (vistos > 0) return semMais();

  // --- passo 5: explicar e propor o ajuste mais próximo -----------------------------
  reprovados.sort((a, b) => b.relevancia - a.relevancia);
  return {
    tipo: "nenhum",
    motivo: "regras_nao_fecham",
    candidatosRelevantes: candidatos.length,
    eliminadosPor,
    ajustes: await precificarAjustes(propor(reprovados.slice(0, MAX_PARA_EXPLICAR), pedido, orcamento), deps.client, agora),
    ocasioes: consulta.ocasioes,
    descartadosNaRevalidacao: descartados,
  };
}

/** A foto da cor pedida e as outras cores que também servem. */
function daCorPedida(
  fresco: Product,
  completo: ProdutoIndexado,
  cores: OfertaOk["cores"],
  quantidade: number | undefined,
  orcamento: Orcamento
): Pick<ItemRecomendado, "fotoDaCor" | "outrasCores"> {
  const daCor = new Set(cores.map((c) => c.subproduto_id));
  const foto = fresco.subproducts.find((s) => daCor.has(s.id) && s.image_url)?.image_url;
  // Produto que só existe nessa cor: a foto principal já é dela
  const soEssaCor = completo.subprodutos.every((s) => daCor.has(s.id));
  const todas = calcularOferta(completo, quantidade, orcamento);
  return {
    fotoDaCor: foto ?? (soEssaCor ? completo.imagem_url : null),
    outrasCores: todas.ok ? todas.cores.filter((c) => !daCor.has(c.subproduto_id)) : [],
  };
}

/**
 * Para os candidatos mais relevantes que as regras eliminaram, descobre a menor
 * mudança que os faria passar — e só propõe se a mudança, de fato, passa nas
 * mesmas regras. No máximo um ajuste de cada tipo, do produto mais relevante.
 */
function propor(
  reprovados: Array<{ c: Candidato; relevancia: number; motivo: MotivoInelegivel }>,
  pedido: PedidoRecomendacao,
  orcamento: Orcamento
): Array<{ ajuste: Ajuste; subprodutoId: string; cor: string }> {
  const ajustes: Array<{ ajuste: Ajuste; subprodutoId: string; cor: string }> = [];
  const jaTem = (tipo: Ajuste["tipo"]) => ajustes.some((a) => a.ajuste.tipo === tipo);

  for (const { c, motivo } of reprovados) {
    if (ajustes.length >= 2) break;
    const p = c.produto;
    const base = calcularOferta(p, pedido.quantidade, orcamento);
    if (base.ok) continue;

    if (motivo === "abaixo_do_minimo" && !jaTem("aumentar_quantidade")) {
      const q = p.quantidade_minima;
      const o = calcularOferta(p, q, orcamento);
      if (o.ok) {
        ajustes.push({
          ajuste: {
            tipo: "aumentar_quantidade",
            produto_id: p.id,
            nome: p.nome,
            quantidade: q,
            preco_unitario: o.preco_unitario,
            total_estimado: o.total_estimado,
          },
          subprodutoId: o.cores[0].subproduto_id,
            cor: o.cores[0].cor,
        });
      }
    } else if (motivo === "estoque_insuficiente" && !jaTem("reduzir_quantidade")) {
      const q = base.detalhe.maior_estoque_de_uma_cor;
      if (q !== undefined && q >= p.quantidade_minima) {
        const o = calcularOferta(p, q, orcamento);
        if (o.ok) {
          ajustes.push({
            ajuste: {
              tipo: "reduzir_quantidade",
              produto_id: p.id,
              nome: p.nome,
              quantidade: q,
              preco_unitario: o.preco_unitario,
              total_estimado: o.total_estimado,
            },
            subprodutoId: o.cores[0].subproduto_id,
            cor: o.cores[0].cor,
          });
        }
      }
    } else if (motivo === "sem_faixa_de_preco" && !jaTem("valor_com_equipe")) {
      const s = p.subprodutos.find((x) => x.estoque >= base.quantidade) ?? p.subprodutos[0];
      if (s) {
        ajustes.push({
          ajuste: { tipo: "valor_com_equipe", produto_id: p.id, nome: p.nome, quantidade: base.quantidade },
          subprodutoId: s.id,
          cor: s.cor,
        });
      }
    } else if (motivo === "acima_do_orcamento" && !jaTem("aumentar_orcamento")) {
      const preco = base.detalhe.menor_preco_unitario;
      if (preco !== undefined) {
        // Sem orçamento algum a oferta passaria: confirma que SÓ o orçamento barra.
        const o = calcularOferta(p, base.quantidade, {});
        if (o.ok) {
          ajustes.push({
            ajuste: {
              tipo: "aumentar_orcamento",
              produto_id: p.id,
              nome: p.nome,
              quantidade: base.quantidade,
              preco_unitario_minimo: preco,
              total_estimado: o.total_estimado,
            },
            subprodutoId: o.cores[0].subproduto_id,
            cor: o.cores[0].cor,
          });
        }
      }
    }
  }
  return ajustes;
}

/** O preço do ajuste vem do site, da cor mais barata pelo índice; sem preço exato, o ajuste sai sem valor. */
async function precificarAjustes(
  lista: Array<{ ajuste: Ajuste; subprodutoId: string; cor: string }>,
  client: BrindeMeClient,
  agora: () => Date
): Promise<Ajuste[]> {
  if (lista.length === 0) return [];
  const cotacoes = await cotarAoVivo(client, lista.map(({ ajuste, subprodutoId }) => ({ subprodutoId, quantidade: ajuste.quantidade })), agora);
  return lista.map(({ ajuste, cor, subprodutoId }, i) => {
    const c = cotacoes[i];
    const exato = cotou(c) && c.centavos > 0 ? c.centavos : null;
    const preco = exato === null ? undefined : exato / 100;
    const total = exato === null ? undefined : arredondar((exato * ajuste.quantidade) / 100);
    const comum = { cor: cor || undefined, subproduto_id: subprodutoId || undefined };
    return ajuste.tipo === "aumentar_orcamento"
      ? { ...ajuste, preco_unitario_minimo: preco, total_estimado: total, ...comum }
      : { ...ajuste, preco_unitario: preco, total_estimado: total, ...comum };
  });
}

/**
 * Autocorreção (spec 6.7): a cotação exata vale e o grupo é corrigido no índice EM MEMÓRIA. Gravar o arquivo
 * daqui disputaria com o sync:precos, que roda em outro processo.
 */
function corrigirIndice(produto: ProdutoIndexado, cotacoes: ResultadoCotacao[], quantidade: number): void {
  for (const c of cotacoes) {
    if (!cotou(c)) continue;
    const sub = produto.subprodutos.find((s) => s.id === c.subproduto_id);
    if (!sub) continue;
    const faixa = sub.faixas.find((f) => quantidade >= f.min && quantidade <= f.max);
    const indice = faixa ? Math.round(faixa.preco * 100) : null;
    if ((indice ?? 0) === c.centavos) continue;
    logarPrecoDivergente({ produto_id: produto.id, grupo_preco: sub.grupo_preco ?? "", subproduto_id: sub.id, quantidade, indice, site: c.centavos });
    for (const s of produto.subprodutos) {
      if (s === sub || (sub.grupo_preco && s.grupo_preco === sub.grupo_preco)) s.faixas = corrigirFaixa(s.faixas, quantidade, c.centavos);
    }
  }
}

// shortcut: a faixa inteira fica com o preço de um ponto; o sync:precos noturno regrava o certo.
function corrigirFaixa(faixas: FaixaPreco[], quantidade: number, centavos: number): FaixaPreco[] {
  const atual = faixas.find((f) => quantidade >= f.min && quantidade <= f.max);
  const resto = faixas.filter((f) => f !== atual);
  if (centavos === 0) return resto;
  return [...resto, { min: atual?.min ?? quantidade, max: atual?.max ?? quantidade, preco: centavos / 100 }].sort((a, b) => a.min - b.min);
}
