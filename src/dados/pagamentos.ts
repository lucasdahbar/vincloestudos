import 'server-only'
import { clienteServidor } from './cliente'
import { carregarModelos } from './mensagens-modelo'
import { deNumeric, paraNumeric, type Centavos } from '@/dominio/dinheiro'
import { lerTudo } from './cobrancas'
import { carregarVigencias } from './vigencias'
import { calcularFechamento } from '@/dominio/pagamentos/fechamento'
import {
  classificarPelaCobranca,
  parteDaAulaOriginal,
  parteDaReposicao,
  type CandidataAoPagamento,
  type ParteCobrada,
} from '@/dominio/pagamentos/base-cobrada'
import {
  saldoEStatusDaConta,
  statusAposDesfazerBaixa,
  validarBaixa,
  validarDesfazerBaixa,
  type Baixa,
} from '@/dominio/pagamentos/baixa'
import { FUSO } from '@/dominio/agenda/evento-google'
import { rascunhoBateComFechamento } from '@/dominio/pagamentos/rascunho'
import { podeCancelarContaPagar, type StatusContaPagar } from '@/dominio/cobrancas/cancelamento'
import { gerarRelatorioFechamento, type LinhaRelatorio } from '@/dominio/pagamentos/relatorio'

/** Cobrança que vale para o pagamento do professor: a que a gestora confirmou. */
const parteDaCobranca = (
  itens: Map<string, { status: string; valor: Centavos }>,
  aulaId: number,
  alunoId: number,
): ParteCobrada => {
  const i = itens.get(`${aulaId}:${alunoId}`)
  if (!i) return { situacao: 'nenhuma', valor: 0 }
  return { situacao: i.status === 'Rascunho' ? 'rascunho' : 'confirmada', valor: i.valor }
}

type DiferencaDoPagamento = { destino: 'Complementar' | 'Crédito'; valor: Centavos; item: { status: string; valor: Centavos } | null }

/**
 * Troca de servico em aula ja paga (Julio, 24/11/2026): a base do professor
 * acompanha. A complementar soma quando confirmada (ate la a aula espera, como
 * qualquer aula sem cobranca); o credito ja devolvido a familia subtrai.
 */
const partesDaDiferenca = (
  diferencas: Map<string, DiferencaDoPagamento[]>,
  aulaId: number,
  alunoId: number,
): ParteCobrada[] =>
  (diferencas.get(`${aulaId}:${alunoId}`) ?? []).map((d) =>
    d.destino === 'Crédito'
      ? { situacao: 'confirmada', valor: d.valor }
      : d.item
        ? { situacao: d.item.status === 'Rascunho' ? 'rascunho' : 'confirmada', valor: d.item.valor }
        : { situacao: 'nenhuma', valor: 0 },
  )

function emGrupos<T>(lista: T[], tamanho = 100): T[][] {
  return Array.from({ length: Math.ceil(lista.length / tamanho) }, (_, i) =>
    lista.slice(i * tamanho, (i + 1) * tamanho),
  )
}

/**
 * Levanta o que o professor tem a receber até a data.
 *
 * Pedido do tio (13/10/2026): a base é o valor EFETIVAMENTE COBRADO da aula
 * (item de cobrança confirmada, com o desconto que a gestora deu), não o do
 * cadastro do serviço. Entra a aula com presença confirmada e cobrança
 * confirmada; a que ainda não tem cobrança confirmada vem à parte, em
 * `aguardando`, como lembrete para a gestora fechar a cobrança. O percentual
 * continua o vigente na data da aula.
 *
 * Só conta presença de aula Realizada. (Chamada reaberta pelo link continua
 * Realizada: a gestora deve fechar o pagamento depois que o professor corrigir.)
 * Tudo é lido paginado e filtrado no banco — antes vinha toda
 * presença de todos os professores, e o limite de mil linhas do Supabase
 * cortaria a lista calado.
 *
 * Etapa 2 (29/10/2026): o professor é o da aula, não o da turma no dia do
 * fechamento — trocar o professor da turma não leva as aulas já dadas.
 *
 * P2 (Rodada 2): só existe "até". P1 garante que presença já reservada por
 * outro fechamento não entra de novo.
 */
export async function previaFechamento(professorId: number, ate: string) {
  const supabase = await clienteServidor()
  const limite = `${ate}T23:59:59`

  const presencas = (await lerTudo((a, b) =>
    supabase
      .from('presencas')
      .select(`
        id, flag_reposicao, aluno_id,
        aluno:alunos!aluno_id (nome),
        aula:aulas!aula_id!inner (
          id, data_hora_inicio, status, professor_id, servico_id,
          turma:turmas!turma_id!inner (id, nome)
        )
      `)
      .eq('presente', true)
      // P1: presença já reservada por um fechamento não volta, mesmo que
      // aquele fechamento ainda esteja Pendente.
      .is('conta_pagar_id', null)
      .eq('aula.status', 'Realizada')
      .eq('aula.professor_id', professorId)
      .lte('aula.data_hora_inicio', limite)
      .order('id')
      .range(a, b),
  )) as unknown as {
    id: number
    flag_reposicao: boolean
    aluno_id: number
    aluno: { nome: string } | null
    aula: { id: number; data_hora_inicio: string; servico_id: number; turma: { id: number; nome: string } }
  }[]

  const desistencias = await desistenciasAPagar(professorId, limite)

  // As reposições: quem repõe uma aula tem pendência apontando para ela. Pela
  // pendência, e não pela marca da matrícula: a reposição na própria turma do
  // aluno não tem matrícula de reposição.
  const aulasDasPresencas = [...new Set(presencas.map((p) => p.aula.id))]
  const reposicoes = new Map<string, { aula_id: number; dia: string; servico_id: number; credito: Centavos }>()
  for (const grupo of emGrupos(aulasDasPresencas)) {
    const linhas = (await lerTudo((a, b) =>
      supabase
        .from('pendencias_reposicao')
        .select('id, aluno_id, aula_origem_id, aula_reposicao_id, aula_origem:aulas!aula_origem_id (data_hora_referencia, servico_id), credito:creditos!credito_diferenca_id (valor)')
        .in('aula_reposicao_id', grupo)
        .neq('status', 'Desistida')
        .order('id')
        .range(a, b),
    )) as unknown as {
      aluno_id: number
      aula_origem_id: number
      aula_reposicao_id: number
      aula_origem: { data_hora_referencia: string; servico_id: number } | null
      credito: { valor: string } | null
    }[]
    for (const r of linhas) {
      reposicoes.set(`${r.aula_reposicao_id}:${r.aluno_id}`, {
        aula_id: r.aula_origem_id,
        // O mes de cobranca e o da data de referencia (aula remarcada).
        dia: String(r.aula_origem?.data_hora_referencia ?? '').slice(0, 10),
        servico_id: r.aula_origem?.servico_id ?? 0,
        // Reposicao mais barata (24/11/2026): a diferenca devolvida a familia
        // sai da base, como o credito da troca de servico.
        credito: r.credito ? deNumeric(r.credito.valor) : 0,
      })
    }
  }

  // Os itens de cobrança de todas as aulas envolvidas: a própria, a original
  // da reposição e a da desistência.
  const aulasDosItens = new Set<number>([
    ...aulasDasPresencas,
    ...[...reposicoes.values()].map((r) => r.aula_id),
    ...desistencias.map((d) => d.aula_origem_id),
  ])
  const itens = new Map<string, { status: string; valor: Centavos }>()
  const itensDaDiferenca = new Map<number, { status: string; valor: Centavos }>()
  const diferencas = new Map<string, DiferencaDoPagamento[]>()
  for (const grupo of emGrupos([...aulasDosItens])) {
    const [linhas, lidas] = await Promise.all([
      lerTudo((a, b) =>
        supabase
          .from('itens_cobranca')
          .select('id, aula_id, aluno_id, diferenca_id, valor_final, cobranca:cobrancas!inner (status)')
          .in('aula_id', grupo)
          .order('id')
          .range(a, b),
      ),
      lerTudo((a, b) =>
        supabase
          .from('diferencas_servico')
          .select('id, aula_id, aluno_id, valor, destino')
          .in('aula_id', grupo)
          .in('destino', ['Complementar', 'Crédito'])
          .order('id')
          .range(a, b),
      ),
    ])
    for (const i of linhas as unknown as {
      aula_id: number
      aluno_id: number
      diferenca_id: number | null
      valor_final: string
      cobranca: { status: string }
    }[]) {
      const parte = { status: i.cobranca.status, valor: deNumeric(i.valor_final) }
      if (i.diferenca_id === null) itens.set(`${i.aula_id}:${i.aluno_id}`, parte)
      else itensDaDiferenca.set(i.diferenca_id, parte)
    }
    // Depois dos itens: a diferenca procura o item dela.
    for (const d of lidas as unknown as { id: number; aula_id: number; aluno_id: number; valor: string; destino: 'Complementar' | 'Crédito' }[]) {
      const k = `${d.aula_id}:${d.aluno_id}`
      diferencas.set(k, [
        ...(diferencas.get(k) ?? []),
        { destino: d.destino, valor: deNumeric(d.valor), item: itensDaDiferenca.get(d.id) ?? null },
      ])
    }
  }
  const daAula = (aulaId: number, alunoId: number) => [
    parteDaCobranca(itens, aulaId, alunoId),
    ...partesDaDiferenca(diferencas, aulaId, alunoId),
  ]

  const vigencias = await carregarVigencias()

  const candidatas: CandidataAoPagamento[] = [
    ...presencas.map((p): CandidataAoPagamento => {
      const dia = p.aula.data_hora_inicio.slice(0, 10)
      const origem = reposicoes.get(`${p.aula.id}:${p.aluno_id}`)
      return {
        presenca_id: p.id,
        pendencia_id: null,
        desistencia: false,
        aluno_id: p.aluno_id,
        aluno_nome: p.aluno?.nome ?? 'Aluno',
        turma_id: p.aula.turma.id,
        turma_nome: p.aula.turma.nome,
        data_aula: dia,
        flag_reposicao: p.flag_reposicao,
        percentual: vigencias.percentualProfessor(professorId, dia),
        // Reposição: o cobrado na aula original mais o da reposição. Reposição
        // marcada na matrícula, sem pendência, não tem como saber a original.
        // Original de outubro (cobrado fora do sistema) vale o serviço.
        cobrancas: origem
          ? [
              parteDaAulaOriginal(
                origem.dia,
                parteDaCobranca(itens, origem.aula_id, p.aluno_id),
                vigencias.valorServico(origem.servico_id, origem.dia),
              ),
              ...partesDaDiferenca(diferencas, origem.aula_id, p.aluno_id),
              // Sem nada a cobrar, a reposicao nao tem cobranca (30/11/2026):
              // conta como R$ 0,00 confirmado, para pagar na semana da aula.
              parteDaReposicao(
                parteDaCobranca(itens, p.aula.id, p.aluno_id),
                vigencias.valorServico(p.aula.servico_id, dia),
                vigencias.valorServico(origem.servico_id, origem.dia),
              ),
              ...partesDaDiferenca(diferencas, p.aula.id, p.aluno_id),
              ...(origem.credito > 0 ? [{ situacao: 'confirmada' as const, valor: -origem.credito }] : []),
            ]
          : p.flag_reposicao
            ? []
            : daAula(p.aula.id, p.aluno_id),
      }
    }),
    ...desistencias.map((d): CandidataAoPagamento => ({
      presenca_id: null,
      pendencia_id: d.pendencia_id,
      desistencia: true,
      aluno_id: d.aluno_id,
      aluno_nome: d.aluno_nome,
      turma_id: d.turma_id,
      turma_nome: d.turma_nome,
      data_aula: d.data_aula,
      flag_reposicao: false,
      percentual: vigencias.percentualProfessor(professorId, d.data_aula),
      cobrancas: daAula(d.aula_origem_id, d.aluno_id),
    })),
  ]

  const { pagaveis, desistencias: pagas, aguardando } = classificarPelaCobranca(candidatas)
  return { ...calcularFechamento(pagaveis, pagas), aguardando }
}

/**
 * Rodada 3: aulas que não aconteceram, mas que a gestora cobrou e decidiu pagar
 * ao professor da turma original ("desistência paga").
 *
 * A reserva contra pagar duas vezes é o próprio item: `pendencia_id` é UNIQUE
 * em itens_conta_pagar_professor, e cancelar a conta apaga os itens.
 */
async function desistenciasAPagar(professorId: number, limite: string) {
  const supabase = await clienteServidor()
  const [pendencias, jaPagas] = await Promise.all([
    lerTudo((a, b) =>
      supabase
        .from('pendencias_reposicao')
        .select(`
          id, aluno_id, aula_origem_id,
          aluno:alunos!aluno_id (nome),
          aula:aulas!aula_origem_id!inner (
            data_hora_inicio, professor_id,
            turma:turmas!turma_id!inner (id, nome)
          )
        `)
        .eq('status', 'Desistida')
        .eq('cobrar', true)
        .eq('pagar_professor', true)
        .eq('aula.professor_id', professorId)
        .lte('aula.data_hora_inicio', limite)
        .order('id')
        .range(a, b),
    ),
    lerTudo((a, b) =>
      supabase
        .from('itens_conta_pagar_professor')
        .select('id, pendencia_id, conta:contas_pagar_professor!inner (status)')
        .not('pendencia_id', 'is', null)
        // Etapa 7: o rascunho nao reserva nada (decisao 3).
        .neq('conta.status', 'Rascunho')
        .order('id')
        .range(a, b),
    ),
  ])
  const pagas = new Set(jaPagas.map((i) => i.pendencia_id as number))

  return (pendencias as unknown as {
    id: number
    aluno_id: number
    aula_origem_id: number
    aluno: { nome: string } | null
    aula: { data_hora_inicio: string; turma: { id: number; nome: string } }
  }[])
    .filter((p) => !pagas.has(p.id))
    .map((p) => ({
      pendencia_id: p.id,
      aluno_id: p.aluno_id,
      aluno_nome: p.aluno?.nome ?? 'Aluno',
      aula_origem_id: p.aula_origem_id,
      turma_id: p.aula.turma.id,
      turma_nome: p.aula.turma.nome,
      data_aula: p.aula.data_hora_inicio.slice(0, 10),
    }))
}

/** Apaga o rascunho do professor: itens e conta. Nada foi reservado. */
async function apagarRascunhos(professorId: number): Promise<string | null> {
  const supabase = await clienteServidor()
  const { data: rascunhos, error } = await supabase
    .from('contas_pagar_professor')
    .select('id')
    .eq('professor_id', professorId)
    .eq('status', 'Rascunho')
  if (error) return error.message
  const ids = (rascunhos ?? []).map((r) => r.id as number)
  if (ids.length === 0) return null
  const { error: erroItens } = await supabase.from('itens_conta_pagar_professor').delete().in('conta_pagar_id', ids)
  if (erroItens) return erroItens.message
  const { error: erroContas } = await supabase
    .from('contas_pagar_professor')
    .delete()
    .in('id', ids)
    .eq('status', 'Rascunho')
  return erroContas?.message ?? null
}

/**
 * Revisao de 30/10/2026: a presenca (ou a desistencia) pode estar no rascunho
 * de OUTRO professor — o professor da aula foi corrigido depois (decisao 7),
 * o que o rascunho deixa fazer. O unique de presenca_id/pendencia_id, que
 * protege a conta confirmada, barraria este rascunho. O outro perde o item;
 * confirmar la calcula tudo de novo e refaz o rascunho de qualquer jeito.
 */
async function soltarDeOutrosRascunhos(presencas: number[], pendencias: number[]): Promise<string | null> {
  const supabase = await clienteServidor()
  const presos: { id: number; conta_pagar_id: number }[] = []
  for (const [coluna, ids] of [['presenca_id', presencas], ['pendencia_id', pendencias]] as const) {
    for (const grupo of emGrupos(ids)) {
      const { data, error } = await supabase
        .from('itens_conta_pagar_professor')
        .select('id, conta_pagar_id, conta:contas_pagar_professor!inner (status)')
        .in(coluna, grupo)
        .eq('conta.status', 'Rascunho')
      if (error) return error.message
      presos.push(...(data ?? []).map((i) => ({ id: i.id as number, conta_pagar_id: i.conta_pagar_id as number })))
    }
  }
  if (presos.length === 0) return null

  const { error } = await supabase.from('itens_conta_pagar_professor').delete().in('id', presos.map((i) => i.id))
  if (error) return error.message
  for (const contaId of new Set(presos.map((i) => i.conta_pagar_id))) {
    const { data: itens } = await supabase
      .from('itens_conta_pagar_professor')
      .select('valor_professor')
      .eq('conta_pagar_id', contaId)
    const total = (itens ?? []).reduce((s, i) => s + deNumeric(i.valor_professor), 0)
    await supabase.from('contas_pagar_professor').update({ valor_total: paraNumeric(total) }).eq('id', contaId)
  }
  return null
}

/**
 * Decisao 3 do Julio (28/10/2026): gerar a conta do professor cria um
 * RASCUNHO, como a cobranca, e gerar de novo o refaz. O rascunho nao reserva
 * as presencas, entao nao trava a aula: so `confirmarContaPagar` reserva.
 */
export async function gerarContaPagar(
  professorId: number,
  ate: string,
  usuario: string,
): Promise<{ ok: boolean; erros?: string[]; id?: number; valor?: Centavos }> {
  const supabase = await clienteServidor()

  // O rascunho anterior sai antes: as desistencias dele ficariam de fora.
  const erroApagar = await apagarRascunhos(professorId)
  if (erroApagar) return { ok: false, erros: [erroApagar] }

  const fechamento = await previaFechamento(professorId, ate)

  if (fechamento.itens.length === 0) {
    return {
      ok: false,
      erros: [
        fechamento.aguardando.length > 0
          ? `Nenhuma aula com cobrança confirmada até esta data. ${fechamento.aguardando.length} aula(s) com presença esperam a cobrança ser confirmada.`
          : 'Nenhuma aula a pagar até esta data (presença confirmada ou desistência paga).',
      ],
    }
  }

  const erroSoltar = await soltarDeOutrosRascunhos(
    fechamento.itens.flatMap((i) => (i.presenca_id ? [i.presenca_id] : [])),
    fechamento.itens.flatMap((i) => (i.pendencia_id ? [i.pendencia_id] : [])),
  )
  if (erroSoltar) return { ok: false, erros: [erroSoltar] }

  // O periodo_inicio deixa de ser escolhido pela gestora (P2), mas continua
  // gravado: e o que o relatorio e o historico usam para dizer o que a conta
  // cobriu. Vem da aula mais antiga que entrou.
  const primeiraAula = fechamento.itens[0].data_aula

  const { data: conta, error } = await supabase
    .from('contas_pagar_professor')
    .insert({
      professor_id: professorId,
      periodo_inicio: primeiraAula,
      periodo_fim: ate,
      valor_total: paraNumeric(fechamento.valor_total),
      status: 'Rascunho',
    })
    .select('id')
    .single()

  if (error) return { ok: false, erros: [error.message] }

  const { error: erroItens } = await supabase.from('itens_conta_pagar_professor').insert(
    fechamento.itens.map((i) => ({
      conta_pagar_id: conta.id,
      presenca_id: i.presenca_id,
      pendencia_id: i.pendencia_id,
      aluno_id: i.aluno_id,
      turma_id: i.turma_id,
      data_aula: i.data_aula,
      valor_servico: paraNumeric(i.valor_servico),
      percentual_aplicado: i.percentual_aplicado,
      valor_professor: paraNumeric(i.valor_professor),
    })),
  )

  if (erroItens) {
    await supabase.from('contas_pagar_professor').delete().eq('id', conta.id)
    return { ok: false, erros: [erroItens.message] }
  }

  await supabase.from('logs_operacionais').insert({
    acao: 'gerar_rascunho_pagamento',
    entidade: 'contas_pagar_professor',
    entidade_id: conta.id,
    usuario,
    detalhe: {
      professor_id: professorId,
      ate,
      presencas: fechamento.itens.length,
      valor: fechamento.valor_total,
    },
  })

  return { ok: true, id: conta.id, valor: fechamento.valor_total }
}

/**
 * Decisao 3: confirmar o rascunho. O fechamento e calculado de novo; se nao
 * bater com o rascunho (chamada corrigida, cobranca mudada, aviso cancelado),
 * o rascunho e refeito e a gestora confere outra vez. Batendo, a conta vira
 * Pendente e as presencas sao reservadas: so agora a aula trava (P1).
 */
export async function confirmarContaPagar(
  contaId: number,
  usuario: string,
): Promise<{ ok: true } | { ok: false; erros: string[]; novoId?: number }> {
  const supabase = await clienteServidor()
  const { data: conta } = await supabase
    .from('contas_pagar_professor')
    .select('id, professor_id, periodo_fim, status')
    .eq('id', contaId)
    .maybeSingle()
  if (!conta) return { ok: false, erros: ['Conta a pagar não encontrada.'] }
  if (conta.status !== 'Rascunho') return { ok: false, erros: ['Esta conta já foi confirmada.'] }

  const { data: itens, error: erroItens } = await supabase
    .from('itens_conta_pagar_professor')
    .select('presenca_id, pendencia_id, valor_professor')
    .eq('conta_pagar_id', contaId)
  if (erroItens) return { ok: false, erros: [erroItens.message] }

  const fechamento = await previaFechamento(conta.professor_id, String(conta.periodo_fim))
  const bate = rascunhoBateComFechamento(
    (itens ?? []).map((i) => ({
      presenca_id: i.presenca_id,
      pendencia_id: i.pendencia_id,
      valor_professor: deNumeric(i.valor_professor),
    })),
    fechamento.itens,
  )
  if (!bate) {
    const r = await gerarContaPagar(conta.professor_id, String(conta.periodo_fim), usuario)
    return {
      ok: false,
      erros: [
        r.ok
          ? 'Algo mudou desde o rascunho (chamada, cobrança ou aviso). Ele foi refeito: confira e confirme de novo.'
          : `Algo mudou desde o rascunho, e ele não pôde ser refeito: ${(r.erros ?? []).join(' ')}`,
      ],
      novoId: r.id,
    }
  }

  const { data: confirmadas, error } = await supabase
    .from('contas_pagar_professor')
    .update({ status: 'Pendente' })
    .eq('id', contaId)
    .eq('status', 'Rascunho')
    .select('id')
  if (error) return { ok: false, erros: [error.message] }
  if (!confirmadas || confirmadas.length === 0) return { ok: false, erros: ['Esta conta já foi confirmada.'] }

  // P1: a reserva, so das presencas ainda livres. Se outra conta pegou alguma
  // no meio, volta tudo ao rascunho em vez de pagar pela metade.
  const presencas = (itens ?? []).flatMap((i) => (i.presenca_id ? [i.presenca_id as number] : []))
  if (presencas.length > 0) {
    const { data: reservadas, error: erroReserva } = await supabase
      .from('presencas')
      .update({ conta_pagar_id: contaId })
      .is('conta_pagar_id', null)
      .in('id', presencas)
      .select('id')
    if (erroReserva || (reservadas ?? []).length !== presencas.length) {
      await supabase.from('presencas').update({ conta_pagar_id: null }).eq('conta_pagar_id', contaId)
      await supabase.from('contas_pagar_professor').update({ status: 'Rascunho' }).eq('id', contaId)
      return {
        ok: false,
        erros: [
          erroReserva
            ? `Falha ao reservar as presenças: ${erroReserva.message}`
            : 'Alguma presença já está em outra conta. Gere o rascunho de novo.',
        ],
      }
    }
  }

  await supabase.from('logs_operacionais').insert({
    acao: 'confirmar_conta_pagar',
    entidade: 'contas_pagar_professor',
    entidade_id: contaId,
    usuario,
    detalhe: { presencas: presencas.length, valor: fechamento.valor_total },
  })
  return { ok: true }
}

/** Decisao 3: o rascunho sai inteiro; nada estava reservado. */
export async function descartarRascunhoDePagamento(contaId: number): Promise<{ ok: boolean; motivo?: string }> {
  const supabase = await clienteServidor()
  const { data: conta } = await supabase
    .from('contas_pagar_professor')
    .select('status')
    .eq('id', contaId)
    .maybeSingle()
  if (!conta) return { ok: false, motivo: 'Conta a pagar não encontrada.' }
  if (conta.status !== 'Rascunho') return { ok: false, motivo: 'Só um rascunho pode ser descartado.' }
  const { error: erroItens } = await supabase.from('itens_conta_pagar_professor').delete().eq('conta_pagar_id', contaId)
  if (erroItens) return { ok: false, motivo: erroItens.message }
  const { error } = await supabase.from('contas_pagar_professor').delete().eq('id', contaId).eq('status', 'Rascunho')
  return error ? { ok: false, motivo: error.message } : { ok: true }
}

export async function listarContasPagar(filtros: { professorId?: number; status?: string } = {}) {
  const supabase = await clienteServidor()
  let consulta = supabase
    .from('contas_pagar_professor')
    .select('id, professor_id, periodo_inicio, periodo_fim, valor_total, status, data_pagamento, professor:professores!professor_id (id, nome)')

  if (filtros.professorId) consulta = consulta.eq('professor_id', filtros.professorId)
  if (filtros.status) consulta = consulta.eq('status', filtros.status)

  const { data } = await consulta.order('periodo_inicio', { ascending: false })

  return ((data ?? []) as unknown as {
    id: number
    professor_id: number
    periodo_inicio: string
    periodo_fim: string
    valor_total: string
    status: string
    data_pagamento: string | null
    professor: { id: number; nome: string } | null
  }[]).map((c) => ({ ...c, valor_total: deNumeric(c.valor_total) }))
}

export interface EntradaBaixa extends Baixa {
  data: string
  forma_pagamento: string | null
  observacao: string | null
}

/**
 * P3 e P4 (Rodada 2): dá baixa numa conta a pagar, com suporte a valor parcial
 * e a pagamento feito fora da conta da empresa.
 *
 * Cada baixa é uma linha própria, como os recebimentos do lado das cobranças —
 * um `update` no status perderia o histórico de quem pagou o quê e quando, que
 * é justamente o que P4 quer poder relatar depois.
 */
export async function registrarBaixa(
  contaId: number,
  entrada: EntradaBaixa,
  usuario: string,
): Promise<{ ok: boolean; erros?: string[] }> {
  const supabase = await clienteServidor()

  const [{ data: conta }, { data: baixas }] = await Promise.all([
    supabase
      .from('contas_pagar_professor')
      .select('id, valor_total, status')
      .eq('id', contaId)
      .maybeSingle(),
    supabase.from('baixas_conta_pagar').select('valor').eq('conta_pagar_id', contaId),
  ])

  if (!conta) return { ok: false, erros: ['Conta a pagar não encontrada.'] }
  if (conta.status === 'Cancelada') {
    return { ok: false, erros: ['Esta conta foi cancelada e não recebe pagamento.'] }
  }
  if (conta.status === 'Rascunho') {
    return { ok: false, erros: ['Confirme o rascunho antes de registrar o pagamento.'] }
  }

  const total = deNumeric(conta.valor_total)
  const jaPago = (baixas ?? []).reduce((s, b) => s + deNumeric(b.valor), 0)

  const erros = validarBaixa(entrada, total - jaPago)
  if (erros.length > 0) return { ok: false, erros }

  const { error } = await supabase.from('baixas_conta_pagar').insert({
    conta_pagar_id: contaId,
    valor: paraNumeric(entrada.valor),
    data: entrada.data,
    origem: entrada.origem,
    conta_id: entrada.conta_id,
    responsavel_id: entrada.responsavel_id,
    forma_pagamento: entrada.forma_pagamento,
    observacao: entrada.observacao,
    registrado_por: usuario,
  })

  if (error) return { ok: false, erros: [error.message] }

  const { saldo, status } = saldoEStatusDaConta(
    total,
    [...(baixas ?? []).map((b) => deNumeric(b.valor)), entrada.valor],
    conta.status as StatusContaPagar,
  )

  await supabase
    .from('contas_pagar_professor')
    .update({
      status,
      // A data de pagamento só faz sentido quando a conta fecha.
      data_pagamento: saldo === 0 ? entrada.data : null,
      conta_id: entrada.origem === 'Conta própria' ? entrada.conta_id : null,
    })
    .eq('id', contaId)

  await supabase.from('logs_operacionais').insert({
    acao: 'pagar_professor',
    entidade: 'contas_pagar_professor',
    entidade_id: contaId,
    usuario,
    detalhe: {
      valor: entrada.valor,
      data: entrada.data,
      origem: entrada.origem,
      conta_id: entrada.conta_id,
      responsavel_id: entrada.responsavel_id,
      status_resultante: status,
    },
  })

  return { ok: true }
}

/** As baixas já lançadas numa conta a pagar. */
export async function baixasDaConta(contaId: number) {
  const supabase = await clienteServidor()
  const { data } = await supabase
    .from('baixas_conta_pagar')
    .select('id, valor, data, origem, forma_pagamento, observacao, conta:contas!conta_id (nome), responsavel:responsaveis!responsavel_id (nome)')
    .eq('conta_pagar_id', contaId)
    .order('data')

  return ((data ?? []) as unknown as {
    id: number
    valor: string
    data: string
    origem: string
    forma_pagamento: string | null
    observacao: string | null
    conta: { nome: string } | null
    responsavel: { nome: string } | null
  }[]).map((b) => ({ ...b, valor: deNumeric(b.valor) }))
}

/**
 * Desfaz uma baixa lançada errada (30/11/2026). Mesmo padrão do cancelamento de
 * recebimento: a linha sai e vai inteira para o log, que guarda o histórico.
 * Depois, a gestora lança de novo, certo.
 */
export async function desfazerBaixa(
  baixaId: number,
  usuario: string,
): Promise<{ ok: boolean; erros?: string[]; contaId?: number }> {
  const supabase = await clienteServidor()

  const { data: baixa } = await supabase
    .from('baixas_conta_pagar')
    .select('*, conta:contas_pagar_professor!conta_pagar_id (id, valor_total, status)')
    .eq('id', baixaId)
    .maybeSingle()
  if (!baixa) return { ok: false, erros: ['Pagamento não encontrado. Ele pode já ter sido desfeito.'] }

  const conta = baixa.conta as unknown as { id: number; valor_total: string; status: string }
  const hoje = new Date().toLocaleDateString('en-CA', { timeZone: FUSO })
  const erros = validarDesfazerBaixa(baixa.data, hoje)
  if (erros.length > 0) return { ok: false, erros }

  const { error } = await supabase.from('baixas_conta_pagar').delete().eq('id', baixaId)
  if (error) return { ok: false, erros: [error.message] }

  // Lê o que sobrou depois de apagar: outra baixa lançada no meio entra na conta.
  const { data: restantes } = await supabase
    .from('baixas_conta_pagar')
    .select('valor, data, origem, conta_id')
    .eq('conta_pagar_id', conta.id)
    .order('data')
  const lista = restantes ?? []
  const { saldo, status } = statusAposDesfazerBaixa(
    deNumeric(conta.valor_total),
    lista.map((b) => deNumeric(b.valor)),
  )
  const ultima = lista.at(-1)

  await supabase
    .from('contas_pagar_professor')
    .update({
      status,
      data_pagamento: saldo === 0 && ultima ? ultima.data : null,
      conta_id: ultima?.origem === 'Conta própria' ? ultima.conta_id : null,
    })
    .eq('id', conta.id)

  const linha = { ...baixa, conta: undefined }
  await supabase.from('logs_operacionais').insert({
    acao: 'desfazer_pagamento_professor',
    entidade: 'contas_pagar_professor',
    entidade_id: conta.id,
    usuario,
    detalhe: { baixa: linha, status_anterior: conta.status, status_resultante: status },
  })

  return { ok: true, contaId: conta.id }
}

/**
 * P5 (Rodada 2): cancela uma conta a pagar pendente.
 *
 * O que importa aqui é soltar as presenças: enquanto elas apontarem para esta
 * conta, ficam reservadas (P1) e nunca mais entrariam num fechamento — o
 * professor deixaria de receber por aulas que deu.
 */
export async function cancelarContaPagar(
  contaId: number,
  usuario: string,
): Promise<{ ok: boolean; motivo?: string }> {
  const supabase = await clienteServidor()

  const [{ data: conta }, { count: baixas }] = await Promise.all([
    supabase
      .from('contas_pagar_professor')
      .select('id, status')
      .eq('id', contaId)
      .maybeSingle(),
    supabase
      .from('baixas_conta_pagar')
      .select('*', { count: 'exact', head: true })
      .eq('conta_pagar_id', contaId),
  ])

  if (!conta) return { ok: false, motivo: 'Conta a pagar não encontrada.' }

  const permissao = podeCancelarContaPagar(conta.status as StatusContaPagar, baixas ?? 0)
  if (!permissao.pode) return { ok: false, motivo: permissao.motivo }

  const { count: liberadas } = await supabase
    .from('presencas')
    .select('*', { count: 'exact', head: true })
    .eq('conta_pagar_id', contaId)

  const { error: erroSoltar } = await supabase
    .from('presencas')
    .update({ conta_pagar_id: null })
    .eq('conta_pagar_id', contaId)

  if (erroSoltar) {
    return { ok: false, motivo: `Falha ao liberar as presenças: ${erroSoltar.message}` }
  }

  // Os itens TÊM de sair junto. `itens_conta_pagar_professor.presenca_id` é
  // UNIQUE — é o que impede pagar a mesma presença duas vezes —, então um item
  // sobrevivente barraria para sempre a presença que acabou de ser liberada, e
  // o professor nunca receberia por aquela aula. Soltar a presença sem apagar o
  // item libera pela metade, que é pior do que não liberar.
  const { error: erroItens } = await supabase
    .from('itens_conta_pagar_professor')
    .delete()
    .eq('conta_pagar_id', contaId)

  if (erroItens) {
    return { ok: false, motivo: `Falha ao liberar o fechamento: ${erroItens.message}` }
  }

  // O valor total fica: é o registro de quanto esta conta chegou a somar.
  const { error } = await supabase
    .from('contas_pagar_professor')
    .update({ status: 'Cancelada' })
    .eq('id', contaId)

  if (error) return { ok: false, motivo: error.message }

  await supabase.from('logs_operacionais').insert({
    acao: 'cancelar_conta_pagar',
    entidade: 'contas_pagar_professor',
    entidade_id: contaId,
    usuario,
    detalhe: { presencas_liberadas: liberadas ?? 0 },
  })

  return { ok: true }
}

/**
 * Relatório detalhado do fechamento, para conferência do professor (§8.3).
 *
 * P6 (Rodada 2): o horário vem junto, para o agrupamento poder separar duas
 * turmas do mesmo professor no mesmo dia. Ele não está no item — que é um
 * retrato dos VALORES — então vem pela presença que originou o item.
 */
export async function relatorioFechamento(contaId: number): Promise<LinhaRelatorio[]> {
  const supabase = await clienteServidor()
  const { data } = await supabase
    .from('itens_conta_pagar_professor')
    .select('id, data_aula, valor_servico, percentual_aplicado, valor_professor, pendencia_id, aluno:alunos!aluno_id (nome), turma:turmas!turma_id (nome), presenca:presencas!presenca_id (aula:aulas!aula_id (data_hora_inicio)), pendencia:pendencias_reposicao!pendencia_id (aula:aulas!aula_origem_id (data_hora_inicio))')
    .eq('conta_pagar_id', contaId)
    .order('data_aula')

  return ((data ?? []) as unknown as {
    id: number
    data_aula: string
    valor_servico: string
    percentual_aplicado: string
    valor_professor: string
    aluno: { nome: string } | null
    turma: { nome: string } | null
    presenca: { aula: { data_hora_inicio: string } | null } | null
    pendencia_id: number | null
    pendencia: { aula: { data_hora_inicio: string } | null } | null
  }[]).map((i) => ({
    data_aula: String(i.data_aula).slice(0, 10),
    horario_inicio:
      (i.presenca?.aula ?? i.pendencia?.aula)?.data_hora_inicio?.slice(11, 16) ?? '',
    turma_nome: i.turma?.nome ?? 'Turma',
    // O professor precisa saber por que recebe por uma aula sem presenca.
    aluno_nome: `${i.aluno?.nome ?? 'Aluno'}${i.pendencia_id ? ' (desistência paga)' : ''}`,
    valor_servico: deNumeric(i.valor_servico),
    percentual_aplicado: Number(i.percentual_aplicado),
    valor_professor: deNumeric(i.valor_professor),
  }))
}

/** P6: o mesmo relatório em texto, pronto para o WhatsApp. */
export async function textoDoFechamento(contaId: number): Promise<string | null> {
  const supabase = await clienteServidor()
  const { data: conta } = await supabase
    .from('contas_pagar_professor')
    .select('periodo_fim, professor:professores!professor_id (nome)')
    .eq('id', contaId)
    .maybeSingle()

  if (!conta) return null

  const professor = conta.professor as unknown as { nome: string } | null

  return gerarRelatorioFechamento({
    professor_nome: professor?.nome ?? 'Professor',
    ate: String(conta.periodo_fim).slice(0, 10),
    linhas: await relatorioFechamento(contaId),
  }, await carregarModelos(supabase))
}

/** Uma conta a pagar com tudo que a tela dela precisa. */
export async function obterContaPagar(contaId: number) {
  const supabase = await clienteServidor()
  const { data } = await supabase
    .from('contas_pagar_professor')
    .select('id, professor_id, periodo_inicio, periodo_fim, valor_total, status, data_pagamento, professor:professores!professor_id (id, nome, telefone)')
    .eq('id', contaId)
    .maybeSingle()

  if (!data) return null

  const professor = data.professor as unknown as
    | { id: number; nome: string; telefone: string | null }
    | null

  return {
    id: data.id,
    professor_id: data.professor_id,
    professor_nome: professor?.nome ?? 'Professor',
    professor_telefone: professor?.telefone ?? null,
    periodo_inicio: String(data.periodo_inicio).slice(0, 10),
    periodo_fim: String(data.periodo_fim).slice(0, 10),
    valor_total: deNumeric(data.valor_total),
    status: data.status as StatusContaPagar,
    data_pagamento: data.data_pagamento ? String(data.data_pagamento).slice(0, 10) : null,
  }
}
