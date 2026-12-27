import { palavrasDoModelo } from "../busca/texto.js";
import type { ProdutoIndexado } from "./indice.js";

/** Grafias do catálogo e nomes que o cliente usa para a mesma cor, já na forma de palavrasDoModelo. */
const EQUIVALE: Record<string, string> = { marron: "marrom", marinh: "escur", pratead: "prat" };

const palavrasDaCor = (cor: string): string[] =>
  palavrasDoModelo(cor)
    .map((p) => EQUIVALE[p] ?? p)
    .filter((p) => p !== "cor");

/**
 * A cor do produto é a pedida: "preta" casa com Preto e com "Preto com dourado", não com "Cinza com preto" (a primeira
 * palavra é a cor principal). "Azul" casa com "Azul escuro"; "azul claro" só com azul claro. "preto ou azul": qualquer uma.
 */
export function corCasa(pedida: string, doProduto: string): boolean {
  const tem = palavrasDaCor(doProduto);
  return pedida
    .split(/\s+ou\s+|[,/]/i)
    .map(palavrasDaCor)
    .some((p) => p.length > 0 && p[0] === tem[0] && p.every((x) => tem.includes(x)));
}

/** O produto só com as cores pedidas; `null` se não tem nenhuma. Sem cor cadastrada, vale a cor escrita no nome. */
export function soNaCor(p: ProdutoIndexado, cor: string): ProdutoIndexado | null {
  const doNome = () => {
    const nome = new Set(palavrasDaCor(p.nome));
    return cor
      .split(/\s+ou\s+|[,/]/i)
      .map(palavrasDaCor)
      .some((c) => c.length > 0 && c.every((x) => nome.has(x)));
  };
  const subprodutos = p.subprodutos.filter((s) => (s.cor.trim() ? corCasa(cor, s.cor) : doNome()));
  return subprodutos.length ? { ...p, subprodutos } : null;
}

// Fora: vinho, laranja e café são também objeto ("taça de vinho", "espremedor de laranja")
const COR_NA_CONSULTA =
  /(?<![\p{L}\d])(?:pret[oa]s?|branc[oa]s?|azu(?:l|is)|verdes?|vermelh[oa]s?|amarel[oa]s?|rosas?|rox[oa]s?|cinzas?|marrom|marrons|beges?|dourad[oa]s?|pratead[oa]s?)(?:\s+(?:clar[oa]s?|escur[oa]s?|marinho|royal|beb[êe]))?(?![\p{L}\d])/iu;

/** O modelo às vezes deixa a cor só na consulta ("guarda-chuva preto") e o campo cor vazio. */
export const corDaConsulta = (consulta: string): string | undefined => consulta.match(COR_NA_CONSULTA)?.[0].toLowerCase();
