import {
  LIMITE_TEXTO,
  type ItemResposta,
  type MensagemLote,
  type PedidoMensagens,
  type RespostaMensagens,
} from "../contrato/esquemas.js";
import { calcularTurnoId } from "../contrato/turno.js";
import type { ClienteAgente, ResultadoLote } from "./agenteHttp.js";
import { Atendimento } from "./atendente.js";
import type { CanalWhatsApp, MensagemRecebida, MidiaBaixada } from "./canal.js";
import { Envio, esperar } from "./envio.js";
import { estadoVazio, MemoriaEstadoPonte, type ArmazemPonte, type EntregaParcial, type EstadoPonte } from "./estadoPonte.js";
import { ConjuntoLimitado, FilaConversas, type OpcoesFila } from "./fila.js";
import { logarErroBanco } from "../db/banco.js";
import type { LogPonte } from "./log.js";
import { salvarMidia, TAMANHO_MAXIMO_BYTES } from "./midia.js";
import { iaAtende, type ConfigLia } from "./modoLia.js";
import { normalizarTelefone } from "./telefone.js";
import type { Transcritor } from "./transcricao.js";

const mesmaParte = (a: ItemResposta | undefined, b: ItemResposta) => JSON.stringify(a) === JSON.stringify(b);

export const ESPERA_EM_ANDAMENTO_MS = 5_000;
export const LIMITE_EM_ANDAMENTO_MS = 120_000;
export const PRAZO_DOWNLOAD_MS = 60_000;
/** O WhatsApp segura o "digitando" por 25s; renovar a cada 20s mantém o sinal enquanto o agente pensa. */
export const DIGITANDO_PENSANDO_MS = 25_000;
export const RENOVAR_DIGITANDO_MS = 20_000;
const SALVAR_APOS_MS = 300;
const CONCLUIDOS_GUARDADOS = 2_000;
const ENTREGAS_PARCIAIS_GUARDADAS = 200;

export const MSG_AUDIO_FALHOU = "Não consegui ouvir seu áudio direito. Pode me mandar por escrito?";
const AUDIOS_POR_HORA = 20;
/** Varreduras seguidas com a página do WhatsApp morta antes de recriar a sessão. */
export const VARREDURAS_MORTAS_MAX = 3;
export const ALERTA_SESSAO_RECRIADA = "⚠️ A página do WhatsApp parou de responder e a ponte recriou a sessão. Confira se há mensagens sem resposta.";
export const MSG_INSTABILIDADE = "Estamos com uma instabilidade agora, mas já te respondemos por aqui. 🙏";
const RECUSA_VIDEO = "[arquivo recusado: vídeo, formato não aceito (aceitos: PNG, JPG, WebP, SVG, PDF)]";

export function alertaAgenteFora(minutos: number): string {
  return `⚠️ O agente não responde há ${minutos} min. Quem escrever recebe o aviso de instabilidade. Veja o terminal do agente.`;
}

/** Quem escreveu, do ponto de vista da loja. ATENDENTE: alguém da equipe (pelo celular ou pelo CRM). */
export type AutorMensagem = "CLIENTE" | "AGENTE" | "ATENDENTE";

export interface MensagemObservada {
  id: string;
  telefone: string;
  autor: AutorMensagem;
  tipo: MensagemRecebida["tipo"];
  texto: string;
  timestamp: string;
}

/** O áudio do cliente, com o resultado da transcrição, para o CRM guardar e tocar. */
export interface MidiaObservada {
  id: string;
  telefone: string;
  mime: string;
  base64: string;
  transcricao: string | null;
  status: "OK" | "FALHOU" | "NAO_TRANSCRITO";
}

/** Quem acompanha a ponte de fora (o CRM). Chamadas sem esperar: a ponte nunca trava por causa dele. */
export interface ObservadorPonte {
  mensagem(m: MensagemObservada): void;
  /** O agente terminou (ou desistiu de) um lote desta conversa: o estado dela pode ter mudado. */
  conversaAtualizada(telefone: string): void;
  /** O áudio de uma mensagem já observada; chega depois dela. */
  midia?(m: MidiaObservada): void;
}

export interface OpcoesPonte {
  artesDir: string;
  liberados: string[];
  lote: OpcoesFila;
  avisoInstabilidadeMs: number;
  enviosPorMinuto: number;
  /** Onde a ponte guarda o que precisa lembrar depois de reiniciar (padrão: só memória). */
  armazem?: ArmazemPonte;
  /** Estado lido do armazém antes de montar a ponte: o construtor não espera o banco. */
  estadoInicial?: EstadoPonte;
  observador?: ObservadorPonte;
  /** Sem transcritor, todo áudio com a IA é tratado como falha de transcrição. */
  transcritor?: Transcritor;
}

/** entregue: tudo saiu · vazio: o agente não respondeu nada · descartado: o atendente assumiu · pendente: repetir depois */
type ResultadoEntrega = "entregue" | "vazio" | "descartado" | "pendente";

/** O agente trata estes colchetes como aviso do sistema; digitados pelo cliente, chegam marcados. */
const MARCADOR_DO_SISTEMA = /\[(?=\s*(?:arquivo|atendente|aviso|imagem|in[íi]cio do trecho|n[ãa]o foi poss[íi]vel|pr[ée]via))/gi;

export function neutralizarMarcadores(texto: string): string {
  return texto.replace(MARCADOR_DO_SISTEMA, "(o cliente escreveu) [");
}

/** O nome de perfil viaja com a mensagem até o agente; cortado no limite do contrato. */
function nomeDoContato(m: MensagemRecebida): { nomeContato?: string } {
  return m.nomeContato ? { nomeContato: m.nomeContato.slice(0, 100) } : {};
}

function juntar(primeira: string, segunda: string): string {
  return (segunda ? `${primeira}\n${segunda}` : primeira).slice(0, LIMITE_TEXTO);
}

function comPrazo<T>(promessa: Promise<T>, ms: number, noPrazo: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const prazo = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(noPrazo), Math.max(0, ms));
  });
  return Promise.race([promessa, prazo]).finally(() => clearTimeout(timer));
}

export class Ponte {
  private readonly fila: FilaConversas;
  private readonly envio: Envio;
  private readonly atendimento: Atendimento;
  private readonly armazem: ArmazemPonte;
  private readonly concluidos = new ConjuntoLimitado(5_000);
  private readonly audiosObservados = new ConjuntoLimitado(2_000);
  /** Áudios já transcritos sem sucesso: se o aviso não saiu, a varredura só reenvia o aviso. */
  private readonly audiosSemTexto = new ConjuntoLimitado(500);
  private readonly audiosTranscritos = new Map<string, number[]>();
  /** Ids sendo tratados fora da fila (aviso de áudio): a outra via que trouxer o mesmo id desiste. */
  private readonly reservados = new Set<string>();
  /** Pedidos que falharam ou não terminaram de sair, na ordem; voltam antes de qualquer lote novo da conversa. */
  private readonly aRepetir = new Map<string, PedidoMensagens[]>();
  /** Gravado no banco a cada parte enviada: depois de reiniciar, o que já chegou ao cliente não sai de novo. */
  private readonly entregasParciais: Map<string, EntregaParcial>;
  private avisosPendentes: string[];
  private readonly liberados: Set<string>;
  /** Modo escolhido no CRM; quando definido, vale no lugar de liberados. */
  private modoLia: ConfigLia | null = null;
  private queda: { desde: number; alertado: boolean; avisados: Set<string> } | null = null;
  private varrendo = false;
  private varredurasMortas = 0;
  private salvamento: ReturnType<typeof setTimeout> | undefined;
  /** Cadeia das gravações: uma antiga não chega ao banco depois da nova. */
  private gravacao: Promise<void> = Promise.resolve();

  constructor(
    private readonly canal: CanalWhatsApp,
    private readonly agente: ClienteAgente,
    private readonly opcoes: OpcoesPonte,
    private readonly log: LogPonte = () => {}
  ) {
    this.armazem = opcoes.armazem ?? new MemoriaEstadoPonte();
    const salvo = opcoes.estadoInicial ?? estadoVazio();
    for (const id of salvo.concluidos) this.concluidos.add(id);
    this.avisosPendentes = [...salvo.avisosPendentes];
    this.entregasParciais = new Map(Object.entries(salvo.entregasParciais ?? {}));
    this.envio = new Envio(canal, opcoes.enviosPorMinuto, log);
    this.atendimento = new Atendimento(agente, this.envio, log, {
      inicial: { modos: salvo.modos, pendentes: salvo.eventosPendentes },
      aoMudar: () => this.agendarSalvar(),
    });
    this.fila = new FilaConversas(opcoes.lote, (telefone, chatId, mensagens) =>
      this.processarLote(telefone, chatId, mensagens).finally(() => this.opcoes.observador?.conversaAtualizada(telefone))
    );
    this.liberados = new Set(opcoes.liberados.map(normalizarTelefone));
  }

  /** Troca o modo da Lia na hora (aba Conexão do CRM). Vale para a próxima mensagem que chegar. */
  definirModoLia(config: ConfigLia): void {
    this.modoLia = config;
  }

  private iaAtende(telefone: string): boolean {
    if (this.modoLia) return iaAtende(this.modoLia, telefone);
    return this.liberados.size === 0 || this.liberados.has(telefone);
  }

  iniciar(intervaloVarreduraMs: number): void {
    this.canal.aoMensagem((m) => void this.receber(m));
    this.canal.aoPronto(() => void this.varrer());
    setInterval(() => void this.varrer(), intervaloVarreduraMs);
  }

  async receber(m: MensagemRecebida): Promise<void> {
    this.observar(m);
    try {
      if (m.deMim) await this.atendimento.receberMinha(m);
      else await this.receberDoCliente(m);
    } catch (err) {
      this.log({ type: "erro_ao_receber", id: m.id, erro: String(err) });
    }
  }

  /**
   * Devolve a conversa à IA a pedido de fora (o CRM), como o #devolver digitado no chip. consumidas são
   * mensagens do cliente que o CRM já tratou (o "APROVO" da arte): saem da fila e não chegam à IA.
   */
  devolverParaIa(telefone: string, nota?: string, consumidas: string[] = []): Promise<void> {
    const tel = normalizarTelefone(telefone);
    for (const id of consumidas) this.fila.cancelar(tel, id);
    if (consumidas.length) this.concluir(consumidas);
    return this.atendimento.devolver(tel, nota, "pelo CRM");
  }

  /**
   * Prévia da logo pedida pelo CRM (worker): sai pelo registro da Lia, então o eco não pausa a IA, e o agente
   * recebe a nota no histórico. Com atendente na conversa, nada sai.
   */
  async enviarComoLia(telefone: string, chatId: string, item: ItemResposta, nota: string): Promise<"enviada" | "atendente" | "falhou"> {
    const tel = normalizarTelefone(telefone);
    const comIa = () => this.atendimento.modo(tel) === "ia";
    if (!comIa()) return "atendente";
    if (!(await this.envio.paraCliente(tel, chatId, item, comIa, false))) return comIa() ? "falhou" : "atendente";
    const r = await this.agente.enviarEvento({ tipo: "previa_enviada", telefone: tel, texto: nota });
    // A imagem já chegou ao cliente: sem a nota, a Lia só não sabe da prévia
    if (r.tipo !== "ok") this.log({ type: "previa_evento_falhou", telefone: tel, motivo: r.tipo === "falha" ? r.motivo : `http_${r.status}` });
    return "enviada";
  }

  /**
   * Repassa a mensagem ao observador antes do Atendimento consumir o registro de saída:
   * é esse registro que diz se a mensagem "minha" foi da IA ou de uma pessoa.
   */
  private observar(m: MensagemRecebida): void {
    const observador = this.opcoes.observador;
    if (!observador || !m.direta || !m.telefone || m.paraMim || m.tipo === "ignorada") return;
    const autor: AutorMensagem = !m.deMim ? "CLIENTE" : this.envio.seriaMinha(m.telefone, m.texto) ? "AGENTE" : "ATENDENTE";
    try {
      const foto = m.deMim ? this.envio.imagemDe(m.telefone, m.texto) : undefined;
      observador.mensagem({ id: m.id, telefone: m.telefone, autor, tipo: m.tipo, texto: foto ? `${m.texto}\n${foto}` : m.texto, timestamp: m.timestamp });
    } catch (err) {
      this.log({ type: "observador_falhou", erro: String(err) });
    }
  }

  async varrer(): Promise<void> {
    if (this.varrendo) return;
    this.varrendo = true;
    try {
      await this.atendimento.reenviarEventos();
      const avisos = this.avisosPendentes.splice(0);
      for (const aviso of avisos) {
        if (!(await this.envio.paraMim(aviso))) this.avisosPendentes.push(aviso);
      }
      if (avisos.length > 0) this.agendarSalvar();
      for (const conversa of await this.canal.pendentes()) {
        for (const m of conversa.mensagens) await this.receber(m);
      }
      for (const telefone of this.aRepetir.keys()) this.fila.cutucar(telefone);
      this.varredurasMortas = 0;
    } catch (err) {
      this.log({ type: "varredura_falhou", erro: String(err) });
      this.varredurasMortas = /detached frame/i.test(String(err)) ? this.varredurasMortas + 1 : 0;
      if (this.varredurasMortas >= VARREDURAS_MORTAS_MAX && this.canal.recriarSessao) {
        this.varredurasMortas = 0;
        this.log({ type: "sessao_recriada", motivo: "detached Frame" });
        this.avisosPendentes.push(ALERTA_SESSAO_RECRIADA);
        this.agendarSalvar();
        // Sem await: a varredura disparada quando a sessão volta precisa achar esta já encerrada
        void this.canal.recriarSessao("página sem resposta na varredura");
      }
    } finally {
      this.varrendo = false;
    }
  }

  /** Grava o estado já (na saída do processo); no dia a dia ele é gravado logo depois de cada mudança. */
  salvarAgora(): Promise<void> {
    if (this.salvamento) clearTimeout(this.salvamento);
    this.salvamento = undefined;
    const { modos, pendentes } = this.atendimento.instantaneo();
    const estado: EstadoPonte = {
      versao: 1,
      modos,
      eventosPendentes: pendentes,
      avisosPendentes: [...this.avisosPendentes],
      concluidos: this.concluidos.valores().slice(-CONCLUIDOS_GUARDADOS),
      entregasParciais: Object.fromEntries([...this.entregasParciais].slice(-ENTREGAS_PARCIAIS_GUARDADAS)),
    };
    this.gravacao = this.gravacao
      .then(() => this.armazem.salvar(estado))
      .catch((err) => {
        try {
          this.log({ type: "estado_nao_salvo", ...logarErroBanco(err) });
        } catch {
          // logger com defeito não pode deixar a cadeia rejeitada
        }
      });
    return this.gravacao;
  }

  private agendarSalvar(): void {
    if (this.salvamento) return;
    this.salvamento = setTimeout(() => void this.salvarAgora(), SALVAR_APOS_MS);
  }

  private async receberDoCliente(m: MensagemRecebida): Promise<void> {
    if (!m.direta || !m.telefone || this.concluidos.has(m.id) || this.reservados.has(m.id)) return;
    const telefone = m.telefone;
    if (m.tipo === "audio") return this.receberAudio(telefone, m);
    if (!this.iaAtende(telefone)) return;

    if (m.tipo === "ignorada") {
      this.reservados.add(m.id);
      try {
        this.concluir([m.id]);
        if (this.podeMarcarLida(telefone, false)) await this.marcarComoLida(m.chatId);
      } finally {
        this.reservados.delete(m.id);
      }
      return;
    }

    if (m.tipo === "midia") {
      // O lugar na fila é reservado antes do download para a imagem não chegar depois do texto que veio atrás dela.
      if (!this.fila.reservar(telefone, m.chatId, m.id)) return;
      this.fila.preencher(telefone, m.id, { ...(await this.mensagemDeMidia(telefone, m)), ...nomeDoContato(m) });
      return;
    }

    const doCliente = neutralizarMarcadores(m.texto);
    const texto = m.tipo === "nao_suportada" ? juntar(RECUSA_VIDEO, doCliente.trim()) : doCliente.slice(0, LIMITE_TEXTO);
    this.fila.adicionar(telefone, m.chatId, { id: m.id, timestamp: m.timestamp, texto, ...nomeDoContato(m) });
  }

  /** Todo áudio do cliente vai ao CRM uma vez, transcrito; só com a IA atendendo ele entra no lote. */
  /** Cada transcrição custa no Whisper. shortcut: cota só em memória, zera ao reiniciar a ponte; ir para o banco se aparecer abuso real. */
  private dentroDaCota(telefone: string): boolean {
    const agora = Date.now();
    for (const [tel, tempos] of this.audiosTranscritos) {
      if (tempos.every((t) => agora - t >= 3_600_000)) this.audiosTranscritos.delete(tel);
    }
    const recentes = (this.audiosTranscritos.get(telefone) ?? []).filter((t) => agora - t < 3_600_000);
    const cabe = recentes.length < AUDIOS_POR_HORA;
    if (cabe) recentes.push(agora);
    else this.log({ type: "audio_cota_excedida", telefone });
    this.audiosTranscritos.set(telefone, recentes);
    return cabe;
  }

  private async transcrever(telefone: string, midia: MidiaBaixada): Promise<string | null> {
    if (!this.opcoes.transcritor || !this.dentroDaCota(telefone)) return null;
    try {
      return await this.opcoes.transcritor.transcrever(Buffer.from(midia.base64, "base64"), midia.mime);
    } catch (err) {
      // Lançar aqui deixaria a reserva do áudio na fila e a conversa travada
      this.log({ type: "transcricao_falhou", erro: String(err) });
      return null;
    }
  }

  private async receberAudio(telefone: string, m: MensagemRecebida): Promise<void> {
    const comIa = this.iaAtende(telefone) && this.atendimento.modo(telefone) === "ia";
    if (!comIa) {
      if (this.opcoes.observador?.midia && !this.audiosObservados.has(m.id)) {
        this.audiosObservados.add(m.id);
        const midia = await this.baixarAudio(m);
        // Download que falhou fica livre para a próxima varredura: é o player que o atendente vai usar
        if (midia) {
          const texto = await this.transcrever(telefone, midia);
          this.observarMidia(telefone, m.id, midia, texto, texto ? "OK" : "FALHOU");
        } else this.audiosObservados.delete(m.id);
      }
      if (!this.iaAtende(telefone)) return;
      this.concluir([m.id]);
      if (this.podeMarcarLida(telefone, false)) await this.marcarComoLida(m.chatId);
      return;
    }

    if (!this.audiosSemTexto.has(m.id)) {
      // Reservado antes do download para o áudio não chegar depois do texto que veio atrás dele
      if (!this.fila.reservar(telefone, m.chatId, m.id)) return;
      const midia = await this.baixarAudio(m);
      const texto = midia ? await this.transcrever(telefone, midia) : null;
      if (midia && !this.audiosObservados.has(m.id)) {
        this.audiosObservados.add(m.id);
        this.observarMidia(telefone, m.id, midia, texto, texto ? "OK" : "FALHOU");
      }
      if (texto) {
        this.fila.preencher(telefone, m.id, { id: m.id, timestamp: m.timestamp, texto: neutralizarMarcadores(texto).slice(0, LIMITE_TEXTO), ...nomeDoContato(m) });
        return;
      }
      this.fila.cancelar(telefone, m.id);
      this.audiosSemTexto.add(m.id);
    }
    this.reservados.add(m.id);
    try {
      // Aviso que não sai: não conclui, e a varredura tenta de novo
      if (!(await this.envio.paraCliente(telefone, m.chatId, MSG_AUDIO_FALHOU))) return;
      this.concluir([m.id]);
      if (this.podeMarcarLida(telefone, false)) await this.marcarComoLida(m.chatId);
    } finally {
      this.reservados.delete(m.id);
    }
  }

  /** Baixa a mídia no prazo e no teto; null quando não deu (o motivo vai ao log). */
  private async baixar(m: MensagemRecebida): Promise<MidiaBaixada | null> {
    if (m.bytesDeclarados !== undefined && m.bytesDeclarados > TAMANHO_MAXIMO_BYTES) return null;
    try {
      return await comPrazo(m.baixarMidia?.() ?? Promise.resolve(null), PRAZO_DOWNLOAD_MS, null);
    } catch (err) {
      this.log({ type: "midia_nao_baixou", id: m.id, erro: String(err) });
      return null;
    }
  }

  /** O áudio sem tamanho declarado só é medido depois de baixado: acima do teto, nem Whisper nem CRM. */
  private async baixarAudio(m: MensagemRecebida): Promise<MidiaBaixada | null> {
    const midia = await this.baixar(m);
    if (midia && Buffer.byteLength(midia.base64, "base64") > TAMANHO_MAXIMO_BYTES) {
      this.log({ type: "audio_grande_demais", id: m.id });
      return null;
    }
    return midia;
  }

  private observarMidia(telefone: string, id: string, midia: MidiaBaixada, transcricao: string | null, status: MidiaObservada["status"]): void {
    try {
      this.opcoes.observador?.midia?.({ id, telefone, mime: midia.mime, base64: midia.base64, transcricao, status });
    } catch (err) {
      this.log({ type: "observador_falhou", erro: String(err) });
    }
  }

  private async mensagemDeMidia(telefone: string, m: MensagemRecebida): Promise<MensagemLote> {
    const legenda = neutralizarMarcadores(m.texto).trim();
    const recusa = (motivo: string): MensagemLote => ({ id: m.id, timestamp: m.timestamp, texto: juntar(motivo, legenda) });
    if (m.bytesDeclarados !== undefined && m.bytesDeclarados > TAMANHO_MAXIMO_BYTES) {
      return recusa("[arquivo recusado: arquivo, maior que 16 MB]");
    }
    const midia = await this.baixar(m);
    // Falha nossa, não do arquivo: sem dizer isso o agente culpava o formato (#25).
    const falhaNossa = "[arquivo recusado: arquivo, não chegou por falha nossa ao baixar; não é o formato]";
    if (!midia) return recusa(falhaNossa);
    let salvo: ReturnType<typeof salvarMidia>;
    try {
      salvo = salvarMidia(this.opcoes.artesDir, telefone, m.id, midia);
    } catch (err) {
      // Disco cheio ou sem permissão: lançar aqui deixaria a reserva na fila e a conversa travada
      this.log({ type: "midia_nao_salva", id: m.id, erro: String(err) });
      return recusa(falhaNossa);
    }
    if (!salvo.ok) return recusa(`[arquivo recusado: ${salvo.nome}, ${salvo.motivo}]`);
    return { id: m.id, timestamp: m.timestamp, texto: legenda.slice(0, LIMITE_TEXTO), arquivo: salvo.arquivo };
  }

  /** Só marca como lida com a conversa na IA e sem nada pendente: lote, mídia baixando, turno ou pedido a repetir. */
  private podeMarcarLida(telefone: string, dentroDoTurno: boolean): boolean {
    if (this.atendimento.modo(telefone) !== "ia") return false;
    if (this.aRepetir.has(telefone)) return false;
    return dentroDoTurno ? !this.fila.temNoBuffer(telefone) : !this.fila.ocupada(telefone);
  }

  private async processarLote(telefone: string, chatId: string, mensagens: MensagemLote[]): Promise<void> {
    const pedidos = this.aRepetir.get(telefone) ?? [];
    this.aRepetir.delete(telefone);
    if (mensagens.length > 0) {
      pedidos.push({ turnoId: calcularTurnoId(mensagens.map((m) => m.id)), telefone, mensagens });
    }
    let tudoEntregue = true;
    for (let i = 0; i < pedidos.length; i++) {
      const resultado = await this.tentar(telefone, chatId, pedidos[i]);
      if (resultado === "pendente") {
        this.aRepetir.set(telefone, pedidos.slice(i));
        return;
      }
      if (resultado !== "entregue") tudoEntregue = false;
    }
    if (tudoEntregue && pedidos.length > 0 && this.podeMarcarLida(telefone, true)) await this.marcarComoLida(chatId);
  }

  private async tentar(telefone: string, chatId: string, pedido: PedidoMensagens): Promise<ResultadoEntrega> {
    await this.atendimento.reenviarEventos();
    if (this.atendimento.temPendente(telefone)) {
      await this.registrarQueda(telefone, chatId, pedido, "eventos_do_atendente_pendentes");
      return "pendente";
    }
    const comIa = this.atendimento.modo(telefone) === "ia";
    const pararDeRenovar = comIa ? this.manterDigitando(chatId) : () => {};
    let resultado: ResultadoEntrega;
    try {
      resultado = await this.chamarAgente(telefone, chatId, pedido, pararDeRenovar);
    } finally {
      pararDeRenovar();
    }
    if (comIa && resultado !== "entregue") void this.canal.pararDigitando(chatId).catch(() => {});
    return resultado;
  }

  private async chamarAgente(
    telefone: string,
    chatId: string,
    pedido: PedidoMensagens,
    pararDeRenovar: () => void
  ): Promise<ResultadoEntrega> {
    const inicio = Date.now();
    const prazo = inicio + LIMITE_EM_ANDAMENTO_MS;
    for (;;) {
      const restante = prazo - Date.now();
      const r = await comPrazo<ResultadoLote>(this.agente.enviarLote(pedido, restante), restante, {
        tipo: "falha",
        motivo: "prazo_total",
      });
      if (r.tipo === "ok") {
        this.queda = null;
        pararDeRenovar();
        return this.entregar(telefone, chatId, pedido, r.resposta, inicio);
      }
      if (r.tipo === "em_andamento" && Date.now() + ESPERA_EM_ANDAMENTO_MS <= prazo) {
        await esperar(ESPERA_EM_ANDAMENTO_MS);
        continue;
      }
      await this.registrarQueda(telefone, chatId, pedido, r.tipo === "falha" ? r.motivo : "em_andamento_por_120s");
      return "pendente";
    }
  }

  private manterDigitando(chatId: string): () => void {
    const renovar = () => void this.canal.digitando(chatId, DIGITANDO_PENSANDO_MS).catch(() => {});
    renovar();
    const timer = setInterval(renovar, RENOVAR_DIGITANDO_MS);
    return () => clearInterval(timer);
  }

  private async entregar(
    telefone: string,
    chatId: string,
    pedido: PedidoMensagens,
    resposta: RespostaMensagens,
    inicio: number
  ): Promise<ResultadoEntrega> {
    const ids = pedido.mensagens.map((m) => m.id);
    const assumiu = () => this.atendimento.assumiuDepoisDe(telefone, inicio);
    const parcial = this.entregaParcial(telefone, ids);
    const esquecerParcial = () => {
      const atual = this.entregasParciais.get(telefone);
      if (atual && (atual === parcial || atual.ids === ids)) this.entregasParciais.delete(telefone);
    };
    const descartar = async (): Promise<ResultadoEntrega> => {
      esquecerParcial();
      // O aviso conta ao atendente o que o agente já fez (ex.: orçamento criado) mesmo sem resposta ao cliente.
      if (resposta.avisoAtendente) await this.avisar(resposta.avisoAtendente);
      this.concluir(ids);
      this.log({ type: "resposta_descartada", turnoId: pedido.turnoId, motivo: "atendente_assumiu" });
      return "descartado";
    };
    if (assumiu()) return descartar();
    this.atendimento.registrarModo(telefone, resposta.modo);

    // Lote reagrupado depois de reiniciar: a resposta começa pelas partes do turno antigo, já entregues em parte.
    let jaSaiu = 0;
    while (parcial && jaSaiu < parcial.partes.length && mesmaParte(resposta.respostas[jaSaiu], parcial.partes[jaSaiu])) jaSaiu++;
    for (let i = jaSaiu; i < resposta.respostas.length; i++) {
      const saiu = await this.envio.paraCliente(telefone, chatId, resposta.respostas[i], () => !assumiu());
      if (assumiu()) return descartar();
      if (!saiu) {
        this.log({ type: "entrega_interrompida", turnoId: pedido.turnoId, parte: i });
        return "pendente";
      }
      this.entregasParciais.set(telefone, { ids, partes: resposta.respostas.slice(0, i + 1) });
      void this.salvarAgora();
    }
    esquecerParcial();
    if (resposta.avisoAtendente) await this.avisar(resposta.avisoAtendente);
    this.concluir(ids);
    this.log({ type: "lote_entregue", turnoId: pedido.turnoId, partes: resposta.respostas.length, modo: resposta.modo });
    if (resposta.modo === "ia" && resposta.respostas.length === 0) {
      this.log({ type: "resposta_vazia", turnoId: pedido.turnoId });
      return "vazio";
    }
    return "entregue";
  }

  /** Só vale para um pedido que contém todas as mensagens daquela entrega (o mesmo, ou ele reagrupado). */
  private entregaParcial(telefone: string, ids: string[]): EntregaParcial | undefined {
    const e = this.entregasParciais.get(telefone);
    return e && e.ids.every((id) => ids.includes(id)) ? e : undefined;
  }

  private async avisar(aviso: string): Promise<void> {
    if (!(await this.envio.paraMim(aviso))) this.avisosPendentes.push(aviso);
  }

  private async registrarQueda(telefone: string, chatId: string, pedido: PedidoMensagens, motivo: string): Promise<void> {
    this.log({ type: "lote_falhou", turnoId: pedido.turnoId, motivo });
    const agora = Date.now();
    this.queda ??= { desde: agora, alertado: false, avisados: new Set() };
    const queda = this.queda;
    if (agora - queda.desde < this.opcoes.avisoInstabilidadeMs) return;
    if (!queda.avisados.has(telefone) && this.atendimento.modo(telefone) === "ia") {
      if (await this.envio.paraCliente(telefone, chatId, MSG_INSTABILIDADE)) queda.avisados.add(telefone);
    }
    if (!queda.alertado) {
      if (await this.envio.paraMim(alertaAgenteFora(Math.round(this.opcoes.avisoInstabilidadeMs / 60_000)))) {
        queda.alertado = true;
      }
    }
  }

  private concluir(ids: string[]): void {
    for (const id of ids) this.concluidos.add(id);
    this.fila.esquecer(ids);
    this.agendarSalvar();
  }

  private async marcarComoLida(chatId: string): Promise<void> {
    await this.canal.marcarComoLida(chatId).catch((err) => this.log({ type: "marcar_lida_falhou", erro: String(err) }));
  }
}
