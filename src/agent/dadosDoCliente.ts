import type { ConversationState } from "./state.js";

const semAcento = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/** E-mails inteiros escritos no texto, em minúsculas. */
export function emailsEscritos(texto: string): string[] {
  return texto.toLowerCase().match(/[^\s<>"'(),;:[\]]+@[^\s<>"'(),;:[\]]+\.[a-z]{2,}/g) ?? [];
}

const SINAL_PJ = /\b(pj|pessoa juridica|cnpj|empresa|firma|equipe|colaborador(es)?|funcionarios?|corporativ[oa]s?)\b/;
const SINAL_PF = /\b(pf|pessoa fisica|cpf|(pra|para) mim|uso pessoal|presente pessoal|aniversario|casamento)\b/;

/** PF ou PJ quando o texto do cliente traz sinal de um só dos dois (os mesmos indícios do prompt). */
export function tipoDito(texto: string): "PF" | "PJ" | undefined {
  const t = semAcento(texto);
  const pj = SINAL_PJ.test(t);
  const pf = SINAL_PF.test(t);
  return pj === pf ? undefined : pj ? "PJ" : "PF";
}

const APRESENTACAO = /(?:meu nome (?:é|e)|me chamo|pode me chamar de)\s+((?:\p{L}+\s*){1,4})/iu;
const FIM_DO_NOME = new Set(["e", "quero", "queria", "preciso", "gostaria", "sou", "tenho", "meu", "minha", "email", "mas", "aqui"]);

/** Nome com que o cliente se apresentou ("meu nome é…", "me chamo…"), com iniciais maiúsculas. */
export function nomeApresentado(texto: string): string | undefined {
  const dito = APRESENTACAO.exec(texto)?.[1];
  if (!dito) return undefined;
  const partes = dito.trim().split(/\s+/);
  const fim = partes.findIndex((p) => FIM_DO_NOME.has(semAcento(p)));
  const nome = partes.slice(0, fim === -1 ? 3 : Math.min(fim, 3));
  if (!nome.length || nome[0].length < 2) return undefined;
  return nome.map((p) => (p.length > 2 ? p[0].toUpperCase() + p.slice(1).toLowerCase() : p.toLowerCase())).join(" ");
}

/** Completa `cliente` com o que ele escreveu nas mensagens; o que já está registrado não muda. */
export function guardarDadosDitos(state: ConversationState, mensagens: { role: string; content: string }[]): void {
  const textos = mensagens.filter((m) => m.role === "user").map((m) => m.content);
  const ultimo = <T>(de: (t: string) => T | undefined) => textos.map(de).filter((v): v is T => v !== undefined).at(-1);
  const c = state.cliente;
  if (!c.nome) {
    const nome = ultimo(nomeApresentado);
    if (nome) c.nome = nome;
  }
  if (!c.email) {
    const email = ultimo((t) => emailsEscritos(t).at(-1)?.replace(/[.?!]+$/, ""));
    if (email) c.email = email;
  }
  if (!c.tipo) {
    const tipos = new Set(textos.map(tipoDito).filter(Boolean));
    if (tipos.size === 1) c.tipo = [...tipos][0];
  }
}
