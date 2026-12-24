/**
 * Worker do kit de partida do Módulo Design: pega jobs em PROCESSANDO_IA, gera ficha e paleta e
 * passa o job para a fila do designer. Também gera e envia as prévias automáticas (designIa/previa.ts)
 * e, com RETOMADA_LIGADA=1, retoma os leads parados há 24 h (retomada.ts).
 *   npm run design:worker
 */
import { rodarUmaVez } from "../src/lib/designIa/worker";
import { rodarPreviaUmaVez } from "../src/lib/designIa/previa";
import { retomarUmLead } from "../src/lib/retomada";

let parar = false;
let acordar: (() => void) | null = null;
const encerrar = () => {
  parar = true;
  acordar?.();
};
process.on("SIGINT", encerrar);
process.on("SIGTERM", encerrar);

const esperar = (ms: number) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    acordar = () => {
      clearTimeout(t);
      resolve();
    };
  });

console.log("design worker: aguardando jobs.");
while (!parar) {
  // A prévia vem antes: o cliente espera na conversa; o job vai para uma fila humana
  const teve = await (async () => (await rodarPreviaUmaVez()) || (await rodarUmaVez()) || (await retomarUmLead()))().catch((e) => {
    console.error("worker:", e);
    return false;
  });
  if (!teve && !parar) await esperar(5_000);
}
console.log("design worker: encerrado.");
process.exit(0);
