/**
 * Diagnóstico de uma consulta na busca semântica: os 10 melhores por similaridade, com o tipo e o corte.
 * Sem cotação nem API da loja; custa um embedding por consulta e por tipo.
 *
 *   npx tsx scripts/diagnosticoBusca.ts "camisa" "camisa|camiseta" "squeeze"
 *
 * "consulta|tipo" filtra pelo tipo, como o tipo_produto da ferramenta.
 */
import "dotenv/config";
import { config } from "../src/config.js";
import { abrirSemanticaHttp, carregarIndiceDeScript } from "../src/catalogo/abrir.js";
import { MotorSemantico, pontuarCatalogo, tipoMaisProximo, PISO_TIPO_PADRAO, MARGEM_TIPO_PADRAO, PISO_TEXTO_PADRAO } from "../src/catalogo/semantica.js";
import { clienteEmbeddingsPadrao } from "../src/llm/embeddings.js";

const produtos = (await carregarIndiceDeScript()).produtos;
const alvo = await abrirSemanticaHttp("diagnostico:busca");
if (!alvo) process.exit(1);
const motor = new MotorSemantico({
  vetoresProduto: alvo.vetoresProduto,
  vetoresTipo: alvo.vetoresTipo,
  tipos: alvo.tipos,
  embeddings: clienteEmbeddingsPadrao(config.openaiApiKey),
});
const retrato = await motor.retrato();
if (!retrato) throw new Error("sem vetores: rode npm run gerar:vetores");
const porId = new Map(produtos.map((p) => [p.id, p]));

for (const arg of process.argv.slice(2)) {
  const [consulta, tipo] = arg.split("|");
  const vc = await motor.embedding(consulta);
  const vt = tipo ? await motor.embedding(tipo) : null;
  if (!vc) throw new Error(`embedding falhou: ${consulta}`);
  const notas = pontuarCatalogo([...porId.keys()], retrato, vc, vt, PISO_TIPO_PADRAO, MARGEM_TIPO_PADRAO, tipo ? 0 : PISO_TEXTO_PADRAO);
  const lista = [...notas].sort((a, b) => b[1].similaridade - a[1].similaridade);
  const proximo = tipoMaisProximo(retrato, vc);
  console.log(`\n## "${consulta}"${tipo ? ` tipo=${tipo}` : ""}: ${lista.length} passam o corte · tipo mais próximo: ${proximo?.tipo} ${proximo?.nota.toFixed(3)}`);
  for (const [id, n] of lista.slice(0, Number(process.env.TOP ?? 10))) {
    const t = n.similaridadeTipo === null ? "" : ` tipo≈${n.similaridadeTipo.toFixed(3)}`;
    console.log(`  ${n.similaridade.toFixed(3)}${t}  ${porId.get(id)?.nome}  [${retrato.tipos.get(id) ?? "—"}]`);
  }
  const camisas = [...porId.values()].filter((p) => /camis/i.test(p.nome)).map((p) => `${p.nome} [${retrato.tipos.get(p.id) ?? "—"}] ${notas.has(p.id) ? notas.get(p.id)!.similaridade.toFixed(3) : "cortado"}`);
  if (/camis/i.test(consulta)) console.log("  produtos com 'camis' no nome:\n   " + camisas.join("\n   "));
}
await alvo.fechar();
