/**
 * Links do site da loja. O endereço de cada categoria não vem na API nem segue o nome (Canetas é /brindes/canetas-5):
 * a lista em knowledge/categorias-site.json foi conferida página por página em 23/12.
 */
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { palavrasDoModelo } from "../busca/texto.js";
import { config } from "../config.js";
import type { ProdutoIndexado } from "./indice.js";

const SLUGS = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../knowledge/categorias-site.json"), "utf-8")) as Record<string, string>;

/** O que a Lia cita quando perguntam o que a loja vende: as maiores categorias do catálogo (23/12), agrupadas. */
export const CATEGORIAS_PRINCIPAIS =
  "canecas, garrafas e copos, canetas, blocos e cadernetas, mochilas e bolsas, necessaires, sacolas, chaveiros, guarda-chuvas, kits de queijo e vinho e de churrasco, itens de escritório, tecnologia e linha ecológica";

export interface LinkDoSite {
  link: string;
  /** Ausente: é a página inicial. */
  categoria?: string;
}

export function linkDaCategoria(categoria: string | null | undefined): LinkDoSite {
  const slug = categoria ? SLUGS[categoria] : undefined;
  return slug ? { link: `${config.siteUrl}/brindes/${slug}`, categoria: categoria! } : { link: config.siteUrl };
}

/**
 * A categoria do que foi buscado: a da maioria dos produtos, porque há item cadastrado na errada (guarda-chuva em
 * Chaveiros). Entre as que cobrem quase o mesmo tanto, a menor do catálogo. Categoria com o nome do que foi pedido
 * ("garrafa térmica" → Garrafas térmicas) vence a maioria.
 */
export function categoriaDaMaioria(encontrados: ProdutoIndexado[], catalogo: ProdutoIndexado[], consulta = ""): string | null {
  const contar = (ps: ProdutoIndexado[]) => {
    const n = new Map<string, number>();
    for (const p of ps) for (const c of new Set(p.categorias)) if (SLUGS[c]) n.set(c, (n.get(c) ?? 0) + 1);
    return n;
  };
  const daBusca = contar(encontrados);
  const pedido = new Set(palavrasDoModelo(consulta));
  const exata = [...daBusca.keys()].find((c) => {
    const nome = palavrasDoModelo(c);
    return nome.length === pedido.size && nome.every((p) => pedido.has(p));
  });
  if (exata) return exata;
  const maior = Math.max(0, ...daBusca.values());
  if (maior === 0 || maior * 2 < encontrados.length) return null;
  const noCatalogo = contar(catalogo);
  return [...daBusca].filter(([, n]) => n >= maior * 0.8).sort((a, b) => noCatalogo.get(a[0])! - noCatalogo.get(b[0])!)[0][0];
}
