import "dotenv/config";
import { config } from "../config.js";
import { MSG_SUSPENSO } from "../operacao/verificacaoAmbiente.js";
import { exigirAmbiente } from "../operacao/exigirAmbiente.js";
import { PgConversas } from "../conversas/armazem.js";
import { lerEstadoSistema, ligarEstadoSistema } from "../controle/estadoSistema.js";
import { abrirBanco, logarErroBanco } from "../db/banco.js";
import { criarClienteHttp } from "./agenteHttp.js";
import { iniciarControle, pedidoDaConversa } from "./controle.js";
import { ObservadorCrm } from "./crm.js";
import { PgEstadoPonte } from "./estadoPonte.js";
import { criarLogPonte } from "./log.js";
import { PgModoLia, configLiaPadrao } from "./modoLia.js";
import { Ponte } from "./ponte.js";
import { CanalWwebjs } from "./sessao.js";
import OpenAI from "openai";
import { transcritorOpenAI, type ClienteTranscricao } from "./transcricao.js";

async function main(): Promise<void> {
  exigirAmbiente("ponte");
  const banco = await abrirBanco();
  await ligarEstadoSistema(banco);
  if (lerEstadoSistema().suspenso) console.warn(`! estado-sistema: ${MSG_SUSPENSO}`);
  const w = config.whatsapp;
  const log = criarLogPonte();
  const crmLigado = Boolean(config.crm.url && config.crm.segredo.length >= 16);
  const canal = new CanalWwebjs({
    sessaoDir: w.sessaoDir,
    log,
    aberturaTimeoutMs: w.aberturaTimeoutMs,
    ...(w.chromePath ? { chromePath: w.chromePath } : {}),
    ...(w.parearTelefone ? { parearTelefone: w.parearTelefone } : {}),
    ...(w.versaoWeb ? { versaoWeb: w.versaoWeb } : {}),
  });
  const armazem = new PgEstadoPonte(banco, log);
  const estadoInicial = await armazem.carregar();
  const transcritor = config.openaiApiKey
    ? transcritorOpenAI(
        new OpenAI({ apiKey: config.openaiApiKey, timeout: 60_000, maxRetries: 0 }) as unknown as ClienteTranscricao,
        process.env.TRANSCRICAO_MODELO || "whisper-1",
        log
      )
    : undefined;
  if (!transcritor) log({ type: "transcricao_desligada", motivo: "OPENAI_API_KEY ausente: todo áudio com a IA vira pedido de texto" });
  const ponte = new Ponte(
    canal,
    criarClienteHttp(config.agente.url, w.agenteTimeoutMs, config.agente.segredo),
    {
      artesDir: w.artesDir,
      liberados: w.liberados,
      lote: { silencioMs: w.loteSilencioMs, maxMs: w.loteMaxMs, maxMensagens: w.loteMaxMensagens },
      avisoInstabilidadeMs: w.avisoInstabilidadeMin * 60_000,
      enviosPorMinuto: w.enviosPorMinuto,
      armazem,
      estadoInicial,
      ...(transcritor ? { transcritor } : {}),
      ...(crmLigado ? { observador: new ObservadorCrm(config.crm.url, config.crm.segredo, (t) => new PgConversas(banco).ler(t), log) } : {}),
    },
    log
  );
  const lia = new PgModoLia(banco, configLiaPadrao(w.liberados));
  const modo = await lia.ler();
  ponte.definirModoLia(modo);
  ponte.iniciar(w.varreduraMs);
  if (crmLigado) {
    const conversas = new PgConversas(banco);
    iniciarControle({
      porta: config.crm.controlePorta,
      segredo: config.crm.segredo,
      canal,
      ponte,
      lia,
      log,
      lerPedido: async (t) => pedidoDaConversa(await conversas.ler(t)),
    });
    console.log(`Mensagens indo para o CRM em ${config.crm.url}`);
  } else {
    console.log("CRM não configurado (CRM_URL e CRM_INTEGRATION_SECRET no .env): sem painel web, QR só aqui no terminal.");
  }
  if (modo.modo === "teste") console.log(`Lia em modo teste: respondendo só a ${modo.numerosTeste.join(", ")}`);
  else if (modo.modo === "desligada") console.log("Lia desligada: as mensagens chegam ao CRM, mas ninguém é respondido pela IA.");
  const sair = () => {
    void ponte
      .salvarAgora()
      .finally(() => canal.encerrar())
      .finally(() => banco.fechar())
      .finally(() => process.exit(0));
  };
  process.once("SIGINT", sair);
  process.once("SIGTERM", sair);
  await canal.iniciar();
}

main().catch((err) => {
  console.error("Falha:", logarErroBanco(err));
  process.exit(1);
});
