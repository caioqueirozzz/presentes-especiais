/**
 * Worker da vetorização automática: pega jobs com vetor_status PENDENTE, roda a v2 do Dudu (Python)
 * e grava os SVGs no job. Um job por vez, então um Python por vez.
 *   npm run design:vetor
 */
import { vetorizarUmaVez } from "../src/lib/designIa/vetorizacao";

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

console.log("vetor worker: aguardando jobs.");
while (!parar) {
  const teve = await vetorizarUmaVez().catch((e) => {
    console.error("vetor worker:", e);
    return false;
  });
  if (!teve && !parar) await esperar(5_000);
}
console.log("vetor worker: encerrado.");
process.exit(0);
