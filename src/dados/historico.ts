import 'server-only'
import { clienteServidor } from './cliente'
import { lerTudo } from './cobrancas'
import { agoraNaEscola } from '@/dominio/agenda/relogio'
import { deNumeric } from '@/dominio/dinheiro'
import {
  montarLinhaDoTempo,
  type EventoDoHistorico,
  type FontesDoHistorico,
} from '@/dominio/historico/linha-do-tempo'

/**
 * Junta o historico (dominio/historico/linha-do-tempo.ts) de um aluno ou de
 * todos os filhos de um responsavel. So leitura, pela sessao da gestora.
 */
export async function historicoDe(
  quem: { aluno: number } | { responsavel: number },
): Promise<EventoDoHistorico[]> {
  const db = await clienteServidor()

  const { data: alunosRows } =
    'aluno' in quem
      ? await db.from('alunos').select('id, nome').eq('id', quem.aluno)
      : await db.from('alunos').select('id, nome').eq('responsavel_id', quem.responsavel)
  const alunos = (alunosRows ?? []) as { id: number; nome: string }[]
  const ids = alunos.map((a) => a.id)

  // Timestamp real (created_at) vai para o relogio da escola; aula e gravada
  // com o horario de parede, entao basta cortar (ver agoraNaEscola).
  const local = (ts: string) => agoraNaEscola(new Date(ts))
  const semAlunos = ids.length === 0

  const [matriculas, logs, presencas, pendencias, itens] = semAlunos
    ? [[], [], [], [], []]
    : await Promise.all([
        lerTudo((de, ate) =>
          db.from('matriculas').select('id, aluno_id, turma_id, data_inicio, data_fim, flag_reposicao, created_at').in('aluno_id', ids).order('id').range(de, ate),
        ),
        lerTudo((de, ate) =>
          db
            .from('logs_operacionais')
            .select('acao, usuario, criado_em, detalhe')
            .eq('entidade', 'matriculas')
            .in('detalhe->antes->>aluno_id', ids.map(String))
            .order('id')
            .range(de, ate),
        ),
        lerTudo((de, ate) => db.from('presencas').select('aluno_id, aula_id, presente').in('aluno_id', ids).order('id').range(de, ate)),
        lerTudo((de, ate) =>
          db.from('pendencias_reposicao').select('aluno_id, aula_origem_id, origem, status, aula_reposicao_id').in('aluno_id', ids).order('id').range(de, ate),
        ),
        lerTudo((de, ate) => db.from('itens_cobranca').select('cobranca_id, valor_final').in('aluno_id', ids).order('id').range(de, ate)),
      ])

  // Cobrancas: do aluno, as que tem item dele (com a parte dele); do
  // responsavel, todas as dele.
  const parte = new Map<number, number>()
  for (const i of itens as { cobranca_id: number; valor_final: string }[]) {
    parte.set(i.cobranca_id, (parte.get(i.cobranca_id) ?? 0) + deNumeric(i.valor_final))
  }
  const cobrancasRows = (
    'aluno' in quem
      ? parte.size === 0
        ? []
        : (await db.from('cobrancas').select('id, mes_referencia, created_at, status, valor_total').in('id', [...parte.keys()])).data ?? []
      : (await db.from('cobrancas').select('id, mes_referencia, created_at, status, valor_total').eq('responsavel_id', quem.responsavel)).data ?? []
  ) as { id: number; mes_referencia: string; created_at: string; status: string; valor_total: string }[]
  const cobrancaIds = cobrancasRows.map((c) => c.id)
  const mesDa = new Map(cobrancasRows.map((c) => [c.id, c.mes_referencia]))

  const [recebimentos, creditos] = await Promise.all([
    cobrancaIds.length === 0
      ? []
      : ((await db.from('recebimentos').select('cobranca_id, valor_recebido, data_recebimento, forma_pagamento').in('cobranca_id', cobrancaIds)).data ?? []),
    (
      await ('aluno' in quem
        ? db.from('creditos').select('id, aluno_id, valor, descricao, created_at').eq('aluno_id', quem.aluno)
        : db.from('creditos').select('id, aluno_id, valor, descricao, created_at').eq('responsavel_id', quem.responsavel))
    ).data ?? [],
  ])
  const creditoIds = (creditos as { id: number }[]).map((c) => c.id)
  const usos =
    creditoIds.length === 0
      ? []
      : ((await db.from('usos_credito').select('credito_id, tipo, valor, data').in('credito_id', creditoIds)).data ?? [])

  // Aulas citadas por presenca e reposicao, em lotes (a URL tem limite).
  const pend = pendencias as FontesDoHistorico['pendencias']
  const aulaIds = [
    ...new Set([
      ...(presencas as { aula_id: number }[]).map((p) => p.aula_id),
      ...pend.map((p) => p.aula_origem_id),
      ...pend.flatMap((p) => (p.aula_reposicao_id ? [p.aula_reposicao_id] : [])),
    ]),
  ]
  const aulas: FontesDoHistorico['aulas'] = {}
  for (let i = 0; i < aulaIds.length; i += 200) {
    const { data } = await db.from('aulas').select('id, turma_id, data_hora_inicio').in('id', aulaIds.slice(i, i + 200))
    for (const a of (data ?? []) as { id: number; turma_id: number; data_hora_inicio: string }[]) {
      aulas[a.id] = { turma_id: a.turma_id, quando: String(a.data_hora_inicio).slice(0, 16) }
    }
  }

  const logsDeMatricula = (logs as { acao: string; usuario: string | null; criado_em: string; detalhe: { antes: never; depois?: never } }[]).map(
    (l) => ({ acao: l.acao, usuario: l.usuario, criado_em: local(l.criado_em), antes: l.detalhe.antes, depois: l.detalhe.depois ?? null }),
  ) as FontesDoHistorico['logsDeMatricula']

  const turmaIds = [
    ...new Set([
      ...(matriculas as { turma_id: number }[]).map((m) => m.turma_id),
      ...Object.values(aulas).map((a) => a.turma_id),
      ...logsDeMatricula.flatMap((l) => [l.antes.turma_id, ...(l.depois ? [l.depois.turma_id] : [])]),
    ]),
  ]
  const turmas: Record<number, string> = {}
  for (let i = 0; i < turmaIds.length; i += 200) {
    const { data } = await db.from('turmas').select('id, nome').in('id', turmaIds.slice(i, i + 200))
    for (const t of (data ?? []) as { id: number; nome: string }[]) turmas[t.id] = t.nome
  }

  return montarLinhaDoTempo({
    alunos: Object.fromEntries(alunos.map((a) => [a.id, a.nome])),
    turmas,
    aulas,
    matriculas: (matriculas as (FontesDoHistorico['matriculas'][number] & { created_at: string })[]).map((m) => ({
      ...m,
      criada_em: local(m.created_at),
    })),
    logsDeMatricula,
    presencas: presencas as FontesDoHistorico['presencas'],
    pendencias: pend,
    cobrancas: cobrancasRows.map((c) => ({
      id: c.id,
      mes_referencia: c.mes_referencia,
      criada_em: local(c.created_at),
      status: c.status,
      valor_total: deNumeric(c.valor_total),
      valorDosAlunos: 'aluno' in quem ? (parte.get(c.id) ?? 0) : deNumeric(c.valor_total),
    })),
    recebimentos: (recebimentos as { cobranca_id: number; valor_recebido: string; data_recebimento: string; forma_pagamento: string | null }[]).map((r) => ({
      cobranca_id: r.cobranca_id,
      mes_referencia: mesDa.get(r.cobranca_id) ?? '',
      valor: deNumeric(r.valor_recebido),
      data: String(r.data_recebimento).slice(0, 10),
      forma: r.forma_pagamento,
    })),
    creditos: (creditos as { id: number; aluno_id: number | null; valor: string; descricao: string | null; created_at: string }[]).map((c) => ({
      id: c.id,
      aluno_id: c.aluno_id,
      valor: deNumeric(c.valor),
      descricao: c.descricao,
      criada_em: local(c.created_at),
    })),
    usosDeCredito: (usos as { credito_id: number; tipo: string; valor: string; data: string }[]).map((u) => ({
      credito_id: u.credito_id,
      tipo: u.tipo,
      valor: deNumeric(u.valor),
      data: String(u.data).slice(0, 10),
    })),
  })
}
