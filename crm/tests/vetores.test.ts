import { describe, expect, it } from "vitest";
import { contagemDosVetores, organizarVetores } from "@/components/design/vetores";
import type { AssetDetalhe, MetaVetor } from "@/lib/design";

let seq = 0;
const svg = (nota: number, classe: MetaVetor["classe"], extra: Partial<MetaVetor> = {}, versao = 1): AssetDetalhe => ({
  id: `s${++seq}`,
  tipo: "SVG",
  mime: "image/svg+xml",
  versao,
  nome: `x-${nota}.svg`,
  url: "/x",
  download: true,
  created_at: "",
  vetor: { origem: "elemento", texto: "", tipo_elemento: "grafismo", nota, classe, cores: [], caminhos: 1, ocorrencias: 1, recorte_px: [1, 1], original: "o", nome: "x.svg", ...extra },
});
const notas = (l: AssetDetalhe[]) => l.map((a) => a.vetor!.nota);

describe("organizarVetores", () => {
  it("só a maior versão", () => {
    const r = organizarVetores([svg(80, "A", {}, 1), svg(70, "B", {}, 2)]);
    expect(r.versao).toBe(2);
    expect(notas(r.elementos)).toEqual([70]);
  });
  it("elementos por nota decrescente, C à parte", () => {
    const r = organizarVetores([svg(60, "B"), svg(80, "A"), svg(40, "C")]);
    expect(notas(r.elementos)).toEqual([80, 60]);
    expect(notas(r.baixos)).toEqual([40]);
    expect(r.contagem).toEqual({ total: 3, A: 1, B: 1, C: 1 });
  });
  it("imagem inteira fora dos elementos e da contagem", () => {
    const r = organizarVetores([svg(80, "A"), svg(90, "A", { origem: "imagem_inteira" })]);
    expect(notas(r.elementos)).toEqual([80]);
    expect(notas(r.inteiras)).toEqual([90]);
    expect(r.contagem.total).toBe(1);
  });
  it("imagem inteira sobe quando não há A nem B", () => {
    expect(organizarVetores([svg(40, "C"), svg(90, "A", { origem: "imagem_inteira" })]).inteirasNoTopo).toBe(true);
    expect(organizarVetores([svg(60, "B"), svg(90, "A", { origem: "imagem_inteira" })]).inteirasNoTopo).toBe(false);
  });
  it("ignora assets que não são SVG", () => {
    const original = { ...svg(80, "A"), tipo: "ORIGINAL", vetor: undefined, versao: 9 };
    const r = organizarVetores([original, svg(70, "B")]);
    expect(r.versao).toBe(1);
    expect(notas(r.elementos)).toEqual([70]);
  });
  it("sem SVG: versão 0 e listas vazias", () => {
    expect(organizarVetores([])).toMatchObject({ versao: 0, elementos: [], baixos: [], inteiras: [] });
  });
});

describe("contagemDosVetores", () => {
  it("só a imagem inteira: não diz 0 elementos (SP-21 de 02/12)", () => {
    expect(contagemDosVetores(organizarVetores([svg(78, "A", { origem: "imagem_inteira" })]))).toBe("Só a imagem inteira");
  });
  it("com elementos: conta elementos e classes, e a imagem inteira à parte", () => {
    expect(contagemDosVetores(organizarVetores([svg(80, "A"), svg(60, "B"), svg(90, "A", { origem: "imagem_inteira" })]))).toBe("2 elementos · 1 A · 1 B · imagem inteira");
    expect(contagemDosVetores(organizarVetores([svg(80, "A")]))).toBe("1 elemento · 1 A · 0 B");
  });
});
