import sharp from "sharp";
import { one, transaction } from "@/lib/db";
import { armazem, urlAbsoluta } from "@/lib/arquivos";
import { abrirOuAnexar } from "@/lib/design";
import { notify } from "@/lib/leads";
import { fotoPermitida } from "@/lib/previas";
import { callPonte } from "@/lib/whatsapp";
import { FalhaIa } from "./ficha";

/*
 * Worker da prévia automática (spec de 02/12, §6): gera a logo aplicada no produto com o modelo de imagem e
 * manda ao cliente pela ponte, como se fosse a Lia. Roda no mesmo laço do worker do design (scripts/designWorker.ts).
 */

type Resultado = "enviada" | "retida" | "nova_tentativa" | "falhou" | "descartado";
type Deps = { fetchFn?: typeof fetch };

const ESPERA_SEGUNDOS = [30, 120]; // depois da 1ª e da 2ª falha
const MAX_TENTATIVAS = 3;
// US$ por milhão de tokens (página de preços da OpenAI, conferida em 02/12)
const PRECO = { textoEntrada: 5, imagemEntrada: 8, imagemSaida: 30 };
// A mensagem gravada no CRM mostra a foto por esse link; 7 dias é o máximo de URL assinada no R2
export const URL_TEMPORARIA_S = 7 * 24 * 3600;
// Na ponte, a foto tem 30 s, mais o digitando, a fila de envios e o recuo: 20 s (padrão do callPonte) não bastam
const PRAZO_PONTE_MS = 90_000;
// Enquanto uma rodada processa, a prévia não volta à fila (restart ou 2º worker não gera de novo)
const RESERVA_SEGUNDOS = 300;

/** A mesma chave do agente (PREVIA_AJUSTE), repetida no crm/.env: sem ela a Lia não gera prévia nova, e a mudança vai ao designer. */
const CONVITE_AJUSTE = "Quer mudar alguma coisa? É só me dizer.";
const CONVITE_DESIGN = "Se quiser mudar alguma coisa, me diga que eu passo para a nossa equipe de design.";
const ajusteLigado = () => process.env.PREVIA_AJUSTE === "1";

export const LEGENDA_PREVIA = (produtoNome: string, versao: number, cor?: string | null) => {
  const produto = cor ? `${produtoNome} na cor ${cor}` : produtoNome;
  return `${versao > 1 ? `Nova prévia (versão ${versao})` : "Prévia"} da sua logo no produto ${produto}. A imagem é meramente ilustrativa: a arte final é conferida pela nossa equipe de design antes da produção e pode ter ajustes, inclusive na posição da personalização. ${ajusteLigado() ? CONVITE_AJUSTE : CONVITE_DESIGN}`;
};
const MAX_NOTA = 500;
/** O que entra no histórico da Lia. Nome de produto comprido encurta a legenda, nunca o fecho: sem o "]" o marcador vira texto solto. */
export function notaDaPrevia(pv: { produto_nome: string; produto_cor?: string | null; versao: number }, legenda: string): string {
  const inicio = `[Prévia enviada ao cliente: ${pv.produto_nome.slice(0, 200)}${pv.produto_cor ? ` (${pv.produto_cor})` : ""}, versão ${pv.versao}. Legenda: "`;
  const espaco = MAX_NOTA - inicio.length - 2;
  return `${inicio}${legenda.length > espaco ? `${legenda.slice(0, Math.max(0, espaco - 1))}…` : legenda}"]`;
}
export const AVISO_FALHA_PREVIA = "Não consegui montar a prévia agora. Passei sua logo para a nossa equipe de design, que te manda por aqui.";
const NOTA_FALHA = "[Não foi possível gerar a prévia; o caso foi para a equipe de design]";

export function montarPrompt(p: { produtoNome: string; posicao?: string | null; cor?: string | null; instrucao?: string | null }): string {
  if (p.instrucao) return promptDeRevisao({ ...p, instrucao: p.instrucao });
  const posicao = p.posicao ? p.posicao : "na posição mais comum para esse tipo de produto (centro do peito em camisas, na lateral em canecas e copos)";
  return [
    `Mockup de produto para um cliente. Primeira imagem: o produto (${p.produtoNome}). Segunda imagem: a logo do cliente.`,
    `Aplique a logo como estampa ${posicao}, com tamanho proporcional e realista para esse produto.`,
    "Copie a logo exatamente: mesmas formas, cores e texto, letra por letra. Não redesenhe, não traduza e não reescreva o texto da logo.",
    "Remova do produto qualquer outra estampa, marca ou texto que já esteja nele, e troque o fundo por um fundo liso e claro, sem outros produtos. Mantenha o formato, o caimento e o enquadramento do produto.",
    ...(p.cor ? [`Produto na cor ${p.cor}. Se a primeira imagem já mostra essa versão, não mude nenhuma cor dela: partes em metal, madeira ou outra cor ficam como na foto.`] : []),
  ].join("\n");
}

/**
 * A revisão não repete as regras da 1ª prévia: "Produto na cor Azul" e "tamanho proporcional" contradiziam "inox prateado,
 * logo maior", e a v2 saía igual à v1 (08/12). O pedido vem primeiro, um item por mudança (a Lia separa com ";").
 */
function promptDeRevisao(p: { produtoNome: string; cor?: string | null; instrucao: string }): string {
  const mudancas = p.instrucao.split(/[;\n]+/).map((m) => m.trim().replace(/\.$/, "")).filter(Boolean);
  return [
    `Revisão de um mockup. Primeira imagem: a prévia atual do produto (${p.produtoNome}), já com a logo aplicada. Segunda imagem: a logo original do cliente.`,
    "O cliente pediu as mudanças abaixo. Faça todas, de um jeito que se note ao comparar com a prévia atual:",
    ...mudancas.map((m, i) => `${i + 1}. ${m}`),
    "Esses pedidos valem mais do que qualquer regra a seguir.",
    ...(p.cor ? [`Cor base do produto: ${p.cor}, exceto nas partes que os pedidos mudam.`] : []),
    "Copie a logo da segunda imagem exatamente: mesmas formas, cores e texto, letra por letra, uma vez só, no lugar da que está na prévia.",
    "O que os pedidos não mencionam continua como na prévia atual: produto, formato, enquadramento e fundo.",
  ].join("\n");
}

type Usage = { input_tokens_details?: { text_tokens?: number; image_tokens?: number }; output_tokens?: number };
export function custoDoUsage(u: Usage): number {
  const d = u.input_tokens_details ?? {};
  const usd = ((d.text_tokens ?? 0) * PRECO.textoEntrada + (d.image_tokens ?? 0) * PRECO.imagemEntrada + (u.output_tokens ?? 0) * PRECO.imagemSaida) / 1e6;
  return Math.round(usd * 1e4) / 1e4;
}

export async function pegarProximaPrevia(): Promise<{ id: string; tentativa: number } | null> {
  return transaction(async (tx) => {
    const [p] = await tx.query<{ id: string }>(
      `SELECT id FROM design_previas WHERE status IN ('PENDENTE', 'GERADA')
         AND (proxima_tentativa_em IS NULL OR proxima_tentativa_em <= NOW())
       ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`
    );
    if (!p) return null;
    const [r] = await tx.query<{ tentativas: number }>(
      "UPDATE design_previas SET tentativas = tentativas + 1, proxima_tentativa_em = NOW() + make_interval(secs => $2) WHERE id = $1 RETURNING tentativas",
      [p.id, RESERVA_SEGUNDOS]
    );
    return { id: p.id, tentativa: r.tentativas };
  });
}

type Previa = {
  id: string;
  lead_id: string;
  versao: number;
  produto_nome: string;
  produto_cor: string | null;
  produto_imagem_url: string;
  posicao: string | null;
  instrucao: string | null;
  logo_arquivo: string;
  pedido_ref: string;
  arquivo: string | null;
  base_arquivo: string | null;
  phone: string;
  agent_mode: string;
  assigned_to: string | null;
};

/** Grava só se a prévia continua como foi pega (mesma tentativa, ainda na fila); senão o resultado é descartado. */
async function gravar(p: { id: string; tentativa: number }, sets: string, params: unknown[] = []): Promise<boolean> {
  return transaction(async (tx) => {
    const r = await tx.query(
      `UPDATE design_previas SET ${sets}, updated_at = NOW()
       WHERE id = $1 AND tentativas = $2 AND status IN ('PENDENTE', 'GERADA') RETURNING id`,
      [p.id, p.tentativa, ...params]
    );
    return r.length > 0;
  });
}

async function avisarDono(dono: string | null, titulo: string, msg: string, leadId: string) {
  if (!dono) return;
  await transaction((tx) => notify(tx, dono, titulo, msg, `/app/crm?lead=${leadId}`));
}

async function baixarFoto(url: string, fetchFn: typeof fetch): Promise<Buffer> {
  if (!fotoPermitida(url)) throw new FalhaIa("foto do produto fora do catálogo", true);
  let res: Response;
  try {
    res = await fetchFn(url, { signal: AbortSignal.timeout(20_000) });
  } catch (err) {
    throw new FalhaIa(`foto inacessível: ${(err as Error).name}`, false);
  }
  if (!res.ok) throw new FalhaIa(`foto respondeu ${res.status}`, res.status === 404 || res.status === 410);
  return Buffer.from(await res.arrayBuffer());
}

async function gerarImagem(p: { produto: Buffer; logo: Buffer; prompt: string; fetchFn: typeof fetch }) {
  const chave = process.env.OPENAI_API_KEY;
  if (!chave) throw new FalhaIa("OPENAI_API_KEY ausente", true);
  const modelo = process.env.PREVIA_MODEL || "gpt-image-2.6-flare";
  const qualidade = process.env.PREVIA_QUALIDADE || "low";
  const [produto, logo] = await Promise.all([
    sharp(p.produto).rotate().resize(1024, 1024, { fit: "contain", background: "#ffffff" }).png().toBuffer(),
    sharp(p.logo).resize(1024, 1024, { fit: "inside", withoutEnlargement: true }).png().toBuffer(),
  ]);
  const form = new FormData();
  form.append("model", modelo);
  form.append("prompt", p.prompt);
  form.append("quality", qualidade);
  form.append("size", "1024x1024");
  form.append("output_format", "jpeg");
  form.append("image[]", new Blob([new Uint8Array(produto)], { type: "image/png" }), "produto.png");
  form.append("image[]", new Blob([new Uint8Array(logo)], { type: "image/png" }), "logo.png");

  let res: Response;
  try {
    res = await p.fetchFn("https://api.openai.com/v1/images/edits", {
      method: "POST",
      headers: { Authorization: `Bearer ${chave}` },
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
  } catch (err) {
    throw new FalhaIa(`OpenAI inacessível: ${(err as Error).name}`, false);
  }
  // 400 é recusa (moderação, imagem inválida): repetir não muda nada
  if (!res.ok) throw new FalhaIa(`OpenAI respondeu ${res.status}`, [400, 401, 403].includes(res.status));
  const dados = (await res.json().catch(() => null)) as { data?: Array<{ b64_json?: string }>; usage?: Usage } | null;
  const b64 = dados?.data?.[0]?.b64_json;
  if (!b64) throw new FalhaIa("resposta da OpenAI sem imagem", false);
  const usage = dados?.usage ?? {};
  return { imagem: Buffer.from(b64, "base64"), usage, custoUsd: custoDoUsage(usage), modelo, qualidade };
}

async function falhar(p: { id: string; tentativa: number }, pv: Previa, motivo: string): Promise<boolean> {
  if (!(await gravar(p, "status = 'FALHOU', erro = $3", [motivo]))) return false;
  // O job antes do aviso: o aviso diz ao cliente que o design recebeu a logo
  try {
    await abrirOuAnexar({
      leadId: pv.lead_id,
      origem: "LIA",
      pedidoRef: pv.pedido_ref,
      motivo: "previa_falhou",
      observacao: `Prévia automática da logo no produto ${pv.produto_nome} falhou (${motivo}).`,
      imagens: [{ bytes: await armazem().ler(pv.logo_arquivo), nome: `logo.${pv.logo_arquivo.split(".").pop()}`, recebidoEm: new Date().toISOString() }],
    });
  } catch (err) {
    console.error(`previa ${pv.id}: job de design não abriu`, err);
    await avisarDono(pv.assigned_to, "Prévia falhou", "A prévia da logo falhou e o job de design não abriu. Fale com o cliente.", pv.lead_id);
    return true;
  }
  const aviso = await callPonte("/enviar-previa", { telefone: pv.phone, legenda: AVISO_FALHA_PREVIA, chave: `previa-falhou:${pv.id}`, nota: NOTA_FALHA }, PRAZO_PONTE_MS);
  if (!aviso.ok) await avisarDono(pv.assigned_to, "Prévia não saiu", "A prévia da logo falhou e o aviso ao cliente não chegou.", pv.lead_id);
  return true;
}

export async function processarPrevia(p: { id: string; tentativa: number }, deps: Deps = {}): Promise<Resultado> {
  const inicio = Date.now();
  const log = (etapa: Resultado, extra: Record<string, unknown> = {}) => {
    console.log(JSON.stringify({ previa: p.id, etapa, ms: Date.now() - inicio, ...extra }));
    return etapa;
  };
  const pv = await one<Previa>(
    `SELECT v.id, v.lead_id, v.versao, v.produto_nome, v.produto_cor, v.produto_imagem_url, v.posicao, v.instrucao,
       v.logo_arquivo, v.pedido_ref, v.arquivo, b.arquivo AS base_arquivo, l.phone, l.agent_mode, l.assigned_to
     FROM design_previas v JOIN leads l ON l.id = v.lead_id LEFT JOIN design_previas b ON b.id = v.base_id
     WHERE v.id = $1`,
    [p.id]
  );
  if (!pv) return log("descartado");
  const fetchFn = deps.fetchFn ?? fetch;

  try {
    let arquivo = pv.arquivo;
    if (!arquivo) {
      const produto = pv.base_arquivo ? await armazem().ler(pv.base_arquivo) : await baixarFoto(pv.produto_imagem_url, fetchFn);
      const r = await gerarImagem({
        produto,
        logo: await armazem().ler(pv.logo_arquivo),
        prompt: montarPrompt({ produtoNome: pv.produto_nome, posicao: pv.posicao, cor: pv.produto_cor, instrucao: pv.instrucao }),
        fetchFn,
      });
      const chave = `design/previas/${pv.id}/v${pv.versao}.jpg`;
      await armazem().salvar(chave, r.imagem, "image/jpeg");
      const gravou = await gravar(
        p,
        "status = 'GERADA', arquivo = $3, modelo = $4, qualidade = $5, usage = $6::jsonb, custo_usd = $7, ms = $8",
        [chave, r.modelo, r.qualidade, JSON.stringify(r.usage), r.custoUsd, Date.now() - inicio]
      );
      if (!gravou) return log("descartado");
      arquivo = chave;
      console.log(JSON.stringify({ previa: p.id, etapa: "gerada", custo_usd: r.custoUsd, ms: Date.now() - inicio }));
    }

    // Atendente assumiu durante a geração: a prévia não sai pela Lia
    const atual = await one<{ agent_mode: string }>("SELECT agent_mode FROM leads WHERE id = $1", [pv.lead_id]);
    if (atual?.agent_mode !== "ia") return log(await reter(p, pv));

    const legenda = LEGENDA_PREVIA(pv.produto_nome, pv.versao, pv.produto_cor);
    const r = await callPonte("/enviar-previa", {
      telefone: pv.phone,
      url: urlAbsoluta(await armazem().urlTemporaria(arquivo, URL_TEMPORARIA_S)),
      legenda,
      chave: `previa:${pv.id}`,
      nota: notaDaPrevia(pv, legenda),
    }, PRAZO_PONTE_MS);
    if (r.ok) return log((await gravar(p, "status = 'ENVIADA', enviada_em = NOW()")) ? "enviada" : "descartado");
    if (r.status === 409 && r.error === "atendente") return log(await reter(p, pv));
    throw new FalhaIa(`ponte: ${r.error}`, false);
  } catch (err) {
    // Erro que não é FalhaIa (imagem corrompida, banco) conta como falha temporária
    const definitiva = err instanceof FalhaIa && err.definitiva;
    const motivo = (err as Error).message.slice(0, 200);
    if (definitiva || p.tentativa >= MAX_TENTATIVAS) {
      return log((await falhar(p, pv, motivo)) ? "falhou" : "descartado", { erro: motivo });
    }
    const gravou = await gravar(p, "proxima_tentativa_em = NOW() + make_interval(secs => $3), erro = $4", [ESPERA_SEGUNDOS[p.tentativa - 1], motivo]);
    return log(gravou ? "nova_tentativa" : "descartado", { erro: motivo });
  }
}

async function reter(p: { id: string; tentativa: number }, pv: Previa): Promise<Resultado> {
  if (!(await gravar(p, "status = 'RETIDA'"))) return "descartado";
  await avisarDono(pv.assigned_to, "Prévia pronta, não enviada", "Você está atendendo este cliente: a prévia da logo ficou no CRM.", pv.lead_id);
  return "retida";
}

export async function rodarPreviaUmaVez(deps: Deps = {}): Promise<boolean> {
  const p = await pegarProximaPrevia();
  if (!p) return false;
  await processarPrevia(p, deps);
  return true;
}
