import { setBuscarHistoricoCliente } from "../../src/integrations/crm/historicoCliente.js";
import { setEncaminharParaDesign } from "../../src/integrations/crm/design.js";
import { setBuscarScoreDoLead } from "../../src/integrations/crm/lead.js";
import { setClassificarArte } from "../../src/agent/perguntasDeDesign.js";

/*
 * O .env de desenvolvimento tem CRM_URL: sem isto, todo runTurn dos testes consultaria o CRM local
 * (histórico de pedidos do cliente e score do lead). Por padrão o CRM "não responde" (a Lia segue sem histórico);
 * o teste que precisa do histórico injeta o seu com setBuscarHistoricoCliente.
 */
setBuscarHistoricoCliente(async () => {
  throw new Error("CRM desligado nos testes");
});
setEncaminharParaDesign(async () => {
  throw new Error("CRM desligado nos testes");
});
setBuscarScoreDoLead(async () => {
  throw new Error("CRM desligado nos testes");
});

// Sem rede nos testes: o modelo confirma todo candidato do pré-filtro (o teste do classificador injeta o seu).
setClassificarArte(async () => true);
