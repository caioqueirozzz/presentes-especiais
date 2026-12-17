-- Um job de design por pedido do cliente (pedido_ref do agente), não mais um por lead.
-- NULL = job aberto pelo CRM sem pedido (botão do vendedor, etapa ARTE); o primeiro pedido que chegar o adota.
ALTER TABLE design_jobs ADD COLUMN IF NOT EXISTS pedido_ref TEXT;
DROP INDEX IF EXISTS uq_design_jobs_lead_aberto;
CREATE UNIQUE INDEX IF NOT EXISTS uq_design_jobs_pedido_aberto
  ON design_jobs(lead_id, COALESCE(pedido_ref, '')) WHERE stage NOT IN ('APROVADO', 'CANCELADO');
