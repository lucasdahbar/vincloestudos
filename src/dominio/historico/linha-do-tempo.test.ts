import { describe, expect, it } from 'vitest'
import { montarLinhaDoTempo, type FontesDoHistorico } from './linha-do-tempo'

const vazio: FontesDoHistorico = {
  alunos: { 1: 'Ana' },
  turmas: { 10: 'Português 8º ano' },
  aulas: { 100: { turma_id: 10, quando: '2026-11-30T15:00' } },
  matriculas: [],
  logsDeMatricula: [],
  presencas: [],
  pendencias: [],
  cobrancas: [],
  recebimentos: [],
  creditos: [],
  usosDeCredito: [],
}

describe('montarLinhaDoTempo', () => {
  it('matricula vira entrada e, com fim, saida', () => {
    const ev = montarLinhaDoTempo({
      ...vazio,
      matriculas: [{ id: 5, aluno_id: 1, turma_id: 10, data_inicio: '2026-10-05', data_fim: '2026-12-02', flag_reposicao: false, criada_em: '2026-10-05T10:00' }],
    })
    expect(ev.map((e) => [e.quando, e.tipo, e.titulo])).toEqual([
      ['2026-12-02', 'matricula', 'Saiu da turma Português 8º ano'],
      ['2026-10-05', 'matricula', 'Entrou na turma Português 8º ano'],
    ])
    expect(ev[0].aluno).toBe('Ana')
    expect(ev[0].href).toBe('/turmas/10')
  })

  it('matricula de reposicao vira um evento so, na data', () => {
    const ev = montarLinhaDoTempo({
      ...vazio,
      matriculas: [{ id: 5, aluno_id: 1, turma_id: 10, data_inicio: '2026-11-16', data_fim: '2026-11-16', flag_reposicao: true, criada_em: '2026-11-05T19:34' }],
    })
    expect(ev).toHaveLength(1)
    expect(ev[0].titulo).toBe('Reposição na turma Português 8º ano')
  })

  it('log de exclusao e de alteracao de matricula mostram quem fez', () => {
    const ev = montarLinhaDoTempo({
      ...vazio,
      logsDeMatricula: [
        { acao: 'excluir_matricula', usuario: 'kelly@x', criado_em: '2026-11-16T20:25', antes: { aluno_id: 1, turma_id: 10, data_inicio: '2026-10-05', data_fim: null }, depois: null },
        { acao: 'alterar_matricula', usuario: 'kelly@x', criado_em: '2026-11-17T09:00', antes: { aluno_id: 1, turma_id: 10, data_inicio: '2026-10-05', data_fim: null }, depois: { aluno_id: 1, turma_id: 10, data_inicio: '2026-10-05', data_fim: '2026-11-16' } },
      ],
    })
    expect(ev[0].titulo).toBe('Matrícula alterada na turma Português 8º ano')
    expect(ev[0].detalhe).toBe('Período: 05/10/2026 a (sem fim) → 05/10/2026 a 16/11/2026 · por kelly@x')
    expect(ev[1].titulo).toBe('Matrícula excluída da turma Português 8º ano')
    expect(ev[1].detalhe).toBe('Período era 05/10/2026 a (sem fim) · por kelly@x')
  })

  it('presenca e falta usam a data da aula', () => {
    const ev = montarLinhaDoTempo({
      ...vazio,
      presencas: [
        { aluno_id: 1, aula_id: 100, presente: true },
        { aluno_id: 1, aula_id: 100, presente: false },
      ],
    })
    expect(ev.map((e) => [e.quando, e.titulo])).toEqual([
      ['2026-11-30T15:00', 'Presença em Português 8º ano'],
      ['2026-11-30T15:00', 'Falta em Português 8º ano'],
    ])
    expect(ev[0].tipo).toBe('aula')
  })

  it('aviso e reposicao trazem o status', () => {
    const ev = montarLinhaDoTempo({
      ...vazio,
      pendencias: [{ aluno_id: 1, aula_origem_id: 100, origem: 'Aviso', status: 'Pendente', aula_reposicao_id: null }],
    })
    expect(ev[0]).toMatchObject({ quando: '2026-11-30T15:00', tipo: 'reposicao', titulo: 'Avisou que não vem em Português 8º ano', detalhe: 'Reposição: Pendente' })
  })

  it('cobranca mostra o mes, o valor do aluno e o status com o nome da tela', () => {
    const ev = montarLinhaDoTempo({
      ...vazio,
      cobrancas: [{ id: 7, mes_referencia: '2026-11-01', criada_em: '2026-12-01T08:00', status: 'Quitada', valor_total: 30000, valorDosAlunos: 12000 }],
    })
    expect(ev[0]).toMatchObject({ tipo: 'financeiro', titulo: 'Cobrança de 11/2026 gerada', detalhe: 'R$ 120,00 deste aluno, de R$ 300,00 · Paga', href: '/cobrancas/7' })
  })

  it('recebimento, credito e uso de credito', () => {
    const ev = montarLinhaDoTempo({
      ...vazio,
      recebimentos: [{ cobranca_id: 7, mes_referencia: '2026-11-01', valor: 30000, data: '2026-12-05', forma: 'Pix' }],
      creditos: [{ id: 3, aluno_id: 1, valor: 5000, descricao: 'Aula não cobrada', criada_em: '2026-12-02T10:00' }],
      usosDeCredito: [{ credito_id: 3, tipo: 'Abatimento', valor: 5000, data: '2026-12-06' }],
    })
    expect(ev.map((e) => [e.quando, e.titulo, e.detalhe])).toEqual([
      ['2026-12-06', 'Crédito usado: Abatimento', 'R$ 50,00'],
      ['2026-12-05', 'Pagamento recebido', 'R$ 300,00 (Pix) · cobrança de 11/2026'],
      ['2026-12-02T10:00', 'Crédito gerado', 'R$ 50,00 · Aula não cobrada'],
    ])
    expect(ev[2].aluno).toBe('Ana')
  })
})
