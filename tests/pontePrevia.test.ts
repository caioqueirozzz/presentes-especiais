import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Ponte } from "../src/whatsapp/ponte.js";
import { eventoSchema } from "../src/contrato/esquemas.js";
import { AgenteDefinitivo } from "../src/api/agenteDefinitivo.js";
import { AgenteDireto } from "../src/duble/direto.js";
import { MemoriaConversas } from "../src/conversas/armazem.js";
import { RepositorioConversas } from "../src/conversas/repositorio.js";
import { ConversaDesconhecidaError } from "../src/contrato/agente.js";
import { MockBrindeMeClient } from "../src/integrations/brindeme/mockClient.js";
import { WhatsAppFalso } from "./helpers/whatsappFalso.js";
import { AgenteFalso } from "./helpers/agenteFalso.js";
import { ScriptedLLM } from "./helpers/llmRoteirizado.js";

const CLIENTE = "5583999990000@c.us";
const TEL = "5583999990000";
const NOTA = '[Prévia enviada ao cliente: Camisa Dray Fit, versão 1. Legenda: "Prévia ilustrativa"]';
const FOTO = { imagem_url: "http://127.0.0.1:3200/api/design/arquivo?chave=x", legenda: "Prévia ilustrativa da sua logo" };

function montar() {
  const canal = new WhatsAppFalso();
  const agente = new AgenteFalso();
  const ponte = new Ponte(canal, agente, {
    artesDir: mkdtempSync(join(tmpdir(), "artes-")),
    liberados: [],
    lote: { silencioMs: 5_000, maxMs: 30_000, maxMensagens: 10 },
    avisoInstabilidadeMs: 600_000,
    enviosPorMinuto: 20,
  });
  canal.aoMensagem((m) => void ponte.receber(m));
  return { canal, agente, ponte };
}

describe("contrato: evento previa_enviada", () => {
  it("aceita previa_enviada e recusa texto com 501 caracteres", () => {
    expect(eventoSchema.parse({ tipo: "previa_enviada", telefone: TEL, texto: NOTA })).toEqual({ tipo: "previa_enviada", telefone: TEL, texto: NOTA });
    expect(() => eventoSchema.parse({ tipo: "previa_enviada", telefone: TEL, texto: "x".repeat(501) })).toThrow();
  });
});

describe("agente: previa_enviada", () => {
  function montarAgente() {
    const armazem = new MemoriaConversas();
    const repo = new RepositorioConversas(armazem);
    const agente = new AgenteDefinitivo({ repo, llm: new ScriptedLLM(), client: new MockBrindeMeClient(), tetoMs: 90_000, respostasPorHora: 30 });
    return { agente, repo };
  }

  it("grava no histórico sem mudar o modo", async () => {
    const { agente, repo } = montarAgente();
    const c = await repo.carregar(TEL);
    c.estado.historico.push({ role: "user", content: "oi", timestamp: new Date().toISOString() });
    await repo.salvar(c);
    expect(await agente.processarEvento({ tipo: "previa_enviada", telefone: TEL, texto: NOTA })).toEqual({ modo: "ia" });
    const depois = await repo.carregar(TEL);
    expect(depois.estado.historico.at(-1)).toMatchObject({ role: "assistant", content: NOTA });
    expect(depois.estado.modo).toBe("ia");
  });

  it("em modo humano continua humano", async () => {
    const { agente } = montarAgente();
    await agente.processarEvento({ tipo: "mensagem_atendente", telefone: TEL, id: "a1", texto: "assumi", timestamp: "2026-12-02T12:00:00.000Z" });
    expect(await agente.processarEvento({ tipo: "previa_enviada", telefone: TEL, texto: NOTA })).toEqual({ modo: "humano" });
  });

  it("conversa desconhecida dá ConversaDesconhecidaError", async () => {
    const { agente } = montarAgente();
    await expect(agente.processarEvento({ tipo: "previa_enviada", telefone: TEL, texto: NOTA })).rejects.toBeInstanceOf(ConversaDesconhecidaError);
  });

  it("dublê direto: grava no histórico sem mudar o modo; desconhecida dá erro", async () => {
    const direto = new AgenteDireto(new ScriptedLLM(), new MockBrindeMeClient());
    await expect(direto.processarEvento({ tipo: "previa_enviada", telefone: TEL, texto: NOTA })).rejects.toBeInstanceOf(ConversaDesconhecidaError);
    await direto.processarEvento({ tipo: "mensagem_atendente", telefone: TEL, id: "a", texto: "x", timestamp: "2026-12-02T12:00:00.000Z" });
    await direto.processarEvento({ tipo: "devolver", telefone: TEL });
    expect(await direto.processarEvento({ tipo: "previa_enviada", telefone: TEL, texto: NOTA })).toEqual({ modo: "ia" });
  });
});

describe("Ponte.enviarComoLia", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("registra a saída como da Lia: o eco não pausa a IA, e o evento leva a nota", async () => {
    const { canal, agente, ponte } = montar();
    const r = ponte.enviarComoLia(TEL, CLIENTE, FOTO, NOTA);
    await vi.runAllTimersAsync();
    expect(await r).toBe("enviada");
    expect(canal.imagens).toEqual([{ chatId: CLIENTE, url: FOTO.imagem_url, legenda: FOTO.legenda }]);
    expect(agente.eventos).toEqual([{ tipo: "previa_enviada", telefone: TEL, texto: NOTA }]);
    // O eco da foto não virou atendente: a próxima mensagem do cliente vai ao agente
    await ponte.receber(canal.mensagem({ chatId: CLIENTE, texto: "ficou ótima" }));
    await vi.runAllTimersAsync();
    expect(agente.lotes.map((l) => l.mensagens[0].texto)).toEqual(["ficou ótima"]);
  });

  it("texto sem foto sai como texto", async () => {
    const { canal, ponte } = montar();
    const r = ponte.enviarComoLia(TEL, CLIENTE, "Não consegui montar a prévia agora.", NOTA);
    await vi.runAllTimersAsync();
    expect(await r).toBe("enviada");
    expect(canal.enviadas).toEqual([{ chatId: CLIENTE, texto: "Não consegui montar a prévia agora." }]);
  });

  it("com atendente devolve 'atendente' e não envia", async () => {
    const { canal, agente, ponte } = montar();
    await ponte.receber(canal.mensagem({ chatId: CLIENTE, texto: "assumi", deMim: true }));
    await vi.runAllTimersAsync();
    expect(await ponte.enviarComoLia(TEL, CLIENTE, FOTO, NOTA)).toBe("atendente");
    expect(canal.imagens).toEqual([]);
    expect(agente.eventos.map((e) => e.tipo)).toEqual(["mensagem_atendente"]);
  });

  it("foto que falha não vira texto: devolve 'falhou', sem legenda solta e sem evento", async () => {
    const { canal, agente, ponte } = montar();
    canal.falharImagem.set(FOTO.imagem_url, 5);
    const r = ponte.enviarComoLia(TEL, CLIENTE, FOTO, NOTA);
    await vi.runAllTimersAsync();
    expect(await r).toBe("falhou");
    expect(canal.enviadas).toEqual([]);
    expect(agente.eventos).toEqual([]);
  });

  it("evento que falha não desfaz o envio", async () => {
    const { canal, agente, ponte } = montar();
    agente.eventosFalham = true;
    const r = ponte.enviarComoLia(TEL, CLIENTE, FOTO, NOTA);
    await vi.runAllTimersAsync();
    expect(await r).toBe("enviada");
    expect(canal.imagens).toHaveLength(1);
  });
});
