-- Mesmos papéis do Neon (db/papel-agente.sql), com senha de dev, mais um "crm" para conferir o isolamento.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE ROLE agente LOGIN PASSWORD 'agente';
CREATE ROLE crm LOGIN PASSWORD 'crm';
CREATE SCHEMA agente AUTHORIZATION agente;
REVOKE ALL ON SCHEMA agente FROM PUBLIC;
CREATE TABLE public.crm_teste (id INT);
ALTER TABLE public.crm_teste OWNER TO crm;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM agente;
-- Banco do CRM (crm/.env: DATABASE_URL=postgres://crm:crm@127.0.0.1:5440/crm). Só roda num volume novo:
-- num volume que já existe, rode uma vez: docker exec agente-banco psql -U postgres -c "CREATE DATABASE crm OWNER crm"
CREATE DATABASE crm OWNER crm;
