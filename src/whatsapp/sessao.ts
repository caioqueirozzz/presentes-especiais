import { createRequire } from "module";
import wwebjs from "whatsapp-web.js";
import type { Message } from "whatsapp-web.js";
import type { CanalWhatsApp, ConversaPendente, MensagemRecebida } from "./canal.js";
import { DIGITANDO_MAX_MS } from "./envio.js";
import type { LogPonte } from "./log.js";
import {
  decidirSaude,
  desconexaoTerminal,
  naoLidasDoCliente,
  novoEstadoSaude,
  tipoDaMensagem,
  type EstadoSaude,
} from "./saude.js";
import { ehConversaDireta, normalizarTelefone } from "./telefone.js";

const { Client, LocalAuth, MessageMedia } = wwebjs;
type ClienteWhatsApp = InstanceType<typeof Client>;
// Os tipos de qrcode-terminal não têm export default; o require devolve o module.exports do CJS.
const qrcode = createRequire(import.meta.url)("qrcode-terminal") as typeof import("qrcode-terminal");

const PRONTO_TIMEOUT_MS = 90_000;
const ABERTURA_TIMEOUT_PADRAO_MS = 120_000;
const SAUDE_INTERVALO_MS = 5 * 60_000;
const BATIMENTO_INTERVALO_MS = 2 * 60_000;
// Commit fixo: o HTML roda com a sessão da loja, e a `main` de terceiros pode mudar. Versão nova do WhatsApp Web pede commit novo aqui.
const VERSOES_REMOTAS = "https://raw.githubusercontent.com/wppconnect-team/wa-version/a273a336e672c5b699d51e0857a713b8643c3b45/html/{version}.html";

export type EstadoConexao = "INICIANDO" | "QR" | "AUTENTICANDO" | "CONECTADO" | "RECONECTANDO" | "DESVINCULADO";

/** O que o painel de conexão do CRM mostra (GET /status do controle). */
export interface SituacaoConexao {
  estado: EstadoConexao;
  /** Texto do QR (o CRM desenha a imagem); só existe no estado QR. */
  qr: string | null;
  telefone: string | null;
  nome: string | null;
  conectadoEm: string | null;
  ultimoErro: string | null;
}

export interface OpcoesSessao {
  sessaoDir: string;
  /** Chrome a usar. Vazio = o Chrome que o puppeteer baixou (~/.cache/puppeteer). */
  chromePath?: string;
  parearTelefone?: string;
  versaoWeb?: string;
  /** Quanto esperar o WhatsApp Web abrir antes de relançar o Chrome (padrão: 2 min). PC lento precisa de mais. */
  aberturaTimeoutMs?: number;
  log: LogPonte;
}

function comPrazo<T>(promessa: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promessa,
    new Promise<T>((_, rejeitar) => setTimeout(() => rejeitar(new Error("prazo esgotado")), ms)),
  ]);
}

export class CanalWwebjs implements CanalWhatsApp {
  private cliente: ClienteWhatsApp | null = null;
  private aoMensagemHandler: (m: MensagemRecebida) => void = () => {};
  private aoProntoHandler: () => void = () => {};
  private readonly versoes: Array<string | undefined>;
  private readonly aberturaTimeoutMs: number;
  private indiceVersao = 0;
  private reconectando = false;
  private encerrando = false;
  private vigiasInstalados = false;
  private saude: EstadoSaude = novoEstadoSaude();
  private meuWid = "";
  private meuTelefone = "";
  private meuLid = "";
  private readonly telefonesPorLid = new Map<string, string>();
  private readonly digitandoAte = new Map<string, ReturnType<typeof setTimeout>>();
  private estado: EstadoConexao = "INICIANDO";
  private qrAtual: string | null = null;
  private meuNome: string | null = null;
  private conectadoEm: string | null = null;
  private ultimoErro: string | null = null;

  constructor(private readonly opcoes: OpcoesSessao) {
    this.aberturaTimeoutMs = opcoes.aberturaTimeoutMs ?? ABERTURA_TIMEOUT_PADRAO_MS;
    this.versoes = opcoes.versaoWeb ? [opcoes.versaoWeb, undefined] : [undefined];
  }

  aoMensagem(handler: (m: MensagemRecebida) => void): void {
    this.aoMensagemHandler = handler;
  }

  aoPronto(handler: () => void): void {
    this.aoProntoHandler = handler;
  }

  meuChatId(): string {
    return this.meuWid;
  }

  situacao(): SituacaoConexao {
    return {
      estado: this.estado,
      qr: this.estado === "QR" ? this.qrAtual : null,
      telefone: this.meuTelefone || null,
      nome: this.meuNome,
      conectadoEm: this.conectadoEm,
      ultimoErro: this.ultimoErro,
    };
  }

  /**
   * Desvincula o aparelho atual (logout apaga a sessão salva) e abre de novo para mostrar um QR novo.
   * É o "Conectar outro número" / "Gerar novo QR" do CRM.
   */
  async novaVinculacao(): Promise<void> {
    if (this.reconectando) return;
    this.reconectando = true;
    this.estado = "INICIANDO";
    this.qrAtual = null;
    this.ultimoErro = null;
    try {
      try {
        const antigo = this.cliente;
        this.cliente = null;
        if (antigo) {
          await comPrazo(antigo.logout(), 15_000).catch(() => {});
          await this.derrubar(antigo);
        }
        this.meuWid = this.meuTelefone = this.meuLid = "";
        this.meuNome = this.conectadoEm = null;
        this.saude = novoEstadoSaude();
      } finally {
        this.reconectando = false;
      }
      // Fora da trava, como em reconectar(): com ela presa o vigia da abertura desistia e o painel carregava para sempre.
      await this.lancar();
    } catch (err) {
      this.ultimoErro = String(err);
      this.opcoes.log({ type: "nova_vinculacao_falhou", erro: String(err) });
    }
  }

  /** Envio pedido pelo CRM. Devolve o id da mensagem (o eco que volta pela ponte tem o mesmo id). */
  async enviarTexto(telefone: string, texto: string): Promise<string> {
    const cliente = this.exigirCliente();
    // getNumberId resolve o nono dígito e diz se o número tem WhatsApp
    const numero = await cliente.getNumberId(telefone.replace(/\D/g, ""));
    if (!numero) throw new Error("Este número não tem WhatsApp.");
    const enviada = await cliente.sendMessage(numero._serialized, texto, { sendSeen: false });
    if (!enviada) throw new Error("O WhatsApp não confirmou o envio.");
    return enviada.id._serialized;
  }

  /** Conversa do número (a prévia pedida pelo CRM sai pelo Envio, que trabalha com o chatId). */
  async chatIdDoTelefone(telefone: string): Promise<string> {
    const numero = await this.exigirCliente().getNumberId(telefone.replace(/\D/g, ""));
    if (!numero) throw new Error("Este número não tem WhatsApp.");
    return numero._serialized;
  }

  /** Foto pedida pelo CRM (mockup do designer). Mesmo envio de imagem testado em 05/11, resolvendo o número como enviarTexto. */
  async enviarImagemParaTelefone(telefone: string, url: string, legenda: string): Promise<string> {
    const cliente = this.exigirCliente();
    const chatId = await this.chatIdDoTelefone(telefone);
    const midia = await MessageMedia.fromUrl(url, { unsafeMime: true });
    const enviada = await cliente.sendMessage(chatId, midia, { caption: legenda, sendSeen: false });
    if (!enviada) throw new Error("O WhatsApp não confirmou o envio.");
    return enviada.id._serialized;
  }

  async iniciar(): Promise<void> {
    try {
      await this.lancar();
    } catch (err) {
      // O vigia da abertura segue armado e relança em até 2 min: falhar na partida não pode matar a ponte.
      this.opcoes.log({ type: "abertura_falhou", erro: String(err) });
      console.warn(`WhatsApp não abriu (${String(err)}); nova tentativa em até ${this.aberturaTimeoutMs / 1000}s.`);
    }
    this.instalarVigias();
  }

  async enviar(chatId: string, texto: string): Promise<void> {
    // Sem sendSeen: false a biblioteca marca a conversa como lida a cada envio; e-mail no texto virava prévia de site.
    const enviada = await this.exigirCliente().sendMessage(chatId, texto, { sendSeen: false, linkPreview: false });
    // A biblioteca resolve vazio, sem lançar, quando não acha a conversa.
    if (!enviada) throw new Error(`WhatsApp não encontrou a conversa ${chatId}`);
  }

  async enviarImagem(chatId: string, url: string, legenda: string): Promise<void> {
    // Sonda de 05/11: assim o webp do CDN chega como foto, com a legenda inteira.
    const midia = await MessageMedia.fromUrl(url, { unsafeMime: true });
    const enviada = await this.exigirCliente().sendMessage(chatId, midia, { caption: legenda, sendSeen: false });
    if (!enviada) throw new Error(`WhatsApp não encontrou a conversa ${chatId}`);
  }

  /** Fecha o Chrome do puppeteer e para de reconectar. Sem isso o perfil da sessão fica travado. */
  async encerrar(): Promise<void> {
    this.encerrando = true;
    const cliente = this.cliente;
    this.cliente = null;
    if (cliente) await this.derrubar(cliente);
  }

  async digitando(chatId: string, duracaoMs = DIGITANDO_MAX_MS): Promise<void> {
    const chat = await this.exigirCliente().getChatById(chatId);
    await chat.sendStateTyping();
    // A biblioteca mantém o "digitando" por 25s se ninguém limpar.
    const anterior = this.digitandoAte.get(chatId);
    if (anterior) clearTimeout(anterior);
    this.digitandoAte.set(
      chatId,
      setTimeout(() => {
        this.digitandoAte.delete(chatId);
        void chat.clearState().catch(() => {});
      }, duracaoMs)
    );
  }

  async pararDigitando(chatId: string): Promise<void> {
    const timer = this.digitandoAte.get(chatId);
    if (timer) clearTimeout(timer);
    this.digitandoAte.delete(chatId);
    const chat = await this.exigirCliente().getChatById(chatId);
    await chat.clearState();
  }

  async marcarComoLida(chatId: string): Promise<void> {
    await this.exigirCliente().sendSeen(chatId);
  }

  async pendentes(): Promise<ConversaPendente[]> {
    const resultado: ConversaPendente[] = [];
    for (const chat of await this.exigirCliente().getChats()) {
      const chatId = chat.id._serialized;
      if (chat.isGroup || chat.unreadCount <= 0 || !ehConversaDireta(chatId)) continue;
      const recentes = await chat.fetchMessages({ limit: chat.unreadCount, fromMe: false });
      // Uma mensagem que não converte não pode derrubar a varredura das outras.
      const convertidas = await Promise.allSettled(naoLidasDoCliente(recentes, chat.unreadCount).map((m) => this.converter(m)));
      const mensagens: MensagemRecebida[] = [];
      for (const c of convertidas) {
        if (c.status === "fulfilled") mensagens.push(c.value);
        else this.opcoes.log({ type: "mensagem_nao_convertida", erro: String(c.reason) });
      }
      if (mensagens.length > 0) resultado.push({ chatId, mensagens });
    }
    return resultado;
  }

  private exigirCliente(): ClienteWhatsApp {
    if (!this.cliente) throw new Error("WhatsApp não está conectado");
    return this.cliente;
  }

  private async lancar(): Promise<void> {
    const versao = this.versoes[this.indiceVersao];
    const cliente = new Client({
      authStrategy: new LocalAuth({ dataPath: this.opcoes.sessaoDir, clientId: "presentes-especiais" }),
      // O padrão (30 s) estoura antes do vigia com o PC lento: o vigia decide quando relançar.
      authTimeoutMs: this.aberturaTimeoutMs,
      puppeteer: {
        headless: true,
        ...(this.opcoes.chromePath ? { executablePath: this.opcoes.chromePath } : {}),
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      },
      ...(versao
        ? { webVersion: versao, webVersionCache: { type: "remote" as const, remotePath: VERSOES_REMOTAS, strict: false } }
        : {}),
      ...(this.opcoes.parearTelefone
        ? { pairWithPhoneNumber: { phoneNumber: this.opcoes.parearTelefone, showNotification: true } }
        : {}),
    });
    this.cliente = cliente;
    let pronto = false;
    let vigiaPronto: ReturnType<typeof setTimeout> | undefined;
    // Página que trava ao abrir não mostra QR nem autentica: sem isto a ponte fica parada para sempre.
    let vigiaAbertura: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      if (this.cliente === cliente) void this.reconectar(`não abriu em ${this.aberturaTimeoutMs / 1000}s`);
    }, this.aberturaTimeoutMs);
    const abriu = () => {
      if (vigiaAbertura) clearTimeout(vigiaAbertura);
      vigiaAbertura = undefined;
    };

    cliente.on("qr", (qr) => {
      abriu();
      this.estado = "QR";
      this.qrAtual = qr;
      console.log("Escaneie o QR com o celular do chip (WhatsApp → Aparelhos conectados → Conectar aparelho):");
      qrcode.generate(qr, { small: true });
    });
    cliente.on("code", (codigo) => {
      abriu();
      console.log(`Código de pareamento: ${codigo} (WhatsApp → Aparelhos conectados → Conectar com número de telefone)`);
    });
    cliente.on("authenticated", () => {
      abriu();
      this.estado = "AUTENTICANDO";
      this.qrAtual = null;
      if (vigiaPronto) clearTimeout(vigiaPronto);
      vigiaPronto = setTimeout(() => {
        if (!pronto) void this.trocarVersao(cliente);
      }, PRONTO_TIMEOUT_MS);
    });
    cliente.on("ready", () => {
      pronto = true;
      abriu();
      if (vigiaPronto) clearTimeout(vigiaPronto);
      this.meuWid = cliente.info.wid._serialized;
      this.meuTelefone = normalizarTelefone(cliente.info.wid.user);
      this.meuNome = cliente.info.pushname || null;
      this.estado = "CONECTADO";
      this.qrAtual = null;
      this.conectadoEm = new Date().toISOString();
      this.ultimoErro = null;
      this.saude = novoEstadoSaude();
      console.log(`WhatsApp pronto (${this.meuTelefone}).`);
      void this.descobrirMeuLid(cliente);
      this.aoProntoHandler();
    });
    cliente.on("auth_failure", (mensagem) => {
      this.ultimoErro = `Falha de autenticação: ${mensagem}`;
      this.opcoes.log({ type: "auth_failure", mensagem });
    });
    cliente.on("message_create", (msg) => {
      // Cliente antigo que não morreu direito ecoaria o mesmo envio e viraria "atendente assumiu".
      if (this.cliente !== cliente || msg.type === "ciphertext") return;
      this.converter(msg)
        .then((m) => this.aoMensagemHandler(m))
        .catch((err) => this.opcoes.log({ type: "mensagem_nao_convertida", erro: String(err) }));
    });
    cliente.on("disconnected", (motivo) => void this.aoDesconectar(cliente, String(motivo)));

    try {
      await cliente.initialize();
    } catch (err) {
      // A reconexão derrubou o Chrome desta abertura no meio ("Navigating frame was detached"): a falha é do cliente velho.
      if (this.cliente !== cliente) {
        this.opcoes.log({ type: "abertura_substituida", erro: String(err) });
        return;
      }
      throw err;
    }
  }

  private async converter(msg: Message): Promise<MensagemRecebida> {
    // Sem id o lote vira 400 na API (#30: o WhatsApp Web trocou _serialized por $1).
    const id = msg.id?._serialized;
    if (!id) throw new Error(`mensagem sem id (tipo ${msg.type})`);
    const chatId = msg.fromMe ? msg.to : msg.from;
    const direta = ehConversaDireta(chatId, msg.author);
    const telefone = direta ? await this.resolverTelefone(chatId) : null;
    const tipo = tipoDaMensagem(msg.type);
    const recebida: MensagemRecebida = {
      id,
      chatId,
      telefone,
      deMim: msg.fromMe,
      paraMim:
        msg.fromMe &&
        ((telefone !== null && telefone === this.meuTelefone) || (this.meuLid !== "" && chatId === this.meuLid)),
      direta,
      tipo,
      texto: msg.body ?? "",
      timestamp: new Date((msg.timestamp || Math.floor(Date.now() / 1000)) * 1000).toISOString(),
    };
    const dados = (msg as unknown as { _data?: { size?: unknown; notifyName?: unknown } })._data;
    const tamanho = dados?.size;
    if (typeof tamanho === "number") recebida.bytesDeclarados = tamanho;
    // notifyName é o nome de perfil que veio junto da mensagem: não custa uma ida ao WhatsApp como getContact()
    if (!msg.fromMe && typeof dados?.notifyName === "string" && dados.notifyName.trim()) {
      recebida.nomeContato = dados.notifyName.trim();
    }
    if (tipo === "midia" || tipo === "audio") {
      recebida.baixarMidia = async () => {
        const midia = await msg.downloadMedia();
        if (!midia) return null;
        return { mime: midia.mimetype, base64: midia.data, ...(midia.filename ? { nome: midia.filename } : {}) };
      };
    }
    return recebida;
  }

  /** "Mensagem para mim" pode chegar como @lid do próprio número; guardar o lid evita depender da resolução. */
  private async descobrirMeuLid(cliente: ClienteWhatsApp): Promise<void> {
    try {
      const [par] = await cliente.getContactLidAndPhone([this.meuWid]);
      // Mapeamento que não devolve o próprio número faria o @lid de um cliente passar por "Mensagem para mim".
      if (par?.lid && par.pn && normalizarTelefone(par.pn.split("@")[0]) === this.meuTelefone) {
        this.meuLid = par.lid;
        this.telefonesPorLid.set(par.lid, this.meuTelefone);
      }
    } catch (err) {
      this.opcoes.log({ type: "meu_lid_desconhecido", erro: String(err) });
    }
  }

  private async resolverTelefone(chatId: string): Promise<string | null> {
    if (chatId.endsWith("@c.us")) return normalizarTelefone(chatId.split("@")[0]);
    const conhecido = this.telefonesPorLid.get(chatId);
    if (conhecido) return conhecido;
    try {
      const [par] = await this.exigirCliente().getContactLidAndPhone([chatId]);
      if (par?.pn) {
        const telefone = normalizarTelefone(par.pn.split("@")[0]);
        this.telefonesPorLid.set(chatId, telefone);
        return telefone;
      }
    } catch (err) {
      this.opcoes.log({ type: "lid_sem_telefone", erro: String(err) });
    }
    return null;
  }

  private instalarVigias(): void {
    if (this.vigiasInstalados) return;
    this.vigiasInstalados = true;
    setInterval(() => void this.verificarSaude(), SAUDE_INTERVALO_MS);
    setInterval(() => void this.batimento(), BATIMENTO_INTERVALO_MS);
  }

  private async verificarSaude(): Promise<void> {
    if (this.reconectando) return;
    const estado = this.cliente ? await comPrazo(this.cliente.getState(), 5_000).catch(() => null) : null;
    const decisao = decidirSaude(estado, this.saude);
    if (decisao === "desvinculado") {
      this.estado = "DESVINCULADO";
      console.error("🚨 WhatsApp DESVINCULADO. A ponte parou de tentar: suba de novo e escaneie o QR (ou use WHATSAPP_PAREAR_TELEFONE).");
    } else if (decisao === "reconectar") {
      await this.reconectar("verificação de saúde");
    }
  }

  private async batimento(): Promise<void> {
    const pagina = this.cliente?.pupPage;
    if (this.reconectando || !pagina) return;
    try {
      await comPrazo(pagina.evaluate(() => true), 10_000);
      this.saude.falhasBatimento = 0;
    } catch {
      this.saude.falhasBatimento += 1;
      this.opcoes.log({ type: "batimento_falhou", falhas: this.saude.falhasBatimento });
    }
  }

  recriarSessao(motivo: string): Promise<void> {
    return this.reconectar(motivo);
  }

  private async reconectar(motivo: string): Promise<void> {
    if (this.reconectando || this.encerrando || this.saude.desvinculado) return;
    this.reconectando = true;
    this.estado = "RECONECTANDO";
    console.warn(`Reconectando o WhatsApp (${motivo})…`);
    try {
      const antigo = this.cliente;
      this.cliente = null;
      try {
        // destroy(), nunca logout(): logout apaga a sessão e obriga a escanear o QR de novo.
        if (antigo) await this.derrubar(antigo);
      } finally {
        this.reconectando = false;
      }
      // Fora da trava: se esta abertura também pendurar, o vigia dela precisa poder relançar.
      await this.lancar();
    } catch (err) {
      this.opcoes.log({ type: "reconexao_falhou", erro: String(err) });
      console.error(`🚨 Reconexão do WhatsApp falhou (${String(err)}). A ponte está parada até reconectar; se repetir, reinicie o processo.`);
    }
  }

  /** O destroy() da biblioteca só fecha o Chrome com o CDP de pé; caído, o Chrome segue vivo segurando o perfil (#29). */
  private async derrubar(cliente: ClienteWhatsApp): Promise<void> {
    const processo = cliente.pupBrowser?.process();
    await comPrazo(cliente.destroy(), 10_000).catch((err) =>
      this.opcoes.log({ type: "destroy_falhou", erro: String(err) })
    );
    if (!processo || processo.exitCode !== null || processo.signalCode !== null) return;
    const saiu = new Promise<void>((resolve) => processo.once("exit", () => resolve()));
    try {
      // No Windows o kill lança EACCES se o Chrome estiver no meio da saída; sem o try a rejeição derrubava a ponte.
      processo.kill("SIGKILL");
    } catch (err) {
      this.opcoes.log({ type: "chrome_nao_morreu", erro: String(err) });
      return;
    }
    await comPrazo(saiu, 5_000).catch(() => this.opcoes.log({ type: "chrome_nao_morreu", pid: processo.pid }));
  }

  private async trocarVersao(cliente: ClienteWhatsApp): Promise<void> {
    if (this.cliente !== cliente) return;
    this.indiceVersao = (this.indiceVersao + 1) % this.versoes.length;
    await this.reconectar(`autenticou mas não ficou pronta em ${PRONTO_TIMEOUT_MS / 1000}s`);
  }

  private async aoDesconectar(cliente: ClienteWhatsApp, motivo: string): Promise<void> {
    if (this.encerrando) return;
    // A biblioteca emite o motivo e já começa a destruir o cliente: o getState() abaixo pode nem responder.
    if (desconexaoTerminal(motivo)) {
      this.saude.desvinculado = true;
      this.estado = "DESVINCULADO";
      this.ultimoErro = `Desconectado pelo celular (${motivo}). Gere um novo QR no CRM.`;
      if (this.cliente === cliente) this.cliente = null;
      await this.derrubar(cliente);
      console.error(`🚨 WhatsApp desconectado de vez (${motivo}). Suba de novo e escaneie o QR.`);
      return;
    }
    const estado = await comPrazo(cliente.getState(), 4_000).catch(() => null);
    if (estado === "CONNECTED") return;
    setTimeout(() => {
      if (this.cliente === cliente) void this.reconectar(`desconectado: ${motivo}`);
    }, 5_000);
  }
}
