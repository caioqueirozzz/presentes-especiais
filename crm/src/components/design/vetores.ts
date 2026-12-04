import type { AssetDetalhe } from "@/lib/design";

export type Vetores = {
  elementos: AssetDetalhe[];
  baixos: AssetDetalhe[];
  inteiras: AssetDetalhe[];
  inteirasNoTopo: boolean;
  contagem: { total: number; A: number; B: number; C: number };
  versao: number;
};

/** SVGs da rodada mais recente: elementos A/B por nota, C à parte e a imagem inteira separada (a nota não distingue logo de foto). */
export function organizarVetores(assets: AssetDetalhe[]): Vetores {
  const svgs = assets.filter((a) => a.tipo === "SVG" && a.vetor);
  const versao = Math.max(0, ...svgs.map((a) => a.versao));
  const atuais = svgs.filter((a) => a.versao === versao).sort((a, b) => b.vetor!.nota - a.vetor!.nota);
  const todos = atuais.filter((a) => a.vetor!.origem === "elemento");
  const contagem = { total: todos.length, A: 0, B: 0, C: 0 };
  for (const a of todos) contagem[a.vetor!.classe]++;
  return {
    elementos: todos.filter((a) => a.vetor!.classe !== "C"),
    baixos: todos.filter((a) => a.vetor!.classe === "C"),
    inteiras: atuais.filter((a) => a.vetor!.origem === "imagem_inteira"),
    inteirasNoTopo: contagem.A + contagem.B === 0,
    contagem,
    versao,
  };
}

/** Cabeçalho do card: a imagem inteira conta à parte, para não dizer "0 elementos" com um SVG na tela. */
export function contagemDosVetores(v: Vetores): string {
  const { total, A, B } = v.contagem;
  if (total === 0) return v.inteiras.length ? "Só a imagem inteira" : "0 elementos";
  return `${total} ${total === 1 ? "elemento" : "elementos"} · ${A} A · ${B} B${v.inteiras.length ? " · imagem inteira" : ""}`;
}
