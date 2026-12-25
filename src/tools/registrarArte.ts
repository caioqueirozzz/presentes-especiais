import { z } from "zod";
import { v4 as uuidv4 } from "uuid";
import { extname } from "path";
import type { ArquivoRecebido, ConversationState } from "../agent/state.js";
import type { BrindeMeClient } from "../integrations/brindeme/client.js";
import { normalizarTexto } from "../agent/intencao.js";
import { arteParaPrevia, pedidoRef, produtosParaPrevia } from "../agent/previa.js";
import { encaminharParaDesign } from "../integrations/crm/design.js";

const REFERENCIA = [
  /\b(igual|igualzinh[ao]s?|tipo) (a |ao |as |aos )?(essa|esta|esse|este|dessa|desta|desse|deste|da foto|a da foto|ao da foto)\b/,
  /\b(um|uma|uns|umas) assim\b/,
  /\b(nesse|neste|desse|deste|do mesmo|no mesmo) modelo\b/,
  /\bparecid[ao]s? com\b/,
];

/** Peça "igual a essa", "nesse modelo": é referência para o designer reproduzir, não arte para gravar (spec do design, §12). */
export function pedeReferencia(texto: string): boolean {
  const t = normalizarTexto(texto);
  return REFERENCIA.some((p) => p.test(t));
}

const ALLOWED_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp", ".pdf", ".svg"];

export const registrarArteSchema = z.object({
  descricao_arquivo: z.string().describe("Nome ou descrição do arquivo de arte (ex: logo-empresa.png)"),
  posicao: z.string().optional().describe("Posição da arte no produto (ex: frente, costas, lateral)"),
  cores: z.string().optional().describe("Cores da arte ou observações sobre cor (ex: azul pantone 285C)"),
});

export type RegistrarArteInput = z.infer<typeof registrarArteSchema>;

/** Arquivos que vieram na última mensagem do cliente (a que está sendo atendida agora). */
export function arquivosDaUltimaMensagem(state: ConversationState): ArquivoRecebido[] {
  const ultima = [...state.historico].reverse().find((m) => m.role === "user");
  const nomes = [...(ultima?.content ?? "").matchAll(/\[ARQUIVO recebido: (.+?) \(/g)].map((m) => m[1].toLowerCase());
  return (state.arquivosRecebidos ?? []).filter((a) => nomes.includes(a.nome.toLowerCase()));
}

/**
 * O modelo às vezes inventa o nome ("logo-empresa.jpg") em vez de copiar o do WhatsApp ("arquivo-B8DCF53F.jpg").
 * Se a última mensagem do cliente trouxe exatamente um arquivo, é ele; com dois ou mais, o nome tem de bater.
 */
function arquivoUnicoDaUltimaMensagem(state: ConversationState): ArquivoRecebido | undefined {
  if (state.canal !== "whatsapp") return undefined;
  const arquivos = arquivosDaUltimaMensagem(state);
  return arquivos.length === 1 ? arquivos[0] : undefined;
}

/**
 * Task Módulo Design (24/11): a logo que o cliente manda também é vetorizada. O CRM abre ou anexa ao job do pedido e roda
 * ficha e vetor em segundo plano; a conversa segue com a Lia. Sem esperar: o CRM fora do ar não atrasa nem derruba o turno.
 * Sai no fim do turno: registrar_arte pode vir antes de iniciar_novo_pedido, e a logo é do pedido novo (teste de 03/12).
 */
export function enviarLogosAoDesign(state: ConversationState): void {
  const caminhos = state.logosParaDesign ?? [];
  state.logosParaDesign = undefined;
  for (const caminho of caminhos) {
    const arquivo = state.arquivosRecebidos?.find((a) => a.caminho === caminho);
    if (!arquivo) continue;
    void encaminharParaDesign({ telefone: state.telefone, origem: "LIA", pedidoRef: pedidoRef(state), motivo: "logo_do_cliente", observacao: "Logo para gravar no produto (vetorização automática)", arquivos: [arquivo] }).catch(
      (err: Error) => console.warn(JSON.stringify({ type: "logo_nao_vetorizada", erro: err.message }))
    );
  }
}

export async function registrarArteHandler(
  input: RegistrarArteInput,
  state: ConversationState,
  _client: BrindeMeClient
) {
  const nomeProcurado = input.descricao_arquivo.trim().toLowerCase();
  const recebido =
    state.arquivosRecebidos?.find((a) => a.nome.toLowerCase() === nomeProcurado) ?? arquivoUnicoDaUltimaMensagem(state);
  // eval 55: no meio do orçamento, o "tenho sim" à pergunta da logo levava o modelo a registrar a foto de referência
  const ultima = [...state.historico].reverse().find((m) => m.role === "user");
  if (recebido && arquivosDaUltimaMensagem(state).includes(recebido) && pedeReferencia(ultima?.content ?? "")) {
    return {
      status: "e_referencia",
      arquivo: recebido.nome,
      instrucao: "O cliente pediu uma peça igual à da foto: é referência para o designer, não arte para gravar. Chame encaminhar_design com motivo referencia_uniforme e não diga que registrou.",
    };
  }
  if (recebido) {
    // Turno repetido depois de falha chama a ferramenta de novo: mesma arte, mesma referência.
    const existente = state.artes.find((a) => a.arquivo === recebido.caminho && a.posicao === input.posicao);
    const ref = existente?.ref ?? `arte-${uuidv4().slice(0, 8)}`;
    if (!existente) {
      state.artes.push({ ref, arquivo: recebido.caminho, posicao: input.posicao, cores: input.cores });
      if (recebido.mime.startsWith("image/")) (state.logosParaDesign ??= []).push(recebido.caminho);
    }
    // Sem produto definido a prévia não sai, e o cliente que disse "gostei do segundo" ficava esperando (fumaça de 24/12)
    const faltaProduto = Boolean(state.ultimasOpcoes?.length) && !state.previas?.length && arteParaPrevia(state) !== null && !produtosParaPrevia(state).length;
    return {
      status: "arte_registrada",
      arte_ref: ref,
      arquivo: recebido.nome,
      tamanho_kb: Math.max(1, Math.round(recebido.bytes / 1024)),
      posicao: input.posicao ?? "não especificada",
      cores: input.cores ?? "não especificadas",
      mensagem: "Arte registrada! Vou incluir essa arte no orçamento para a equipe.",
      ...(faltaProduto
        ? {
            instrucao:
              "A prévia só sai com o produto definido. Se o cliente já escolheu uma das opções mostradas ('gostei do segundo'), chame detalhar_produto agora com o id dela em ultimas_opcoes_apresentadas, a quantidade e a cor que ele pediu: a prévia sai sozinha. Se ainda não escolheu, diga que recebeu a logo e pergunte em qual das opções ele quer vê-la.",
          }
        : {}),
    };
  }

  const ext = extname(input.descricao_arquivo).toLowerCase();

  // No WhatsApp, nome sem extensão é descrição de arquivo que ainda não chegou ("vou te mandar a logo"), não formato errado
  if (!ALLOWED_EXTENSIONS.includes(ext) && (ext || state.canal !== "whatsapp")) {
    return {
      erro: "formato_nao_aceito",
      formatos_aceitos: ALLOWED_EXTENSIONS.join(", "),
      mensagem: `Formato "${ext || "sem extensão"}" não aceito. Por favor, envie a arte em: ${ALLOWED_EXTENSIONS.join(", ")}.`,
    };
  }

  if (state.canal === "whatsapp") {
    return {
      erro: "arquivo_nao_recebido",
      arquivos_recebidos: (state.arquivosRecebidos ?? []).map((a) => a.nome),
      mensagem: `Nenhum arquivo com esse nome chegou nesta conversa ainda. Peça para o cliente enviar a arte por aqui, em ${ALLOWED_EXTENSIONS.join(", ")}.`,
    };
  }

  const ref = `arte-${uuidv4().slice(0, 8)}`;
  state.artes.push({
    ref,
    arquivo: input.descricao_arquivo,
    posicao: input.posicao,
    cores: input.cores,
  });

  return {
    status: "arte_registrada",
    arte_ref: ref,
    arquivo: input.descricao_arquivo,
    posicao: input.posicao ?? "não especificada",
    cores: input.cores ?? "não especificadas",
    mensagem: "Arte registrada! Vou incluir essa arte no orçamento para a equipe.",
  };
}
