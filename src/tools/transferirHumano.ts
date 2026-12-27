import { z } from "zod";
import type { BrindeMeClient } from "../integrations/brindeme/client.js";
import type { ConversationState, FichaPedido } from "../agent/state.js";
import { marcaUltimaMensagemCliente, nomesDosProdutos, ultimasMensagens } from "../agent/state.js";
import { arquivosDoPedido, pedidoRef } from "../agent/previa.js";
import { encaminharParaDesign } from "../integrations/crm/design.js";

export const MOTIVOS = [
  "orcamento_para_emitir",
  "pedido_cliente",
  "reclamacao",
  "cancelamento_estorno",
  "desconto",
  "pagamento",
  "frete_prazo",
  "ajuste_mockup",
  "falha_sistema",
  "nao_entendido",
  "arte_problematica",
  "lacuna_conhecimento",
  "outro",
] as const;

const MOTIVOS_DE_DESIGN: MotivoTransferencia[] = ["ajuste_mockup", "arte_problematica"];

/** Motivo que o código pode forçar: orcamento_para_emitir é recusado sem ficha ou confirmação, e a frase "vou te passar" sairia sem atendente. */
export function motivoForcado(motivo: unknown): MotivoTransferencia {
  return MOTIVOS.includes(motivo as MotivoTransferencia) && motivo !== "orcamento_para_emitir" ? (motivo as MotivoTransferencia) : "outro";
}

export const transferirHumanoSchema = z.object({
  motivo: z.enum(MOTIVOS).describe("Motivo da transferência"),
  prioridade: z.enum(["normal", "alta"]).describe("Prioridade: alta para reclamações e urgências"),
  observacao: z.string().max(300).optional().describe("Observações adicionais para o atendente"),
});

export type TransferirHumanoInput = z.infer<typeof transferirHumanoSchema>;

export type MotivoTransferencia = (typeof MOTIVOS)[number];

/** O orçamento ainda vai ser emitido pela equipe: o modelo dizia que já tinha ido ao e-mail (SP-21 de 02/12). */
export const MENSAGEM_ORCAMENTO_PARA_EMITIR =
  "Perfeito! Passei sua estimativa para a nossa equipe, que vai emitir o orçamento e falar com você por aqui.";

/** Prévia pedida neste pedido: o cliente "aprovava" a prévia como arte final e a observação dizia "arte aprovada" (SP-26 de 03/12). */
export const PREVIA_ILUSTRATIVA_CLIENTE = "A prévia que você viu é meramente ilustrativa: a arte final passa pela nossa equipe de design antes da produção e pode ter ajustes, inclusive na posição da personalização.";
export const PREVIA_ILUSTRATIVA_ATENDENTE = "Prévia enviada ao cliente é ilustrativa: a arte final ainda passa pelo design.";

/** O cliente só viu a prévia: "arte aprovada" na observação faria a equipe tratá-la como arte final. */
function semArteAprovada(observacao: string): string {
  const previa = (arte: string) => (arte[0] === "A" ? "Prévia" : "prévia");
  return observacao
    .replace(/\b(arte)(?: final)?((?: (?:já|foi|está|tá|ficou))*) (aprovada)\b/gi, (_t, arte: string, meio: string, fim: string) => `${previa(arte)}${meio} ${fim}`)
    .replace(/\b(aprovou (?:a|essa|esta)) (arte)(?: final)?\b/gi, (_t, antes: string, arte: string) => `${antes} ${previa(arte)}`);
}

/** A nota vai dentro da observação porque é só ela que o CRM mostra. */
function comNotaDaPrevia(observacao?: string): string {
  const texto = observacao?.trim();
  if (!texto) return PREVIA_ILUSTRATIVA_ATENDENTE;
  return `${/[.!?]$/.test(texto) ? texto : `${texto}.`} ${PREVIA_ILUSTRATIVA_ATENDENTE}`;
}

export const MENSAGEM_TRANSFERENCIA =
  "Vou te conectar com um atendente agora. Em instantes alguém da nossa equipe entrará em contato! 😊";

/**
 * Cancelamento e estorno nunca passam pelo modelo (runTurn transfere antes): este é o único texto que sai.
 * Não promete nem nega nada sobre o pedido; só avisa que uma pessoa vai cuidar.
 */
export const MENSAGEM_CANCELAMENTO =
  "Entendi. Cancelamentos e estornos são tratados diretamente pela nossa equipe: já passei sua conversa para uma pessoa, que vai falar com você em instantes. 🙏";

export interface ResumoTransferencia {
  conversaId: string;
  telefone_cliente: string;
  cliente: ConversationState["cliente"];
  motivo: MotivoTransferencia;
  prioridade: "normal" | "alta";
  observacao?: string;
  produtos_discutidos: string[];
  /** Opcional: resumo gravado em disco antes deste campo existir não pode travar a transferência. */
  produtos_nomes?: string[];
  /** Estimativa confirmada pelo cliente, para o atendente emitir o orçamento (motivo orcamento_para_emitir). */
  ficha_pedido?: FichaPedido["resumo"];
  artes_registradas: string[];
  /** Houve prévia neste pedido. */
  previa_enviada?: boolean;
  necessidade: ConversationState["necessidade"];
  ultimas_mensagens: string;
  responsavel: { id: string; nome: string };
  transferido_em: string;
}

/** listAdmins só escolhe o nome do responsável: com a API lenta, a transferência não espera por ele. */
const PRAZO_ADMINS_MS = 5_000;

export async function transferirHumanoHandler(
  input: TransferirHumanoInput,
  state: ConversationState,
  client: BrindeMeClient
) {
  if (input.motivo === "orcamento_para_emitir") {
    if (!state.fichaPedido) {
      return {
        erro: "sem_estimativa",
        instrucao_ao_agente: "Chame preparar_orcamento antes: a equipe precisa da estimativa para emitir o orçamento.",
      };
    }
    if (!state.fichaPedido.resumo.email) {
      return {
        erro: "sem_email",
        instrucao_ao_agente:
          "A estimativa ainda não tem o e-mail do cliente. Diga que falta só o e-mail dele para a equipe enviar o orçamento e peça o e-mail. Não diga que a equipe tentou enviar nem que algo falhou. Quando ele mandar, chame preparar_orcamento de novo com os mesmos itens e o e-mail.",
      };
    }
    // A confirmação é uma mensagem do cliente DEPOIS do resumo; no mesmo turno ele nem viu o resumo.
    if (state.fichaPedido.mensagemDoResumo === marcaUltimaMensagemCliente(state)) {
      return {
        erro: "aguardando_confirmacao",
        instrucao_ao_agente:
          "Mostre o resumo ao cliente e espere ele confirmar numa nova mensagem antes de enviar para a equipe.",
      };
    }
  }

  // A transferência por falha de sistema acontece justamente com a API fora: listAdmins não pode derrubá-la.
  let admins: Awaited<ReturnType<BrindeMeClient["listAdmins"]>> = [];
  let prazo: ReturnType<typeof setTimeout> | undefined;
  try {
    admins = await Promise.race([
      client.listAdmins(),
      new Promise<typeof admins>((resolve) => (prazo = setTimeout(() => resolve([]), PRAZO_ADMINS_MS))),
    ]);
  } catch {
    admins = [];
  } finally {
    clearTimeout(prazo);
  }

  // Pick the admin linked to a budget if possible
  let adminResponsavel = admins[0];
  if (!adminResponsavel) {
    adminResponsavel = { id: "desconhecido", name: "Equipe", email: "", phone: "" };
  }

  const temPrevia = (state.previas?.length ?? 0) > 0;
  if (temPrevia && input.observacao) input = { ...input, observacao: semArteAprovada(input.observacao) };
  const observacao = temPrevia ? comNotaDaPrevia(input.observacao) : input.observacao;

  const resumo: ResumoTransferencia = {
    conversaId: state.conversaId,
    telefone_cliente: maskPhone(state.telefone),
    cliente: state.cliente,
    motivo: input.motivo,
    prioridade: input.prioridade,
    observacao,
    produtos_discutidos: state.produtosDiscutidos,
    produtos_nomes: nomesDosProdutos(state),
    ...(state.fichaPedido ? { ficha_pedido: state.fichaPedido.resumo } : {}),
    artes_registradas: state.artes.map((a) => a.arquivo),
    ...(temPrevia ? { previa_enviada: true } : {}),
    necessidade: state.necessidade,
    ultimas_mensagens: ultimasMensagens(state),
    responsavel: {
      id: adminResponsavel.id,
      nome: adminResponsavel.name,
    },
    transferido_em: new Date().toISOString(),
  };

  state.modo = "humano";
  state.ultimaTransferencia = {
    motivo: input.motivo,
    prioridade: input.prioridade,
    ...(observacao ? { observacao } : {}),
    em: resumo.transferido_em,
  };
  if (input.motivo === "orcamento_para_emitir" && state.fichaPedido) {
    state.orcamentoEnviado = { ...state.fichaPedido.resumo, enviado_em: resumo.transferido_em };
  }
  state.fichaPedido = undefined;

  if (MOTIVOS_DE_DESIGN.includes(input.motivo)) {
    // Ajuste de arte também vai ao designer; o CRM fora não pode atrapalhar a transferência
    try {
      await encaminharParaDesign({
        telefone: state.telefone,
        origem: "LIA",
        observacao: [input.motivo, input.observacao].filter(Boolean).join(": "),
        pedidoRef: pedidoRef(state),
        arquivos: arquivosDoPedido(state),
      });
    } catch (err) {
      console.warn(JSON.stringify({ type: "design_nao_encaminhado", motivo: input.motivo, erro: (err as Error).message }));
    }
  }

  return {
    status: "transferido",
    resumo_para_atendente: resumo,
    mensagem_cliente: MENSAGEM_TRANSFERENCIA,
  };
}

/** Mantém 4 dígitos em cada ponta. Com menos de 10 não sobra o que esconder: "***" (antes, 6–7 dígitos lançavam RangeError). */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 10) return "***";
  return digits.slice(0, 4) + "*".repeat(digits.length - 8) + digits.slice(-4);
}
