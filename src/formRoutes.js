// Próxima saída de um formulário em etapas (mesma regra de base44/shared/formRoutes.ts).
// Regra: resposta efetivada → "Respondeu" se conectada, senão "Próximo passo".
//        falha do sistema → "Erro" se conectada, senão "Próximo passo".
// Espera antiga (sem next_node_success_id) tem uma saída só: é a de "Respondeu".
function formNextTarget(wc, { error }) {
  if (error) {
    const legacy = !!wc && !('next_node_success_id' in wc);
    return wc?.next_node_error_id || (legacy ? null : wc?.next_node_id) || null;
  }
  return wc?.next_node_success_id || wc?.next_node_id || null;
}

module.exports = { formNextTarget };