-- Vetorização automática das referências do job (benchmark-vetorizacao/vetorizar_job.py).
-- Os SVGs vão em design_assets com tipo 'SVG' e a nota no meta; versao = rodada.
ALTER TABLE design_jobs
  ADD COLUMN IF NOT EXISTS vetor_status TEXT
    CHECK (vetor_status IN ('PENDENTE', 'OK', 'SEM_ELEMENTOS', 'FALHOU')),  -- NULL = nunca pedida
  ADD COLUMN IF NOT EXISTS vetor_rodada INTEGER NOT NULL DEFAULT 0,      -- sobe a cada pedido; nunca volta
  ADD COLUMN IF NOT EXISTS vetor_tentativas INTEGER NOT NULL DEFAULT 0,  -- da rodada atual
  ADD COLUMN IF NOT EXISTS vetor_proxima_tentativa_em TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_design_jobs_vetor ON design_jobs(vetor_status) WHERE vetor_status = 'PENDENTE';
