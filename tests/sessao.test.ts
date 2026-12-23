import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { EventEmitter } from "events";

// whatsapp-web.js inteiro trocado por um cliente falso: nada de Chrome nem WhatsApp aqui.
const controle = vi.hoisted(() => ({
  clientes: [] as unknown[],
  chats: [] as unknown[],
  estado: "CONNECTED" as string | null,
  digitando: false,
  lidFalha: false,
  envioRetorna: { id: "enviada" } as unknown,
  proprioLidErrado: false,
  envios: [] as unknown[][],
  midias: [] as unknown[][],
  /** false simula o CDP caído: o destroy() da biblioteca volta sem fechar o Chrome (#29). */
  destroyFechaNavegador: true,
  inicializacaoFalha: false,
  inicializacaoFalhaNaPartida: false,
  /** true: o initialize() fica pendurado (página que não abre) e só rejeita quando o cliente é destruído. */
  inicializacaoPendura: false,
  chromesVivosAoLancar: [] as number[],
}));

vi.mock("whatsapp-web.js", async () => {
  const { EventEmitter } = await import("events");
  function processoFalso() {
    const p = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      signalCode: null as string | null,
      sinais: [] as string[],
      kill: (sinal: string) => {
        p.sinais.push(sinal);
        queueMicrotask(() => {
          p.signalCode = sinal;
          p.emit("exit");
        });
        return true;
      },
    });
    return p;
  }
  class ClienteFalso extends EventEmitter {
    info = { wid: { user: "5583900000000", _serialized: "5583900000000@c.us" } };
    pupPage = { evaluate: async () => true };
    destruido = false;
    processo = processoFalso();
    pupBrowser = { process: () => this.processo };
    constructor(public options: unknown) {
      super();
      const vivos = (controle.clientes as ClienteFalso[]).filter(
        (c) => c.processo.exitCode === null && c.processo.signalCode === null
      );
      controle.chromesVivosAoLancar.push(vivos.length);
      controle.clientes.push(this);
    }
    rejeitarAbertura?: (err: Error) => void;
    async initialize() {
      if (controle.inicializacaoPendura) {
        return new Promise<void>((_, rejeitar) => (this.rejeitarAbertura = rejeitar));
      }
      if (controle.inicializacaoFalhaNaPartida && controle.clientes.length === 1) throw new Error("TimeoutError: Waiting failed: 30000ms exceeded");
      if (controle.inicializacaoFalha && controle.clientes.length > 1) {
        throw new Error("The browser is already running for nunca-usado");
      }
    }
    async destroy() {
      this.destruido = true;
      this.rejeitarAbertura?.(new Error("Navigating frame was detached"));
      if (controle.destroyFechaNavegador) this.processo.exitCode = 0;
    }
    async logout() {}
    async getState() {
      return controle.estado;
    }
    async getChats() {
      return controle.chats;
    }
    async getContactLidAndPhone(ids: string[]) {
      if (controle.lidFalha) throw new Error("sem mapeamento");
      if (ids[0] === "5583900000000@c.us" && !controle.proprioLidErrado) {
        return [{ pn: "5583900000000@c.us", lid: "999000@lid" }];
      }
      return [{ pn: "558399990000@c.us", lid: "123@lid" }];
    }
    async sendMessage(...args: unknown[]) {
      controle.envios.push(args);
      return controle.envioRetorna;
    }
    async getChatById() {
      return {
        sendStateTyping: async () => {
          controle.digitando = true;
          setTimeout(() => (controle.digitando = false), 25_000);
        },
        clearState: async () => {
          controle.digitando = false;
          return true;
        },
      };
    }
  }
  return {
    default: {
      Client: ClienteFalso,
      LocalAuth: class {},
      MessageMedia: { fromUrl: async (...args: unknown[]) => (controle.midias.push(args), { midia: args[0] }) },
    },
  };
});

import { CanalWwebjs } from "../src/whatsapp/sessao.js";

const TEL = "5583999990000";

function clienteAtual(): EventEmitter & { destruido: boolean } {
  return controle.clientes.at(-1) as EventEmitter & { destruido: boolean };
}

function msg(id: string, extra: Record<string, unknown> = {}) {
  return {
    id: { _serialized: id },
    fromMe: false,
    from: `${TEL}@c.us`,
    to: "5583900000000@c.us",
    type: "chat",
    body: "oi",
    timestamp: 1791979200,
    ...extra,
  };
}

async function montar(log: (e: Record<string, unknown>) => void = () => {}): Promise<CanalWwebjs> {
  const canal = new CanalWwebjs({ sessaoDir: "nunca-usado", log });
  await canal.iniciar();
  clienteAtual().emit("ready");
  return canal;
}

describe("CanalWwebjs (biblioteca falsa)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    controle.clientes = [];
    controle.chats = [];
    controle.estado = "CONNECTED";
    controle.digitando = false;
    controle.lidFalha = false;
    controle.envioRetorna = { id: "enviada" };
    controle.proprioLidErrado = false;
    controle.envios = [];
    controle.midias = [];
    controle.destroyFechaNavegador = true;
    controle.inicializacaoFalha = false;
    controle.inicializacaoFalhaNaPartida = false;
    controle.inicializacaoPendura = false;
    controle.chromesVivosAoLancar = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("evento de um cliente que já foi substituído é ignorado", async () => {
    const canal = await montar();
    const recebidas: unknown[] = [];
    canal.aoMensagem((m) => recebidas.push(m));
    const antigo = clienteAtual();
    controle.estado = null;
    antigo.emit("disconnected", "NAVIGATION");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(controle.clientes).toHaveLength(2);
    antigo.emit("message_create", msg("eco-velho", { fromMe: true, from: "5583900000000@c.us", to: `${TEL}@c.us` }));
    await vi.advanceTimersByTimeAsync(0);
    expect(recebidas).toEqual([]);
  });

  it("foto: fromUrl com unsafeMime e sendMessage com caption, sem marcar como lida", async () => {
    const canal = await montar();
    await canal.enviarImagem(`${TEL}@c.us`, "https://cdn.brinde.me/x.webp", "*Caneca*");
    expect(controle.midias).toEqual([["https://cdn.brinde.me/x.webp", { unsafeMime: true }]]);
    expect(controle.envios.at(-1)).toEqual([`${TEL}@c.us`, { midia: "https://cdn.brinde.me/x.webp" }, { caption: "*Caneca*", sendSeen: false }]);
  });

  it("envio que a biblioteca devolve vazio (conversa não encontrada) vira erro", async () => {
    const canal = await montar();
    controle.envioRetorna = undefined;
    await expect(canal.enviar(`${TEL}@c.us`, "oi")).rejects.toThrow();
  });

  it("'Mensagem para mim' em @lid é reconhecida mesmo sem resolver o telefone", async () => {
    const canal = await montar();
    await vi.advanceTimersByTimeAsync(0);
    const recebidas: Array<{ paraMim: boolean }> = [];
    canal.aoMensagem((m) => recebidas.push(m));
    controle.lidFalha = true;
    clienteAtual().emit("message_create", msg("nota", { fromMe: true, from: "999000@lid", to: "999000@lid", body: "#ajuda" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(recebidas).toEqual([expect.objectContaining({ paraMim: true })]);
  });

  it("lid do próprio número só é aceito se o telefone devolvido for o do chip", async () => {
    controle.proprioLidErrado = true;
    const canal = await montar();
    await vi.advanceTimersByTimeAsync(0);
    const recebidas: Array<{ telefone: string | null; paraMim: boolean }> = [];
    canal.aoMensagem((m) => recebidas.push(m));
    clienteAtual().emit("message_create", msg("do-cliente", { from: "123@lid" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(recebidas).toEqual([expect.objectContaining({ telefone: TEL, paraMim: false })]);
  });

  it("sessão que não abre em 2 min (sem QR nem autenticação) é relançada", async () => {
    const canal = new CanalWwebjs({ sessaoDir: "nunca-usado", log: () => {} });
    await canal.iniciar();
    await vi.advanceTimersByTimeAsync(119_000);
    expect(controle.clientes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(controle.clientes).toHaveLength(2);
  });

  it("abertura pendurada: a reconexão não derruba a partida e relança de novo se a nova também pendurar", async () => {
    controle.inicializacaoPendura = true;
    const eventos: Record<string, unknown>[] = [];
    const canal = new CanalWwebjs({ sessaoDir: "nunca-usado", log: (e) => eventos.push(e) });
    const partida = canal.iniciar();
    await vi.advanceTimersByTimeAsync(121_000);
    await expect(partida).resolves.toBeUndefined();
    expect(controle.clientes).toHaveLength(2);
    expect(eventos.some((e) => e.type === "abertura_substituida")).toBe(true);
    await vi.advanceTimersByTimeAsync(121_000);
    expect(controle.clientes).toHaveLength(3);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("abertura que falha na partida não derruba a ponte: o vigia relança", async () => {
    controle.inicializacaoFalhaNaPartida = true;
    const eventos: Record<string, unknown>[] = [];
    const canal = new CanalWwebjs({ sessaoDir: "nunca-usado", log: (e) => eventos.push(e) });
    await expect(canal.iniciar()).resolves.toBeUndefined();
    expect(eventos.some((e) => e.type === "abertura_falhou")).toBe(true);
    await vi.advanceTimersByTimeAsync(121_000);
    expect(controle.clientes).toHaveLength(2);
  });

  it("gerar novo QR: se a abertura nova pendura, o vigia relança em vez de ficar carregando para sempre", async () => {
    const canal = await montar();
    controle.inicializacaoPendura = true;
    const pedido = canal.novaVinculacao();
    await vi.advanceTimersByTimeAsync(0);
    expect(controle.clientes).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(121_000);
    await expect(pedido).resolves.toBeUndefined();
    expect(controle.clientes).toHaveLength(3);
    clienteAtual().emit("qr", "qr-novo");
    expect(canal.situacao()).toMatchObject({ estado: "QR", qr: "qr-novo" });
  });

  it("prazo de abertura configurável: PC lento ganha mais tempo antes de relançar", async () => {
    const canal = new CanalWwebjs({ sessaoDir: "nunca-usado", aberturaTimeoutMs: 300_000, log: () => {} });
    await canal.iniciar();
    expect((controle.clientes[0] as { options: unknown }).options).toMatchObject({ authTimeoutMs: 300_000 });
    await vi.advanceTimersByTimeAsync(299_000);
    expect(controle.clientes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(controle.clientes).toHaveLength(2);
  });

  it("com o QR na tela esperando o celular, não relança", async () => {
    const canal = new CanalWwebjs({ sessaoDir: "nunca-usado", log: () => {} });
    await canal.iniciar();
    clienteAtual().emit("qr", "qr-de-teste");
    await vi.advanceTimersByTimeAsync(300_000);
    expect(controle.clientes).toHaveLength(1);
  });

  it("digitando pelo tempo pedido; pararDigitando limpa na hora", async () => {
    const canal = await montar();
    await canal.digitando(`${TEL}@c.us`, 20_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(controle.digitando).toBe(true);
    await canal.pararDigitando(`${TEL}@c.us`);
    expect(controle.digitando).toBe(false);
  });

  it("vídeo vem como não suportado e documento traz o tamanho declarado", async () => {
    const canal = await montar();
    const recebidas: Array<Record<string, unknown>> = [];
    canal.aoMensagem((m) => recebidas.push(m as unknown as Record<string, unknown>));
    clienteAtual().emit("message_create", msg("v1", { type: "video" }));
    clienteAtual().emit("message_create", msg("d1", { type: "document", _data: { size: 50_000_000 } }));
    await vi.advanceTimersByTimeAsync(0);
    expect(recebidas[0]).toMatchObject({ id: "v1", tipo: "nao_suportada" });
    expect(recebidas[0].baixarMidia).toBeUndefined();
    expect(recebidas[1]).toMatchObject({ id: "d1", tipo: "midia", bytesDeclarados: 50_000_000 });
  });

  it("áudio (ptt) vem com baixarMidia: sem ele a ponte não transcreve nem manda ao CRM", async () => {
    const canal = await montar();
    const recebidas: Array<Record<string, unknown>> = [];
    canal.aoMensagem((m) => recebidas.push(m as unknown as Record<string, unknown>));
    const downloadMedia = async () => ({ mimetype: "audio/ogg; codecs=opus", data: "T2dnUw==" });
    clienteAtual().emit("message_create", msg("p1", { type: "ptt", body: "", downloadMedia }));
    await vi.advanceTimersByTimeAsync(0);
    expect(recebidas[0]).toMatchObject({ id: "p1", tipo: "audio" });
    const baixar = recebidas[0].baixarMidia as () => Promise<unknown>;
    expect(await baixar()).toEqual({ mime: "audio/ogg; codecs=opus", base64: "T2dnUw==" });
  });

  it("escuta só message_create; chat da própria vem de to, da recebida de from; @lid resolvido", async () => {
    const canal = await montar();
    const recebidas: unknown[] = [];
    canal.aoMensagem((m) => recebidas.push(m));
    const c = clienteAtual();
    expect(c.listenerCount("message")).toBe(0);
    expect(c.listenerCount("message_create")).toBe(1);
    c.emit("message_create", msg("recebida"));
    c.emit("message_create", msg("enviada", { fromMe: true, from: "5583900000000@c.us", to: `${TEL}@c.us` }));
    c.emit("message_create", msg("lid", { from: "123@lid" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(recebidas).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "recebida", chatId: `${TEL}@c.us`, telefone: TEL, deMim: false }),
        expect.objectContaining({ id: "enviada", chatId: `${TEL}@c.us`, telefone: TEL, deMim: true }),
        expect.objectContaining({ id: "lid", telefone: TEL }),
      ])
    );
    controle.lidFalha = true;
    c.emit("message_create", msg("lid-falhou", { from: "999@lid" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(recebidas.at(-1)).toMatchObject({ telefone: null });
  });

  it("mensagem ainda cifrada no evento ao vivo é ignorada (volta decifrada)", async () => {
    const canal = await montar();
    const recebidas: unknown[] = [];
    canal.aoMensagem((m) => recebidas.push(m));
    clienteAtual().emit("message_create", msg("cifrada", { type: "ciphertext" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(recebidas).toEqual([]);
  });

  it("[F12] varredura recupera todas as 120 não lidas, pedindo só as do cliente", async () => {
    const canal = await montar();
    const mensagens = Array.from({ length: 120 }, (_, i) => msg(`m${i}`));
    const pedidos: unknown[] = [];
    controle.chats = [
      {
        id: { _serialized: `${TEL}@c.us` },
        isGroup: false,
        unreadCount: 120,
        fetchMessages: async (opcoes: { limit: number; fromMe?: boolean }) => {
          pedidos.push(opcoes);
          return mensagens.slice(-opcoes.limit);
        },
      },
    ];
    const pendentes = await canal.pendentes();
    expect(pendentes[0].mensagens).toHaveLength(120);
    expect(pedidos).toEqual([{ limit: 120, fromMe: false }]);
  });

  it("envio sem marcar como lida e sem prévia de link (e-mail virava prévia de site)", async () => {
    const canal = await montar();
    await canal.enviar(`${TEL}@c.us`, "seu e-mail é teste@empresa.com");
    expect(controle.envios).toEqual([[`${TEL}@c.us`, "seu e-mail é teste@empresa.com", { sendSeen: false, linkPreview: false }]]);
  });

  it("[#30] mensagem sem id ao vivo não é entregue e vai para o log com o tipo", async () => {
    const eventos: Record<string, unknown>[] = [];
    const canal = await montar((e) => eventos.push(e));
    const recebidas: unknown[] = [];
    canal.aoMensagem((m) => recebidas.push(m));
    clienteAtual().emit("message_create", msg("x", { id: {} }));
    await vi.advanceTimersByTimeAsync(0);
    expect(recebidas).toHaveLength(0);
    expect(eventos).toContainEqual({ type: "mensagem_nao_convertida", erro: "Error: mensagem sem id (tipo chat)" });
  });

  it("[#30] varredura descarta a mensagem sem id e entrega as outras", async () => {
    const eventos: Record<string, unknown>[] = [];
    const canal = await montar((e) => eventos.push(e));
    controle.chats = [
      {
        id: { _serialized: `${TEL}@c.us` },
        isGroup: false,
        unreadCount: 2,
        fetchMessages: async () => [msg("sem", { id: {} }), msg("boa")],
      },
    ];
    const pendentes = await canal.pendentes();
    expect(pendentes[0].mensagens.map((m) => m.id)).toEqual(["boa"]);
    expect(eventos).toContainEqual({ type: "mensagem_nao_convertida", erro: "Error: mensagem sem id (tipo chat)" });
  });

  it("[F13] desconectado com UNPAIRED e getState indisponível: não relança nem gera QR", async () => {
    await montar();
    controle.estado = null;
    const antigo = clienteAtual();
    antigo.emit("disconnected", "UNPAIRED");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(controle.clientes).toHaveLength(1);
    expect(antigo.destruido).toBe(true);
  });

  it("[F13b] desconectado com LOGOUT também é terminal", async () => {
    await montar();
    clienteAtual().emit("disconnected", "LOGOUT");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(controle.clientes).toHaveLength(1);
  });

  it("queda comum (NAVIGATION) reconecta com cliente novo", async () => {
    await montar();
    controle.estado = null;
    clienteAtual().emit("disconnected", "NAVIGATION");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(controle.clientes).toHaveLength(2);
  });

  it("[#29] Chrome que sobrevive ao destroy() é morto antes de lançar o cliente novo", async () => {
    await montar();
    controle.estado = null;
    controle.destroyFechaNavegador = false;
    const antigo = clienteAtual() as unknown as { processo: { sinais: string[] } };
    clienteAtual().emit("disconnected", "NAVIGATION");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(antigo.processo.sinais).toEqual(["SIGKILL"]);
    expect(controle.clientes).toHaveLength(2);
    expect(controle.chromesVivosAoLancar.at(-1)).toBe(0);
  });

  it("[#29] kill que lança (Windows: EACCES no meio da saída) não derruba a reconexão", async () => {
    const eventos: Record<string, unknown>[] = [];
    await montar((e) => eventos.push(e));
    controle.estado = null;
    controle.destroyFechaNavegador = false;
    const antigo = clienteAtual() as unknown as { processo: { kill: () => boolean } };
    antigo.processo.kill = () => {
      throw new Error("kill EACCES");
    };
    clienteAtual().emit("disconnected", "NAVIGATION");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(controle.clientes).toHaveLength(2);
    expect(eventos).toContainEqual({ type: "chrome_nao_morreu", erro: "Error: kill EACCES" });
  });

  it("[#29] nova vinculação do CRM também mata o Chrome que sobrevive ao destroy()", async () => {
    const canal = await montar();
    controle.destroyFechaNavegador = false;
    const antigo = clienteAtual() as unknown as { processo: { sinais: string[] } };
    await canal.novaVinculacao();
    expect(antigo.processo.sinais).toEqual(["SIGKILL"]);
    expect(controle.clientes).toHaveLength(2);
    expect(controle.chromesVivosAoLancar.at(-1)).toBe(0);
  });

  it("[#29] Chrome que o destroy() fechou não leva SIGKILL", async () => {
    await montar();
    controle.estado = null;
    const antigo = clienteAtual() as unknown as { processo: { sinais: string[] } };
    clienteAtual().emit("disconnected", "NAVIGATION");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(antigo.processo.sinais).toEqual([]);
    expect(controle.clientes).toHaveLength(2);
  });

  it("[#29] reconexão que falha avisa no terminal e no log", async () => {
    const eventos: Record<string, unknown>[] = [];
    await montar((e) => eventos.push(e));
    controle.estado = null;
    controle.inicializacaoFalha = true;
    clienteAtual().emit("disconnected", "NAVIGATION");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(eventos.some((e) => e.type === "reconexao_falhou")).toBe(true);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("🚨 Reconexão do WhatsApp falhou"));
  });

  it("[F15] digitando acaba em até 4s", async () => {
    const canal = await montar();
    await canal.digitando(`${TEL}@c.us`);
    await vi.advanceTimersByTimeAsync(4_001);
    expect(controle.digitando).toBe(false);
  });

  it("encerrar destrói o cliente e impede reconexão", async () => {
    const canal = await montar();
    const c = clienteAtual();
    await canal.encerrar();
    expect(c.destruido).toBe(true);
    controle.estado = null;
    c.emit("disconnected", "NAVIGATION");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(controle.clientes).toHaveLength(1);
  });
});
