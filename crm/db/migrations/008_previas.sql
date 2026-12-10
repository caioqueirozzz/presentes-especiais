-- Prévia automática: a logo do cliente aplicada no produto por modelo de imagem (spec de 02/12, §8.2).
-- Fora de design_jobs de propósito: não entra no quadro nem no rodízio do designer.
CREATE TABLE IF NOT EXISTS design_previas (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id UUID NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  base_id UUID REFERENCES design_previas(id) ON DELETE SET NULL,   -- prévia que este ajuste revisa
  job_id UUID REFERENCES design_jobs(id) ON DELETE SET NULL,       -- preenchido na escalada
  pedido_ref TEXT NOT NULL,              -- o pedido do agente: o mesmo par num pedido novo ganha prévia nova
  arte_ref TEXT NOT NULL,
  logo_arquivo TEXT NOT NULL,            -- chave no armazém
  logo_sha256 TEXT NOT NULL,
  produto_id TEXT NOT NULL,
  produto_nome TEXT NOT NULL,
  produto_cor TEXT,
  produto_imagem_url TEXT NOT NULL,
  posicao TEXT,
  instrucao TEXT,
  versao INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'PENDENTE'
    CHECK (status IN ('PENDENTE', 'GERADA', 'ENVIADA', 'RETIDA', 'FALHOU')),
  tentativas INTEGER NOT NULL DEFAULT 0,
  proxima_tentativa_em TIMESTAMPTZ,
  arquivo TEXT,                          -- chave da imagem gerada
  modelo TEXT,
  qualidade TEXT,
  usage JSONB,
  custo_usd NUMERIC(10, 4),
  ms INTEGER,
  erro TEXT,
  idempotencia TEXT NOT NULL,
  enviada_em TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Por lead: a chave vem do agente e não leva o telefone
CREATE UNIQUE INDEX IF NOT EXISTS uq_design_previas_idempotencia ON design_previas(lead_id, idempotencia);
CREATE INDEX IF NOT EXISTS idx_design_previas_fila ON design_previas(status, proxima_tentativa_em);
CREATE INDEX IF NOT EXISTS idx_design_previas_lead ON design_previas(lead_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_design_previas_versao
  ON design_previas(lead_id, pedido_ref, logo_sha256, produto_id, COALESCE(produto_cor, ''), versao);
