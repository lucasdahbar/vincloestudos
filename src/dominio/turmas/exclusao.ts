/**
 * Rodada 4 (spec 6.1): a turma inteira só pode ser excluída se nunca teve
 * aluno nem histórico. Aula gerada sem nada ligado a ela não conta — antes
 * contava, e na prática nenhuma turma podia ser excluída.
 */
export interface HistoricoDaTurma {
  /**
   * Só as ativas, inclusive de reposição. Matrícula encerrada sem presença,
   * reposição nem cobrança não é histórico: o aluno foi desmatriculado antes
   * de qualquer coisa acontecer (teste da gestora, 12/10/2026). O que faria
   * dela histórico já é contado nos campos abaixo.
   */
  matriculasAtivas: number
  presencas: number
  /** Pendências com origem ou destino nas aulas da turma. */
  reposicoes: number
  /**
   * Itens de cobrança das aulas da turma que já passaram do rascunho
   * (Confirmada em diante). Item só em Rascunho não é histórico: nada foi
   * mandado à família, e a exclusão o tira do rascunho (turma 406, 30/11/2026:
   * a tela dizia "2 aulas cobradas" para dois itens de rascunho).
   */
  cobrancas: number
  /** Itens de pagamento de professor da turma. */
  pagamentos: number
}

const plural = (n: number, um: string, varios: string) => `${n} ${n === 1 ? um : varios}`

export function avaliarExclusaoTurma(h: HistoricoDaTurma): { podeExcluir: boolean; motivo: string } {
  if (h.pagamentos > 0) {
    return {
      podeExcluir: false,
      motivo:
        'Esta turma já entrou no pagamento de um professor. Excluir apagaria histórico financeiro, ' +
        'então ela só pode ser encerrada.',
    }
  }

  const partes = [
    h.matriculasAtivas > 0 && plural(h.matriculasAtivas, 'matrícula ativa', 'matrículas ativas'),
    h.presencas > 0 && plural(h.presencas, 'presença registrada', 'presenças registradas'),
    h.reposicoes > 0 && plural(h.reposicoes, 'reposição', 'reposições'),
    h.cobrancas > 0 && plural(h.cobrancas, 'aula em cobrança já confirmada ou enviada', 'aulas em cobrança já confirmada ou enviada'),
  ].filter((p): p is string => Boolean(p))

  if (partes.length > 0) {
    return {
      podeExcluir: false,
      motivo:
        `Esta turma tem ${partes.join(', ')}. Encerre a turma em vez de excluir: o evento sai da ` +
        'agenda do professor e o histórico continua de pé.',
    }
  }

  return {
    podeExcluir: true,
    motivo:
      'Esta turma nunca teve aluno nem histórico. Excluir apaga o cadastro e as aulas geradas, ' +
      'tira as aulas dela dos rascunhos de cobrança e retira o evento da agenda do professor. ' +
      'Não tem como voltar atrás.',
  }
}
