import { one, query } from "@/lib/db";
import { QUENTE_MIN } from "@/lib/ingest";
import { callPonte, type LiaMode, type PonteStatus } from "@/lib/whatsapp";

/*
 * Retomada: lead morno ou frio que não responde há 24 h recebe uma mensagem da Lia.
 * Desligada até a loja decidir a cadência (RETOMADA_LIGADA=1 liga). As regras abaixo são o padrão mais contido:
 * uma tentativa por silêncio (só volta a valer se o cliente escrever de novo), em horário comercial, uma por minuto,
 * e nunca com atendente na conversa, caso esperando a equipe ou pedido em andamento.
 */

export const TEXTO_RETOMADA = "Oi, tudo bem? Posso te ajudar em alguma coisa? Se ainda estiver procurando brindes, é só me chamar por aqui.";

const HORAS_SEM_RESPOSTA = 24;
/** Silêncio mais velho que isto não recebe nada: ligar a retomada não pode disparar para a base antiga toda. Cobre sexta → segunda. */
const HORAS_MAXIMAS = 96;
const HORA_INICIO = 9;
const HORA_FIM = 18;
const INTERVALO_MS = 60_000;
const PRAZO_PONTE_MS = 90_000;

const RELOGIO = new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", weekday: "short", hour: "2-digit", hourCycle: "h23" });

/** Segunda a sexta, das 9h às 18h de Brasília. */
export function horarioComercial(agora: Date): boolean {
  const partes = Object.fromEntries(RELOGIO.formatToParts(agora).map((p) => [p.type, p.value]));
  const hora = Number(partes.hour);
  return !["Sat", "Sun"].includes(partes.weekday) && hora >= HORA_INICIO && hora < HORA_FIM;
}

/**
 * Escolhe um lead e já registra a tentativa: se o worker cair no meio do envio, o cliente fica sem a mensagem,
 * nunca com duas. `telefones` limita aos números do modo teste.
 */
async function reservarLead(telefones: string[] | null): Promise<{ eventoId: string; leadId: string; phone: string } | null> {
  return one(
    `WITH alvo AS (
       SELECT l.id, l.phone FROM leads l
       WHERE l.lead_score < $1 AND l.stage IN ('NOVO', 'ATENDIMENTO')
         AND l.qualification_status NOT IN ('QUALIFIED', 'DISQUALIFIED')
         AND l.agent_mode = 'ia' AND NOT l.needs_attention AND NOT l.is_urgent
         AND l.last_message_from_client = false
         AND l.last_message_at <= NOW() - make_interval(hours => $2)
         AND l.last_message_at > NOW() - make_interval(hours => $3)
         AND ($4::text[] IS NULL OR l.phone = ANY($4::text[]))
         AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.lead_id = l.id AND o.stage <> 'ENTREGUE')
         AND NOT EXISTS (SELECT 1 FROM design_jobs j WHERE j.lead_id = l.id AND j.stage NOT IN ('APROVADO', 'CANCELADO'))
         AND NOT EXISTS (
           SELECT 1 FROM lead_events e WHERE e.lead_id = l.id AND e.type = 'RETOMADA'
             AND e.created_at > COALESCE((SELECT MAX(m.sent_at) FROM messages m WHERE m.lead_id = l.id AND m.author = 'CLIENTE'), '-infinity'))
       ORDER BY l.last_message_at
       LIMIT 1
       FOR UPDATE OF l SKIP LOCKED
     ), evento AS (
       INSERT INTO lead_events (lead_id, type, data)
       SELECT id, 'RETOMADA', '{"resultado": "enviando"}'::jsonb FROM alvo
       RETURNING id, lead_id
     )
     SELECT evento.id AS "eventoId", alvo.id AS "leadId", alvo.phone FROM evento JOIN alvo ON alvo.id = evento.lead_id`,
    [QUENTE_MIN, HORAS_SEM_RESPOSTA, HORAS_MAXIMAS, telefones]
  );
}

let ultimaRodada = 0;
export const zerarIntervalo = () => {
  ultimaRodada = 0;
};

/** Uma rodada do worker. Devolve `true` quando tentou falar com um cliente. */
export async function retomarUmLead(agora = new Date()): Promise<boolean> {
  if (process.env.RETOMADA_LIGADA !== "1" || !horarioComercial(agora)) return false;
  if (agora.getTime() - ultimaRodada < INTERVALO_MS) return false;
  ultimaRodada = agora.getTime();

  // Antes de reservar: WhatsApp fora do ar ou Lia desligada não podem gastar a tentativa do cliente
  const [status, lia] = await Promise.all([callPonte<PonteStatus>("/status"), callPonte<LiaMode>("/lia")]);
  if (!status.ok || status.data.estado !== "CONECTADO" || !lia.ok || lia.data.modo === "desligada") return false;
  const lead = await reservarLead(lia.data.modo === "teste" ? lia.data.numerosTeste : null);
  if (!lead) return false;

  // A rota da prévia já envia como a Lia (sem pausar a IA), recusa com atendente e não repete a mesma chave
  const r = await callPonte("/enviar-previa", {
    telefone: lead.phone,
    legenda: TEXTO_RETOMADA,
    nota: TEXTO_RETOMADA,
    chave: `retomada:${lead.eventoId}`,
  }, PRAZO_PONTE_MS);
  const resultado = r.ok ? "enviada" : r.error === "atendente" ? "atendente" : "falhou";
  await query("UPDATE lead_events SET data = $2::jsonb WHERE id = $1", [
    lead.eventoId,
    JSON.stringify({ resultado, ...(r.ok ? {} : { erro: r.error.slice(0, 200) }) }),
  ]);
  console.log(JSON.stringify({ retomada: lead.leadId, resultado }));
  return true;
}
