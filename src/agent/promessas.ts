/*
 * Promessa escrita sem a ação correspondente no turno: o cliente fica esperando uma busca ou uma prévia que não vem.
 * Aqui só se lê o texto; quem cobra o modelo ou resolve pelo código é o runTurn, como em PROMETE_TRANSFERIR.
 */

const semAcento = (t: string) => t.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const frases = (t: string) => semAcento(t).match(/[^.!?\n]+[.!?]*/g) ?? [];

/** "Assim que você me disser a quantidade, vou buscar": a ação depende do cliente, não é promessa do turno. */
const DEPENDE_DO_CLIENTE = /\b(?:assim que|logo que|quando|depois que|apos|se (?:voce|quiser|preferir)|caso|me (?:diga|informe|conte|conta|fala|fale|passa|passe|manda|mande|envie))\b/;

/** Busca que não é de produto: pedido, atendente, equipe. */
const NAO_E_PRODUTO = "(?![^.!?\\n]{0,60}\\b(?:equipe|atendente|pessoa|status|rastre\\w*|informac\\w*|codigo|nota fiscal|boleto|(?<!para )(?:o|do|no) (?:seu )?pedido)\\b)";
const FUTURO = "\\b(?:vou|irei|vamos|deixa eu|deixe-me)\\s+(?:(?:te|lhe|ja|agora|entao)\\s+)*";
const PROMETE_BUSCAR = [
  new RegExp(`${FUTURO}(?:buscar|procurar|pesquisar)\\b${NAO_E_PRODUTO}`),
  new RegExp(
    `${FUTURO}(?:verificar|ver|conferir|consultar|separar|selecionar|mostrar|trazer|apresentar)\\b${NAO_E_PRODUTO}[^.!?\\n]{0,60}\\b(?:opcao|opcoes|produtos?|modelos?|brindes?|alternativas?|sugesto\\w*|catalogo|itens)\\b`
  ),
  new RegExp(`\\b(?:estou|to)\\s+(?:buscando|procurando|pesquisando|separando|selecionando)\\b${NAO_E_PRODUTO}`),
  new RegExp(`\\bja\\s+(?:te\\s+)?(?:busco|procuro|pesquiso)\\b${NAO_E_PRODUTO}`),
];

export function prometeBuscar(texto: string): boolean {
  return frases(texto).some((f) => !DEPENDE_DO_CLIENTE.test(f) && PROMETE_BUSCAR.some((p) => p.test(f)));
}

const VERBOS_DE_AJUSTE = "ajust|alter|mud|troc|aument|diminu|atualiz|reposicion|refa|refe|modific";
/** Diz que o ajuste foi feito ou que vai ser. */
const AFIRMA_AJUSTE = new RegExp(
  [
    "\\b(?:ajustei|alterei|mudei|troquei|aumentei|diminui|atualizei|reposicionei|refiz|modifiquei)\\b",
    `\\b(?:foi|foram|esta|estao|ficou)\\s+(?:ja\\s+)?(?:${VERBOS_DE_AJUSTE})\\w*[ai]d[ao]s?\\b`,
    "\\b(?:foi|foram|esta)\\s+(?:ja\\s+)?refeit[ao]s?\\b",
    `\\b(?:vou|irei|vamos|estou)\\s+(?:(?:te|ja|agora)\\s+)*(?:${VERBOS_DE_AJUSTE})\\w*(?:r|ndo)\\b`,
  ].join("|")
);
/** Diz que vai mandar outra prévia. */
const AFIRMA_ENVIO =
  /\b(?:em breve|em instantes|daqui a pouco|logo|ja)\b[^.!?\n]{0,40}\b(?:envio|mando|mostro|enviarei|mandarei)\b|\b(?:envio|mando|enviarei|mandarei|(?:vou|irei) (?:te |ja )?(?:enviar|mandar|mostrar|gerar|montar|preparar|verificar|conferir|checar|providenciar|solicitar|pedir|ver))\b[^.!?\n]{0,60}\b(?:previa|mockup|versao)\b/;
const ASSUNTO_PREVIA = /\b(?:previas?|logos?|logomarca|artes?|mockup|estampa|versao)\b/;
/** "Vou ajustar a quantidade", "logo te envio o orçamento": é do pedido, não da prévia. */
const ASSUNTO_PEDIDO = /\b(?:quantidades?|orcamento|valor(?:es)?|preco|estimativa|resumo|prazo|nome|e-?mail|cadastro|unidades)\b/;

/**
 * `emProducao`: há prévia pedida que ainda não chegou ao cliente. Aí "em breve te envio a prévia" é verdade; "já ajustei" não.
 * O assunto pode estar só na mensagem do cliente ("deixa a logo menor" → "Pronto, já ajustei!").
 */
export function prometePrevia(texto: string, mensagemDoCliente: string, emProducao: boolean): boolean {
  if (!ASSUNTO_PREVIA.test(semAcento(`${texto}\n${mensagemDoCliente}`))) return false;
  return frases(texto).some((f) => {
    if (DEPENDE_DO_CLIENTE.test(f)) return false;
    if (ASSUNTO_PEDIDO.test(f) && !/\b(?:previas?|mockup)\b/.test(f)) return false;
    return AFIRMA_AJUSTE.test(f) || (!emProducao && AFIRMA_ENVIO.test(f));
  });
}
