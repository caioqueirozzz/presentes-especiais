import { createServer, type IncomingMessage, type Server, type ServerResponse } from "http";
import { realpathSync } from "fs";
import { isAbsolute, relative, resolve } from "path";
import { ZodError } from "zod";
import { esquecerSchema, eventoSchema, pedidoMensagensSchema } from "./esquemas.js";
import { CABECALHO_AGENTE, segredoConfere } from "./segredo.js";
import { ConversaDesconhecidaError, TurnoEmAndamentoError, type Agente } from "./agente.js";

const LIMITE_CORPO_BYTES = 1_000_000;

class CorpoInvalidoError extends Error {}

function lerCorpo(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const partes: Buffer[] = [];
    let tamanho = 0;
    req.on("data", (parte: Buffer) => {
      tamanho += parte.length;
      if (tamanho > LIMITE_CORPO_BYTES) {
        reject(new CorpoInvalidoError("corpo maior que 1 MB"));
        req.destroy();
        return;
      }
      partes.push(parte);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(partes).toString("utf-8")));
      } catch {
        reject(new CorpoInvalidoError("JSON inválido"));
      }
    });
    req.on("error", reject);
  });
}

function responder(res: ServerResponse, status: number, corpo: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(corpo));
}

/** Caminho sem links; arquivo que não existe mais (retenção) fica com o caminho como veio. */
function caminhoReal(caminho: string): string {
  try {
    return realpathSync.native(caminho);
  } catch {
    return resolve(caminho);
  }
}

function dentroDe(pasta: string, caminho: string): boolean {
  const r = relative(caminhoReal(pasta), caminhoReal(caminho));
  return r !== "" && !/^\.\.(?:[\\/]|$)/.test(r) && !isAbsolute(r);
}

export interface OpcoesServidor {
  /** Vazio só em desenvolvimento (verificar:env barra em produção): aí as rotas ficam sem autenticação. */
  segredo?: string;
  /** Com a pasta definida, arquivo de fora dela é recusado: o caminho vem no pedido e o agente o lê e envia ao CRM. */
  artesDir?: string;
}

export function criarServidorAgente(
  agente: Agente,
  log: (evento: Record<string, unknown>) => void = () => {},
  { segredo = "", artesDir }: OpcoesServidor = {}
): Server {
  return createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/api/health") {
        responder(res, 200, { ok: true });
        return;
      }
      if (segredo && !segredoConfere(req.headers[CABECALHO_AGENTE], segredo)) {
        responder(res, 401, { status: "nao_autorizado" });
        return;
      }
      if (req.method === "POST" && req.url === "/api/mensagens") {
        const pedido = pedidoMensagensSchema.parse(await lerCorpo(req));
        if (artesDir && pedido.mensagens.some((m) => m.arquivo && !dentroDe(artesDir, m.arquivo.caminho))) {
          throw new CorpoInvalidoError("arquivo fora da pasta de artes");
        }
        responder(res, 200, await agente.processarLote(pedido));
        return;
      }
      if (req.method === "POST" && req.url === "/api/eventos") {
        const evento = eventoSchema.parse(await lerCorpo(req));
        responder(res, 200, await agente.processarEvento(evento));
        return;
      }
      if (req.method === "POST" && req.url === "/api/esquecer") {
        const { telefone } = esquecerSchema.parse(await lerCorpo(req));
        await agente.esquecer?.(telefone);
        responder(res, 200, { ok: true });
        return;
      }
      responder(res, 404, { status: "nao_encontrado" });
    } catch (err) {
      if (err instanceof TurnoEmAndamentoError) {
        responder(res, 409, { status: "em_andamento" });
      } else if (err instanceof ConversaDesconhecidaError) {
        responder(res, 404, { status: "conversa_desconhecida" });
      } else if (err instanceof ZodError || err instanceof CorpoInvalidoError) {
        responder(res, 400, { status: "invalido", erro: err.message.slice(0, 500) });
      } else {
        log({ type: "erro_agente", erro: String(err) });
        responder(res, 503, { status: "falha_temporaria" });
      }
    }
  });
}
