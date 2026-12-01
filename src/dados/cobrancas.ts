import 'server-only'
import type { OrigemAusencia, StatusAula } from '@/dominio/tipos'
import { clienteServidor } from './cliente'
import { carregarModelos } from './mensagens-modelo'
import { deNumeric, formatarBRL, paraNumeric, somar, type Centavos } from '@/dominio/dinheiro'
import { carregarVigencias } from './vigencias'
import { creditosAoCancelarCobranca, podeCancelarCobranca, type StatusCobranca } from '@/dominio/cobrancas/cancelamento'
import { montarCobrancas, type AulaFaturavel } from '@/dominio/cobrancas/geracao'
import { devidosDoRascunho, planejarRascunho, type ItemDoRascunho } from '@/dominio/cobrancas/rascunho'
import { gerarTextoCobranca, type ItemDoTexto } from '@/dominio/cobrancas/texto'
import { cobradasEmOutroMes } from '@/dominio/cobrancas/outro-mes'
import { ehComplementar } from '@/dominio/cobrancas/complementar'
import { podeReabrirCobranca } from '@/dominio/cobrancas/reabertura'
import { chamadasSemMatricula, type MatriculaDoMes } from '@/dominio/cobrancas/chamada-sem-matricula'

export interface CobrancaResumo {
  id: number
  responsavel_id: number
  mes_referencia: string
  valor_bruto: Centavos
  valor_desconto: Centavos
  valor_total: Centavos
  status: string
  texto_whatsapp: string | null
  responsavel: { id: number; nome: string; telefone: string | null } | null
  recebido: Centavos
}

/** Primeiro e último dia do mês, em ISO. */
export function limitesDoMes(mes: string): { primeiro: string; ultimo: string } {
  const [ano, m] = mes.split('-').map(Number)
  const ultimoDia = new Date(ano, m, 0).getDate()
  return { primeiro: `${mes}-01`, ultimo: `${mes}-${String(ultimoDia).padStart(2, '0')}` }
}

/**
 * Lê todas as linhas de uma consulta, de mil em mil. O Supabase devolve no
 * máximo mil por chamada, calado: com o rascunho refeito a cada geração, uma
 * leitura truncada viraria "essa aula não existe" e apagaria itens certos.
 * Qualquer erro estoura, e nada é gravado.
 */
export async function lerTudo<T>(
  pagina: (de: number, ate: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const todas: T[] = []
  for (;;) {
    const { data, error } = await pagina(todas.length, todas.length + 999)
    if (error) throw new Error(`Falha ao levantar a base da cobrança: ${error.message}`)
    // Avança pelo que veio, não por mil: se o servidor devolver menos por
    // página, nenhuma linha é pulada.
    if (!data || data.length === 0) return todas
    todas.push(...data)
  }
}

/**
 * Levanta as aulas do mês com tudo que a regra de faturamento precisa decidir.
 * O valor vem de `valor_servico_em`, resolvido para a data de cada aula — nunca
 * do valor corrente do serviço, que pode ter mudado desde então.
 */
export async function aulasDoMes(mes: string): Promise<AulaFaturavel[]> {
  const supabase = await clienteServidor()
  const { primeiro, ultimo } = limitesDoMes(mes)
  const de = `${primeiro}T00:00:00`
  const ate = `${ultimo}T23:59:59`

  const aulas = await lerTudo((a, b) =>
    supabase
      .from('aulas')
      .select(`
        id, data_hora_inicio, data_hora_referencia, status, turma_id, servico_id,
        servico:servicos!servico_id (id, nome),
        turma:turmas!turma_id (
          id, nome,
          materia:materias!materia_id (nome),
          ano_escolar:anos_escolares!ano_escolar_id (nome)
        )
      `)
      // Aula remarcada (13/10/2026) continua cobrada no mes e pela matricula da
      // data original, mesmo que tenha ido para outro mes.
      .gte('data_hora_referencia', de)
      .lte('data_hora_referencia', ate)
      .order('id')
      .range(a, b),
  )

  const linhas = aulas as unknown as {
    id: number
    data_hora_inicio: string
    data_hora_referencia: string
    status: StatusAula
    turma_id: number
    /** Etapa 2 (29/10/2026): o servico e da aula, nao mais lido da turma. */
    servico_id: number
    servico: { id: number; nome: string } | null
    turma: {
      id: number
      nome: string
      materia: { nome: string } | null
      ano_escolar: { nome: string } | null
    } | null
  }[]

  if (linhas.length === 0) return []

  const [matriculas, cobradas, pendencias, diferencas] = await Promise.all([
    lerTudo((a, b) =>
      supabase
        .from('matriculas')
        .select('id, aluno_id, turma_id, status, flag_reposicao, data_inicio, data_fim, aluno:alunos!aluno_id (id, nome, responsavel_id, responsavel:responsaveis!responsavel_id (id, nome))')
        .order('id')
        .range(a, b),
    ),
    // So a cobranca confirmada (ou ja enviada, parcial, quitada) marca a aula
    // como cobrada. O rascunho nao: ele e refeito a cada geracao (14/10/2026).
    lerTudo((a, b) =>
      supabase
        .from('itens_cobranca')
        .select('id, aula_id, aluno_id, diferenca_id, cobranca:cobrancas!inner (status), aula:aulas!inner (data_hora_referencia)')
        .not('cobranca.status', 'in', '(Rascunho,Cancelada)')
        .gte('aula.data_hora_referencia', de)
        .lte('aula.data_hora_referencia', ate)
        .order('id')
        .range(a, b),
    ),
    // Rodada 3: as ausencias (para anotar ou tirar da cobranca) e as
    // reposicoes (para cobrar zero ou a diferenca).
    lerTudo((a, b) =>
      supabase
        .from('pendencias_reposicao')
        .select('id, aluno_id, aula_origem_id, aula_reposicao_id, origem, status, cobrar, aula_origem:aulas!aula_origem_id (data_hora_referencia, servico_id)')
        .order('id')
        .range(a, b),
    ),
    // Troca de servico em aula ja paga, mais cara (Julio, 24/11/2026): a
    // diferenca vai para a complementar.
    lerTudo((a, b) =>
      supabase
        .from('diferencas_servico')
        .select('id, aula_id, aluno_id, valor, aula:aulas!inner (data_hora_referencia)')
        .eq('destino', 'Complementar')
        .gte('aula.data_hora_referencia', de)
        .lte('aula.data_hora_referencia', ate)
        .order('id')
        .range(a, b),
    ),
  ])

  // Por aluno, nao por aula: numa turma em grupo, a aula ja cobrada de um
  // aluno nao pode impedir a cobranca do colega que entrou depois. O item da
  // diferenca de servico nao marca a aula: marca a diferenca dele.
  const chave = (aulaId: number, alunoId: number) => `${aulaId}:${alunoId}`
  const itensCobrados = (cobradas ?? []) as unknown as { aula_id: number; aluno_id: number; diferenca_id: number | null }[]
  const jaCobradas = new Set(itensCobrados.filter((c) => c.diferenca_id === null).map((c) => chave(c.aula_id, c.aluno_id)))
  const diferencasCobradas = new Set(itensCobrados.map((c) => c.diferenca_id).filter((x) => x !== null))
  const diferencasDaAula = new Map<string, { id: number; valor: Centavos }[]>()
  for (const d of (diferencas ?? []) as unknown as { id: number; aula_id: number; aluno_id: number; valor: string }[]) {
    const k = chave(d.aula_id, d.aluno_id)
    diferencasDaAula.set(k, [...(diferencasDaAula.get(k) ?? []), { id: d.id, valor: deNumeric(d.valor) }])
  }

  const pends = (pendencias ?? []) as unknown as {
    aluno_id: number
    aula_origem_id: number
    aula_reposicao_id: number | null
    origem: OrigemAusencia
    status: string
    cobrar: boolean | null
    aula_origem: { data_hora_referencia: string; servico_id: number } | null
  }[]
  const ausencias = new Map(pends.map((p) => [chave(p.aula_origem_id, p.aluno_id), p]))
  const reposicoes = new Map(
    pends
      .filter((p) => p.aula_reposicao_id && p.status !== 'Desistida')
      .map((p) => [chave(p.aula_reposicao_id!, p.aluno_id), p]),
  )

  const mats = (matriculas ?? []) as unknown as {
    aluno_id: number
    turma_id: number
    status: string
    flag_reposicao: boolean
    data_inicio: string
    data_fim: string | null
    aluno: {
      id: number
      nome: string
      responsavel_id: number
      responsavel: { id: number; nome: string } | null
    } | null
  }[]

  // Uma consulta so, resolvida em memoria. Antes era uma chamada RPC por par
  // (servico, dia), em serie: dezenas de idas ao banco para fechar um mes.
  const vigencias = await carregarVigencias()

  const faturaveis: AulaFaturavel[] = []

  for (const aula of linhas) {
    const dia = String(aula.data_hora_referencia).slice(0, 10)
    const doTurma = mats.filter(
      (m) =>
        m.turma_id === aula.turma_id &&
        m.data_inicio <= dia &&
        (!m.data_fim || m.data_fim >= dia),
    )

    for (const m of doTurma) {
      if (!m.aluno?.responsavel) continue
      const partes = [
        aula.turma?.materia?.nome,
        aula.turma?.ano_escolar?.nome,
        aula.servico?.nome,
      ].filter(Boolean)

      const daAula: AulaFaturavel = {
        aula_id: aula.id,
        aluno_id: m.aluno_id,
        aluno_nome: m.aluno.nome,
        responsavel_id: m.aluno.responsavel.id,
        responsavel_nome: m.aluno.responsavel.nome,
        data: dia,
        descricao: partes.join(' — '),
        valor: vigencias.valorServico(aula.servico_id, dia),
        status_aula: aula.status,
        // Vale na data da aula (a janela acima). Matricula encerrada COM data de
        // saida continua valendo ate ela: o aluno que saiu no meio do mes
        // pagou as aulas que teve (14/10/2026 — com o rascunho refeito a cada
        // geracao, exigir status Ativa tirava essas aulas do rascunho).
        // Encerrada sem data de saida nao tem ate quando valer.
        matricula_ativa: m.status === 'Ativa' || m.data_fim !== null,
        matricula_reposicao: m.flag_reposicao,
        ja_cobrada: jaCobradas.has(chave(aula.id, m.aluno_id)),
        ausencia: ausenciaDe(ausencias.get(chave(aula.id, m.aluno_id))),
        reposicao_de: reposicaoDe(reposicoes.get(chave(aula.id, m.aluno_id)), vigencias),
      }
      faturaveis.push(daAula)
      for (const d of diferencasDaAula.get(chave(aula.id, m.aluno_id)) ?? []) {
        faturaveis.push({
          ...daAula,
          valor: d.valor,
          ja_cobrada: diferencasCobradas.has(d.id),
          diferenca: { id: d.id },
        })
      }
    }
  }

  return faturaveis
}

type PendenciaDaCobranca = {
  origem: OrigemAusencia
  status: string
  cobrar: boolean | null
  aula_origem: { data_hora_referencia: string; servico_id: number } | null
}

/** A ausencia do aluno nesta aula, se houve. Cancelar o aviso apaga o registro. */
function ausenciaDe(p: PendenciaDaCobranca | undefined): AulaFaturavel['ausencia'] {
  return p ? { origem: p.origem, cobrar: p.status === 'Desistida' ? p.cobrar : null } : null
}

/** Esta aula repoe outra: o valor da original, na data dela, para a diferenca. */
function reposicaoDe(
  p: PendenciaDaCobranca | undefined,
  vigencias: Awaited<ReturnType<typeof carregarVigencias>>,
): AulaFaturavel['reposicao_de'] {
  if (!p?.aula_origem) return null
  const dia = String(p.aula_origem.data_hora_referencia).slice(0, 10)
  return { data: dia, valor: vigencias.valorServico(p.aula_origem.servico_id, dia) }
}

/**
 * Gera as cobranças do mês em Rascunho, para a gestora revisar.
 *
 * Cada clique refaz o rascunho do mês (pedido do tio, 14/10/2026): o sistema
 * levanta de novo todas as aulas do mês que ainda não estão em cobrança
 * confirmada e acerta o rascunho a elas — acrescenta o que faltava, atualiza
 * valor e descrição, e tira o que deixou de valer (aluno desmatriculado, aula
 * cancelada, "não cobrar"). O desconto digitado à mão é mantido. Cobrança
 * confirmada nunca é tocada: o que faltar vai numa cobrança complementar (C1).
 *
 * Reprocessar não duplica: o índice único de (aula_id, aluno_id) dos itens comuns
 * (e um item por diferença de serviço) fecha a
 * porta no banco. Cada responsável é aplicado numa transação só.
 */
export async function gerarCobrancasDoMes(mes: string): Promise<{
  criadas: number
  adicionados: number
  removidos: number
  atualizados: number
  /** Responsáveis cujo rascunho não pôde ser refeito (os demais foram). */
  falhas: string[]
}> {
  const supabase = await clienteServidor()
  const { primeiro, ultimo } = limitesDoMes(mes)
  const de = `${primeiro}T00:00:00`
  const ate = `${ultimo}T23:59:59`

  const montadas = montarCobrancas(await aulasDoMes(mes))

  // O que ja esta nos rascunhos do mes. So itens de aulas do proprio mes:
  // o que esta fora dele nao e recalculado aqui e nao pode ser apagado.
  const doRascunho = (await lerTudo((a, b) =>
    supabase
      .from('itens_cobranca')
      .select(
        'id, aula_id, aluno_id, diferenca_id, descricao, valor_original, desconto, cobranca:cobrancas!inner (responsavel_id, status, mes_referencia), aula:aulas!inner (data_hora_referencia)',
      )
      .eq('cobranca.status', 'Rascunho')
      .eq('cobranca.mes_referencia', primeiro)
      .gte('aula.data_hora_referencia', de)
      .lte('aula.data_hora_referencia', ate)
      .order('id')
      .range(a, b),
  )) as unknown as {
    id: number
    aula_id: number
    aluno_id: number
    diferenca_id: number | null
    descricao: string
    valor_original: string
    desconto: string
    cobranca: { responsavel_id: number }
  }[]

  // Etapa 7 (30/10/2026): item no rascunho de OUTRO mes cuja aula agora e
  // deste (mudar a serie a partir de uma data). Vem para o rascunho deste mes,
  // com o desconto; sem isso o unique (aula, aluno) recusava o rascunho todo.
  const deOutroMes = (await lerTudo((a, b) =>
    supabase
      .from('itens_cobranca')
      .select(
        'id, aula_id, aluno_id, diferenca_id, descricao, valor_original, desconto, cobranca:cobrancas!inner (responsavel_id, status, mes_referencia), aula:aulas!inner (data_hora_referencia)',
      )
      .eq('cobranca.status', 'Rascunho')
      .neq('cobranca.mes_referencia', primeiro)
      .gte('aula.data_hora_referencia', de)
      .lte('aula.data_hora_referencia', ate)
      .order('id')
      .range(a, b),
  )) as unknown as typeof doRascunho

  const trazer = new Map<number, number[]>()
  for (const i of deOutroMes) {
    trazer.set(i.cobranca.responsavel_id, [...(trazer.get(i.cobranca.responsavel_id) ?? []), i.id])
  }

  const noRascunho = new Map<number, ItemDoRascunho[]>()
  for (const i of [...doRascunho, ...deOutroMes]) {
    const lista = noRascunho.get(i.cobranca.responsavel_id) ?? []
    lista.push({
      id: i.id,
      aula_id: i.aula_id,
      aluno_id: i.aluno_id,
      diferenca_id: i.diferenca_id,
      descricao: i.descricao,
      valor_original: deNumeric(i.valor_original),
      desconto: deNumeric(i.desconto),
    })
    noRascunho.set(i.cobranca.responsavel_id, lista)
  }

  const devidas = new Map(montadas.map((c) => [c.responsavel_id, c]))
  // Tambem quem tem rascunho mas nao tem mais nada a cobrar: o rascunho dele
  // precisa esvaziar.
  // E o rascunho do mes ja vazio (perdeu a ultima aula por outro caminho:
  // troca de servico, aula tirada, matricula desfeita). Sem item, ele nao
  // aparecia acima e ficava para sempre na tela (caso Ana Angelica,
  // 01/12/2026). O aplicar_plano_rascunho o apaga: so sem item e sem
  // recebimento.
  const { data: rascunhosDoMes } = await supabase
    .from('cobrancas')
    .select('responsavel_id')
    .eq('status', 'Rascunho')
    .eq('mes_referencia', primeiro)
  const vazios = new Set(
    (rascunhosDoMes ?? []).map((c) => c.responsavel_id as number).filter((r) => !noRascunho.has(r)),
  )
  const responsaveis = new Set([...devidas.keys(), ...noRascunho.keys(), ...vazios])

  const total = { criadas: 0, adicionados: 0, removidos: 0, atualizados: 0, falhas: [] as string[] }

  for (const responsavelId of responsaveis) {
    const plano = planejarRascunho(
      noRascunho.get(responsavelId) ?? [],
      // Sem nada a cobrar, nao abre rascunho de R$ 0,00 (e esvazia o que houver).
      devidosDoRascunho(devidas.get(responsavelId)?.itens ?? []),
    )
    const trazidos = trazer.get(responsavelId) ?? []
    if (
      !vazios.has(responsavelId) &&
      plano.apagar.length === 0 &&
      plano.atualizar.length === 0 &&
      plano.inserir.length === 0 &&
      trazidos.length === 0
    ) {
      continue
    }

    const { data, error } = await supabase.rpc('aplicar_plano_rascunho', {
      p_responsavel_id: responsavelId,
      p_mes: primeiro,
      p_apagar: plano.apagar,
      p_atualizar: plano.atualizar.map((i) => ({
        id: i.id,
        descricao: i.descricao,
        valor_original: paraNumeric(i.valor_original),
        desconto: paraNumeric(i.desconto),
        valor_final: paraNumeric(i.valor_final),
      })),
      p_inserir: plano.inserir.map((i) => ({
        aula_id: i.aula_id,
        aluno_id: i.aluno_id,
        descricao: i.descricao,
        valor_original: paraNumeric(i.valor_original),
        desconto: paraNumeric(i.desconto),
        valor_final: paraNumeric(i.valor_final),
        diferenca_id: i.diferenca_id ?? null,
      })),
      p_trazer: trazidos,
    })
    if (error) {
      // Cada responsavel e uma transacao: o que falhou ficou como estava, e os
      // outros seguem. A tela mostra quantos nao foram.
      total.falhas.push(`responsável ${responsavelId}: ${error.message}`)
      continue
    }

    const r = data as { criada: boolean; apagados: number; atualizados: number; inseridos: number }
    if (r.criada) total.criadas++
    total.adicionados += r.inseridos
    total.removidos += r.apagados
    total.atualizados += r.atualizados
  }

  return total
}

/** Recalcula os totais a partir dos itens. Chamar após qualquer ajuste. */
export async function recalcularTotais(cobrancaId: number): Promise<void> {
  const supabase = await clienteServidor()
  const { data } = await supabase
    .from('itens_cobranca')
    .select('valor_original, desconto, valor_final')
    .eq('cobranca_id', cobrancaId)

  const bruto = somar(...(data ?? []).map((i) => deNumeric(i.valor_original)))
  const desconto = somar(...(data ?? []).map((i) => deNumeric(i.desconto)))

  await supabase
    .from('cobrancas')
    .update({
      valor_bruto: paraNumeric(bruto),
      valor_desconto: paraNumeric(desconto),
      valor_total: paraNumeric(bruto - desconto),
    })
    .eq('id', cobrancaId)
}

export async function listarCobrancas(filtros: { mes?: string; status?: string } = {}) {
  const supabase = await clienteServidor()
  let consulta = supabase
    .from('cobrancas')
    .select('id, responsavel_id, mes_referencia, valor_bruto, valor_desconto, valor_total, status, complementar, conta_recebimento_id, texto_whatsapp, responsavel:responsaveis!responsavel_id (id, nome, telefone)')

  if (filtros.mes) consulta = consulta.eq('mes_referencia', `${filtros.mes}-01`)
  if (filtros.status) consulta = consulta.eq('status', filtros.status)

  const { data, error } = await consulta.order('mes_referencia', { ascending: false })
  if (error) throw new Error(`Falha ao listar cobranças: ${error.message}`)

  const linhas = (data ?? []) as unknown as {
    id: number
    responsavel_id: number
    mes_referencia: string
    valor_bruto: string
    valor_desconto: string
    valor_total: string
    status: string
    complementar: boolean
    conta_recebimento_id: number | null
    texto_whatsapp: string | null
    responsavel: { id: number; nome: string; telefone: string | null } | null
  }[]

  const { data: recebimentos } = await supabase.from('recebimentos').select('cobranca_id, valor_recebido')
  const recebidoPor = new Map<number, Centavos>()
  for (const r of recebimentos ?? []) {
    recebidoPor.set(r.cobranca_id, somar(recebidoPor.get(r.cobranca_id) ?? 0, deNumeric(r.valor_recebido)))
  }

  return linhas.map((c) => ({
    ...c,
    valor_bruto: deNumeric(c.valor_bruto),
    valor_desconto: deNumeric(c.valor_desconto),
    valor_total: deNumeric(c.valor_total),
    recebido: recebidoPor.get(c.id) ?? 0,
  })) as CobrancaResumo[]
}

/**
 * Nomes dos alunos de cada cobrança do mês, tirados dos itens — e não dos
 * filhos do responsável, porque a cobrança só fala de quem teve aula. Um item
 * por aula: o mês passa fácil de mil itens, daí `lerTudo`.
 *
 * Sem mês, de todas (Recebimentos mostra vários meses de uma vez).
 */
export async function alunosDasCobrancasDoMes(mes?: string): Promise<Map<number, string[]>> {
  const supabase = await clienteServidor()
  const itens = await lerTudo<{ cobranca_id: number; aluno: { nome: string } | null }>((de, ate) => {
    let consulta = supabase
      .from('itens_cobranca')
      .select('cobranca_id, aluno:alunos!aluno_id (nome), cobranca:cobrancas!inner (mes_referencia)')
    if (mes) consulta = consulta.eq('cobranca.mes_referencia', `${mes}-01`)
    return consulta.order('id').range(de, ate) as unknown as PromiseLike<{
      data: { cobranca_id: number; aluno: { nome: string } | null }[] | null
      error: { message: string } | null
    }>
  })

  const nomes = new Map<number, Set<string>>()
  for (const i of itens) {
    if (!i.aluno) continue
    const conjunto = nomes.get(i.cobranca_id) ?? new Set<string>()
    conjunto.add(i.aluno.nome)
    nomes.set(i.cobranca_id, conjunto)
  }
  const porNome = new Intl.Collator('pt-BR', { sensitivity: 'base' })
  return new Map([...nomes].map(([id, conjunto]) => [id, [...conjunto].sort(porNome.compare)]))
}

export async function obterCobranca(id: number) {
  const supabase = await clienteServidor()
  const { data: cobranca } = await supabase
    .from('cobrancas')
    .select('id, responsavel_id, mes_referencia, valor_bruto, valor_desconto, valor_total, status, complementar, conta_recebimento_id, texto_whatsapp, responsavel:responsaveis!responsavel_id (id, nome, telefone)')
    .eq('id', id)
    .maybeSingle()

  if (!cobranca) return null

  const { data: itens } = await supabase
    .from('itens_cobranca')
    .select('id, aluno_id, aula_id, descricao, valor_original, desconto, valor_final, aluno:alunos!aluno_id (nome), aula:aulas!aula_id (data_hora_inicio, data_hora_fim)')
    .eq('cobranca_id', id)

  const c = cobranca as unknown as {
    id: number
    responsavel_id: number
    mes_referencia: string
    valor_bruto: string
    valor_desconto: string
    valor_total: string
    status: string
    complementar: boolean
    conta_recebimento_id: number | null
    texto_whatsapp: string | null
    responsavel: { id: number; nome: string; telefone: string | null } | null
  }

  // Decisao 6: aulas deste mes ja cobradas em outro, que aparecem a R$ 0,00.
  const { primeiro, ultimo } = limitesDoMes(c.mes_referencia.slice(0, 7))
  const { data: antes } = await supabase
    .from('itens_cobranca')
    .select(
      'descricao, data_aula, aluno:alunos!aluno_id (nome), cobranca:cobrancas!inner (responsavel_id, status, mes_referencia), aula:aulas!inner (data_hora_inicio, data_hora_referencia)',
    )
    .eq('cobranca.responsavel_id', c.responsavel_id)
    .not('cobranca.status', 'in', '(Rascunho,Cancelada)')
    .neq('cobranca.mes_referencia', primeiro)
    .gte('aula.data_hora_referencia', `${primeiro}T00:00:00`)
    .lte('aula.data_hora_referencia', `${ultimo}T23:59:59`)
  const cobradas_antes = cobradasEmOutroMes(
    ((antes ?? []) as unknown as {
      descricao: string
      data_aula: string | null
      aluno: { nome: string } | null
      cobranca: { mes_referencia: string }
      aula: { data_hora_inicio: string }
    }[]).map((i) => ({
      aluno_nome: i.aluno?.nome ?? 'Aluno',
      descricao: i.descricao,
      mes_cobranca: i.cobranca.mes_referencia,
      data_atual: i.aula.data_hora_inicio.slice(0, 16),
      data_cobrada: (i.data_aula ?? i.aula.data_hora_inicio).slice(0, 16),
    })),
    c.mes_referencia,
  )

  return {
    ...c,
    cobradas_antes,
    valor_bruto: deNumeric(c.valor_bruto),
    valor_desconto: deNumeric(c.valor_desconto),
    valor_total: deNumeric(c.valor_total),
    itens: ((itens ?? []) as unknown as {
      id: number
      aluno_id: number
      aula_id: number
      descricao: string
      valor_original: string
      desconto: string
      valor_final: string
      aluno: { nome: string } | null
      aula: { data_hora_inicio: string; data_hora_fim: string } | null
    }[]).map((i) => ({
      ...i,
      valor_original: deNumeric(i.valor_original),
      desconto: deNumeric(i.desconto),
      valor_final: deNumeric(i.valor_final),
      data: i.aula?.data_hora_inicio.slice(0, 10) ?? '',
      inicio: i.aula?.data_hora_inicio.slice(11, 16),
      fim: i.aula?.data_hora_fim.slice(11, 16),
    })),
  }
}

export async function ajustarDesconto(itemId: number, desconto: Centavos): Promise<void> {
  const supabase = await clienteServidor()
  const { data: item } = await supabase
    .from('itens_cobranca')
    .select('cobranca_id, valor_original, cobranca:cobrancas!cobranca_id (status)')
    .eq('id', itemId)
    .maybeSingle()

  if (!item) throw new Error('Item não encontrado.')
  // So no rascunho (a tela ja so deixa ali): depois de confirmada, o valor e o
  // que o professor recebe por cima (13/10/2026).
  if ((item.cobranca as unknown as { status: string } | null)?.status !== 'Rascunho') {
    throw new Error('O desconto só pode ser alterado enquanto a cobrança é um rascunho.')
  }

  const original = deNumeric(item.valor_original)
  if (desconto < 0 || desconto > original) {
    throw new Error('O desconto não pode ser negativo nem maior que o valor da aula.')
  }

  await supabase
    .from('itens_cobranca')
    .update({ desconto: paraNumeric(desconto), valor_final: paraNumeric(original - desconto) })
    .eq('id', itemId)

  await recalcularTotais(item.cobranca_id)
}

/** Confirma a cobrança e gera o texto do WhatsApp (Operacionais 6.3). */
export async function confirmarCobranca(id: number, usuario: string): Promise<void> {
  const supabase = await clienteServidor()

  // Quando a cobranca foi lida: gerar de novo refaz o rascunho, e o texto do
  // WhatsApp sai dos itens lidos aqui. Se algo mexer na cobranca entre esta
  // leitura e a gravacao, a confirmacao e recusada em vez de sair com um texto
  // de itens que ja nao existem (14/10/2026).
  const { data: lida } = await supabase
    .from('cobrancas')
    .select('updated_at')
    .eq('id', id)
    .maybeSingle()
  const cobranca = await obterCobranca(id)
  if (!cobranca || !lida) throw new Error('Cobrança não encontrada.')

  const { texto, complementar } = await montarTexto(supabase, id, cobranca)

  const { data: confirmadas, error } = await supabase
    .from('cobrancas')
    .update({ status: 'Confirmada', texto_whatsapp: texto, complementar })
    .eq('id', id)
    .eq('status', 'Rascunho')
    .eq('updated_at', lida.updated_at)
    .select('id')
  if (error) throw new Error(error.message)
  if (!confirmadas || confirmadas.length === 0) {
    throw new Error('A cobrança mudou enquanto você confirmava. Abra-a de novo e confira antes de confirmar.')
  }

  await supabase.from('logs_operacionais').insert({
    acao: 'confirmar_cobranca',
    entidade: 'cobrancas',
    entidade_id: id,
    usuario,
    detalhe: { valor_total: cobranca.valor_total, itens: cobranca.itens.length },
  })
}

/**
 * Opcao A (13/11/2026): uma aula saiu de uma cobranca ja confirmada (ou
 * enviada, que voltou a confirmada). O texto guardado ainda listava a aula e
 * o valor antigo; refaz a partir dos itens que ficaram.
 */
export async function refazerTextoDaCobranca(id: number): Promise<{ ok: boolean; motivo?: string }> {
  const supabase = await clienteServidor()
  const cobranca = await obterCobranca(id)
  if (!cobranca) return { ok: false, motivo: 'Cobrança não encontrada.' }
  try {
    const { texto, complementar } = await montarTexto(supabase, id, cobranca)
    const { error } = await supabase
      .from('cobrancas')
      .update({ texto_whatsapp: texto, complementar })
      .eq('id', id)
      .eq('status', 'Confirmada')
    return error ? { ok: false, motivo: error.message } : { ok: true }
  } catch (e) {
    return { ok: false, motivo: e instanceof Error ? e.message : String(e) }
  }
}

async function montarTexto(
  supabase: Awaited<ReturnType<typeof clienteServidor>>,
  id: number,
  cobranca: NonNullable<Awaited<ReturnType<typeof obterCobranca>>>,
): Promise<{ texto: string; complementar: boolean }> {
  // C5 (Rodada 2): a chave Pix vem da conta de recebimento escolhida nesta
  // cobranca. Antes vinha da "primeira conta ativa com chave" — se a gestora
  // cadastrasse uma segunda conta, o texto passava a mostrar a chave errada
  // sem ninguem perceber.
  const { data: conta } = cobranca.conta_recebimento_id
    ? await supabase
        .from('contas')
        .select('chave_pix')
        .eq('id', cobranca.conta_recebimento_id)
        .maybeSingle()
    : await supabase
        .from('contas')
        .select('chave_pix')
        .not('chave_pix', 'is', null)
        .eq('ativo', true)
        .order('padrao_recebimento', { ascending: false })
        .limit(1)
        .maybeSingle()

  // C1 (bug de 09/11/2026): "complementar" se decide agora, olhando as outras
  // cobrancas do mes, e nao na criacao do rascunho. A anterior pode ter sido
  // cancelada depois, ou este rascunho pode ter sido reaberto.
  const { data: outras, error: erroOutras } = await supabase
    .from('cobrancas')
    .select('status')
    .eq('responsavel_id', cobranca.responsavel_id)
    .eq('mes_referencia', cobranca.mes_referencia)
    .neq('id', id)
  if (erroOutras) throw new Error(erroOutras.message)
  const complementar = ehComplementar((outras ?? []).map((o) => o.status as StatusCobranca))

  const [ano, mes] = cobranca.mes_referencia.split('-')
  const itensTexto: ItemDoTexto[] = cobranca.itens.map((i) => ({
    aluno_nome: i.aluno?.nome ?? 'Aluno',
    contexto: i.descricao.split(' — ').slice(0, 2).join(' — '),
    descricao: i.descricao.split(' — ').slice(-1)[0],
    data: i.data,
    inicio: i.inicio,
    fim: i.fim,
    valor_final: i.valor_final,
  }))

  const texto = gerarTextoCobranca({
    responsavel_nome: cobranca.responsavel?.nome ?? '',
    mes_referencia: cobranca.mes_referencia,
    complementar,
    valor_total: cobranca.valor_total,
    chave_pix: conta?.chave_pix ?? null,
    vencimento: `${ano}-${mes}-05`,
    itens: itensTexto,
    cobradasAntes: cobranca.cobradas_antes,
  }, await carregarModelos(supabase))

  return { texto, complementar }
}

/**
 * Reabrir rascunho (09/11/2026): a confirmada ainda nao enviada volta para
 * rascunho. Regras em dominio/cobrancas/reabertura.ts; a troca e feita por
 * `reabrir_cobranca`, que junta outro rascunho do mesmo mes, se houver.
 */
export async function reabrirCobranca(
  cobrancaId: number,
  usuario: string,
): Promise<{ ok: boolean; motivo?: string }> {
  const supabase = await clienteServidor()

  const { data: itens, error: erroItens } = await supabase
    .from('itens_cobranca')
    .select('id')
    .eq('cobranca_id', cobrancaId)
  if (erroItens) return { ok: false, motivo: erroItens.message }
  const idsItens = (itens ?? []).map((i) => i.id as number)

  const [{ data: cobranca }, { count: recebimentos }, creditos] = await Promise.all([
    supabase.from('cobrancas').select('status').eq('id', cobrancaId).maybeSingle(),
    supabase
      .from('recebimentos')
      .select('*', { count: 'exact', head: true })
      .eq('cobranca_id', cobrancaId),
    idsItens.length > 0
      ? supabase
          .from('creditos')
          .select('*', { count: 'exact', head: true })
          .in('item_cobranca_id', idsItens)
      : Promise.resolve({ count: 0 }),
  ])
  if (!cobranca) return { ok: false, motivo: 'Cobrança não encontrada.' }

  const permissao = podeReabrirCobranca(cobranca.status as StatusCobranca, {
    recebimentos: recebimentos ?? 0,
    aulasPagasAoProfessor: await aulasJaPagasAoProfessor(cobrancaId),
    creditos: creditos.count ?? 0,
  })
  if (!permissao.pode) return { ok: false, motivo: permissao.motivo }

  const { data: r, error } = await supabase.rpc('reabrir_cobranca', { p_cobranca_id: cobrancaId })
  if (error) return { ok: false, motivo: error.message }

  await supabase.from('logs_operacionais').insert({
    acao: 'reabrir_cobranca',
    entidade: 'cobrancas',
    entidade_id: cobrancaId,
    usuario,
    detalhe: r,
  })
  return { ok: true }
}

export async function marcarComoEnviada(id: number): Promise<void> {
  const supabase = await clienteServidor()
  // So a Confirmada: enviar e o que a leva para Recebimentos (09/11/2026), e
  // um segundo clique numa ja paga nao pode desfazer a Parcial/Quitada.
  const { error } = await supabase
    .from('cobrancas')
    .update({ status: 'Enviada' })
    .eq('id', id)
    .eq('status', 'Confirmada')
  if (error) throw new Error(error.message)
}

/**
 * C3 (Rodada 2): aplica o mesmo desconto a todos os itens de um grupo.
 *
 * O desconto continua guardado item a item — o modelo nao muda. Isto e so o
 * atalho: quando o desconto foi negociado para todas as aulas de um servico,
 * repetir o valor linha a linha e trabalho sem sentido, e cada digitacao e uma
 * chance de errar uma delas.
 */
export async function aplicarDescontoEmLote(
  cobrancaId: number,
  /** Os itens que recebem o desconto — a tela decide o recorte (aluno, servico). */
  itemIds: number[],
  descontoPorItem: Centavos,
): Promise<{ ok: boolean; motivo?: string; aplicados?: number }> {
  const supabase = await clienteServidor()

  if (itemIds.length === 0) return { ok: true, aplicados: 0 }
  if (descontoPorItem < 0) return { ok: false, motivo: 'O desconto não pode ser negativo.' }

  const { data: alvo } = await supabase.from('cobrancas').select('status').eq('id', cobrancaId).maybeSingle()
  if (alvo?.status !== 'Rascunho') {
    return { ok: false, motivo: 'O desconto só pode ser alterado enquanto a cobrança é um rascunho.' }
  }

  const { data: itens } = await supabase
    .from('itens_cobranca')
    .select('id, valor_original')
    .eq('cobranca_id', cobrancaId)
    .in('id', itemIds)

  if (!itens || itens.length === 0) return { ok: false, motivo: 'Itens não encontrados.' }

  // Um desconto maior que a aula mais barata do grupo faria o valor final ficar
  // negativo. Avisa antes de gravar metade.
  const menor = Math.min(...itens.map((i) => deNumeric(i.valor_original)))
  if (descontoPorItem > menor) {
    return {
      ok: false,
      motivo: `O desconto não pode passar de ${formatarBRL(menor)}, que é o valor da aula mais barata do grupo.`,
    }
  }

  for (const item of itens) {
    const original = deNumeric(item.valor_original)
    await supabase
      .from('itens_cobranca')
      .update({
        desconto: paraNumeric(descontoPorItem),
        valor_final: paraNumeric(original - descontoPorItem),
      })
      .eq('id', item.id)
  }

  await recalcularTotais(cobrancaId)
  return { ok: true, aplicados: itens.length }
}

/**
 * C4 (Rodada 2): remove uma aula do rascunho antes de confirmar.
 *
 * A aula volta a ficar "nao cobrada", entao pode entrar numa geracao futura — e
 * o comportamento certo para o caso do item: a gestora ja sabe que aquela aula
 * nao vai acontecer, mas se acontecer depois ainda tem de ser cobrada.
 */
export async function excluirItem(itemId: number): Promise<{ ok: boolean; motivo?: string }> {
  const supabase = await clienteServidor()

  const { data: item } = await supabase
    .from('itens_cobranca')
    .select('cobranca_id, cobranca:cobrancas!cobranca_id (status)')
    .eq('id', itemId)
    .maybeSingle()

  if (!item) return { ok: false, motivo: 'Este item não existe mais.' }

  const cobranca = item.cobranca as unknown as { status: string } | null
  if (cobranca?.status !== 'Rascunho') {
    return { ok: false, motivo: 'Só dá para excluir itens enquanto a cobrança é um rascunho.' }
  }

  const { error } = await supabase.from('itens_cobranca').delete().eq('id', itemId)
  if (error) return { ok: false, motivo: error.message }

  await recalcularTotais(item.cobranca_id)
  return { ok: true }
}

/** C5: as contas que podem receber, com a padrao primeiro. */
export async function contasDeRecebimento() {
  const supabase = await clienteServidor()
  const { data } = await supabase
    .from('contas')
    .select('id, nome, chave_pix, padrao_recebimento')
    .eq('ativo', true)
    .order('padrao_recebimento', { ascending: false })
    .order('nome')

  return data ?? []
}

/**
 * C5 (Rodada 2): define qual chave Pix aparece no texto da cobranca.
 *
 * Editavel so no rascunho, como o documento pede: depois de confirmada, o
 * responsavel ja pode ter recebido o texto com a outra chave, e mudar aqui
 * criaria divergencia entre o que ele viu e o que o sistema mostra.
 */
export async function definirContaDeRecebimento(
  cobrancaId: number,
  contaId: number | null,
): Promise<{ ok: boolean; motivo?: string }> {
  const supabase = await clienteServidor()

  const { data: cobranca } = await supabase
    .from('cobrancas')
    .select('status')
    .eq('id', cobrancaId)
    .maybeSingle()

  if (!cobranca) return { ok: false, motivo: 'Cobrança não encontrada.' }
  if (cobranca.status !== 'Rascunho') {
    return { ok: false, motivo: 'A conta de recebimento só pode ser trocada no rascunho.' }
  }

  const { error } = await supabase
    .from('cobrancas')
    .update({ conta_recebimento_id: contaId })
    .eq('id', cobrancaId)

  if (error) return { ok: false, motivo: error.message }
  return { ok: true }
}

/**
 * C7 (Rodada 2): cancela uma cobranca confirmada ou enviada.
 *
 * O ponto do item nao e o status: e liberar as aulas. Enquanto os itens
 * existirem, aquelas aulas contam como ja cobradas e nunca mais entrariam numa
 * geracao — a cobranca cancelada deixaria um buraco permanente no faturamento.
 */
/**
 * Quantas aulas desta cobranca ja entraram no pagamento de um professor: a
 * presenca da propria aula, a de uma reposicao que a tem como original ou a
 * desistencia paga dela. O valor cobrado e a base do professor (13/10/2026).
 */
async function aulasJaPagasAoProfessor(cobrancaId: number): Promise<number> {
  const supabase = await clienteServidor()
  const itens = await lerTudo((a, b) =>
    supabase
      .from('itens_cobranca')
      .select('id, aula_id, aluno_id')
      .eq('cobranca_id', cobrancaId)
      .order('id')
      .range(a, b),
  )
  if (itens.length === 0) return 0

  const aulas = [...new Set(itens.map((i) => i.aula_id as number))]
  const pares = new Set(itens.map((i) => `${i.aula_id}:${i.aluno_id}`))
  let pagas = 0

  // Presenca da propria aula.
  const presencas = await supabase
    .from('presencas')
    .select('aula_id, aluno_id')
    .in('aula_id', aulas)
    .not('conta_pagar_id', 'is', null)
  if (presencas.error) throw new Error(presencas.error.message)
  pagas += (presencas.data ?? []).filter((p) => pares.has(`${p.aula_id}:${p.aluno_id}`)).length

  // Reposicao (a aula do item e a original) e desistencia paga.
  const pendencias = await supabase
    .from('pendencias_reposicao')
    .select('id, aluno_id, aula_origem_id, aula_reposicao_id')
    .in('aula_origem_id', aulas)
  if (pendencias.error) throw new Error(pendencias.error.message)
  const dosItens = (pendencias.data ?? []).filter((p) => pares.has(`${p.aula_origem_id}:${p.aluno_id}`))

  const reposicoes = dosItens.filter((p) => p.aula_reposicao_id !== null)
  if (reposicoes.length > 0) {
    const r = await supabase
      .from('presencas')
      .select('aula_id, aluno_id')
      .in('aula_id', reposicoes.map((p) => p.aula_reposicao_id as number))
      .not('conta_pagar_id', 'is', null)
    if (r.error) throw new Error(r.error.message)
    const destinos = new Set(reposicoes.map((p) => `${p.aula_reposicao_id}:${p.aluno_id}`))
    pagas += (r.data ?? []).filter((p) => destinos.has(`${p.aula_id}:${p.aluno_id}`)).length
  }

  if (dosItens.length > 0) {
    const d = await supabase
      .from('itens_conta_pagar_professor')
      .select('pendencia_id, conta:contas_pagar_professor!inner (status)')
      .in('pendencia_id', dosItens.map((p) => p.id as number))
      // Etapa 7 (decisao 3): o rascunho do pagamento nao trava.
      .neq('conta.status', 'Rascunho')
    if (d.error) throw new Error(d.error.message)
    pagas += (d.data ?? []).length
  }

  return pagas
}

export async function cancelarCobranca(
  cobrancaId: number,
  usuario: string,
): Promise<{ ok: boolean; motivo?: string }> {
  const supabase = await clienteServidor()

  const [{ data: cobranca }, { count: recebimentos }] = await Promise.all([
    supabase.from('cobrancas').select('id, status').eq('id', cobrancaId).maybeSingle(),
    supabase
      .from('recebimentos')
      .select('*', { count: 'exact', head: true })
      .eq('cobranca_id', cobrancaId),
  ])

  if (!cobranca) return { ok: false, motivo: 'Cobrança não encontrada.' }

  const permissao = podeCancelarCobranca(
    cobranca.status as StatusCobranca,
    recebimentos ?? 0,
    await aulasJaPagasAoProfessor(cobrancaId),
  )
  if (!permissao.pode) return { ok: false, motivo: permissao.motivo }

  const { data: itens } = await supabase
    .from('itens_cobranca')
    .select('id')
    .eq('cobranca_id', cobrancaId)

  // Revisao de 30/10/2026: o credito da saida (decisao 11) segura o item. Sem
  // a cobranca, ele perde a razao: cancela junto e solta o item.
  const idsItens = (itens ?? []).map((i) => i.id as number)
  if (idsItens.length > 0) {
    const { data: creditos, error: erroCreditos } = await supabase
      .from('creditos')
      .select('id, valor, aluno:alunos!aluno_id (nome), usos:usos_credito (tipo, valor)')
      .in('item_cobranca_id', idsItens)
    if (erroCreditos) return { ok: false, motivo: erroCreditos.message }

    const lidos = (creditos ?? []) as unknown as {
      id: number
      valor: string
      aluno: { nome: string } | null
      usos: { tipo: string; valor: string }[]
    }[]
    const acerto = creditosAoCancelarCobranca(
      lidos.map((c) => ({
        id: c.id,
        aluno_nome: c.aluno?.nome ?? 'aluno',
        usado: c.usos.filter((u) => u.tipo !== 'Cancelamento').reduce((t, u) => t + deNumeric(u.valor), 0),
        cancelado: c.usos.some((u) => u.tipo === 'Cancelamento'),
      })),
    )
    if (acerto.erros.length > 0) return { ok: false, motivo: acerto.erros.join(' ') }

    if (acerto.cancelar.length > 0) {
      const { error: erroUso } = await supabase.from('usos_credito').insert(
        lidos
          .filter((c) => acerto.cancelar.includes(c.id))
          .map((c) => ({
            credito_id: c.id,
            tipo: 'Cancelamento',
            valor: c.valor,
            observacao: 'A cobrança de onde o crédito saiu foi cancelada.',
            registrado_por: usuario,
          })),
      )
      if (erroUso) return { ok: false, motivo: `Falha ao cancelar o crédito: ${erroUso.message}` }
    }
    if (acerto.soltar.length > 0) {
      const { error: erroSoltar } = await supabase
        .from('creditos')
        .update({ item_cobranca_id: null })
        .in('id', acerto.soltar)
      if (erroSoltar) return { ok: false, motivo: `Falha ao soltar o crédito: ${erroSoltar.message}` }
    }
  }

  // Apagar os itens e o que solta as aulas: `UNIQUE(aula_id, aluno_id)` e a
  // marca de "ja cobrada", entao sem item nao ha marca.
  const { error: erroItens } = await supabase
    .from('itens_cobranca')
    .delete()
    .eq('cobranca_id', cobrancaId)
  if (erroItens) return { ok: false, motivo: `Falha ao liberar as aulas: ${erroItens.message}` }

  const { error } = await supabase
    .from('cobrancas')
    .update({ status: 'Cancelada', valor_bruto: 0, valor_desconto: 0, valor_total: 0 })
    .eq('id', cobrancaId)

  if (error) return { ok: false, motivo: error.message }

  await supabase.from('logs_operacionais').insert({
    acao: 'cancelar_cobranca',
    entidade: 'cobrancas',
    entidade_id: cobrancaId,
    usuario,
    detalhe: { aulas_liberadas: (itens ?? []).length },
  })

  return { ok: true }
}

export interface ChamadaSemMatricula {
  aula_id: number
  dia: string
  aluno: string
  turma: string
}

/**
 * Chamadas do mes (presenca ou falta) de aluno sem matricula valendo na data:
 * aulas que a geracao nunca vai cobrar (caso Alice, 16/11/2026).
 */
export async function chamadasSemMatriculaDoMes(mes: string): Promise<ChamadaSemMatricula[]> {
  const supabase = await clienteServidor()
  const { primeiro, ultimo } = limitesDoMes(mes)
  const [presencas, matriculas] = await Promise.all([
    lerTudo((a, b) =>
      supabase
        .from('presencas')
        .select('aula_id, aluno_id, aluno:alunos!aluno_id (nome), aula:aulas!inner (turma_id, status, data_hora_referencia, turma:turmas!turma_id (nome))')
        .gte('aula.data_hora_referencia', `${primeiro}T00:00:00`)
        .lte('aula.data_hora_referencia', `${ultimo}T23:59:59`)
        .order('id')
        .range(a, b),
    ),
    lerTudo((a, b) =>
      supabase
        .from('matriculas')
        .select('aluno_id, turma_id, data_inicio, data_fim, status')
        .lte('data_inicio', ultimo)
        .order('id')
        .range(a, b),
    ),
  ])

  const linhas = presencas as unknown as {
    aula_id: number
    aluno_id: number
    aluno: { nome: string } | null
    aula: { turma_id: number; status: StatusAula; data_hora_referencia: string; turma: { nome: string } | null }
  }[]
  const nomes = new Map(linhas.map((p) => [`${p.aula_id}:${p.aluno_id}`, p]))

  return chamadasSemMatricula(
    linhas.map((p) => ({
      aula_id: p.aula_id,
      aluno_id: p.aluno_id,
      turma_id: p.aula.turma_id,
      dia: String(p.aula.data_hora_referencia).slice(0, 10),
      status_aula: p.aula.status,
    })),
    (matriculas as unknown as MatriculaDoMes[]).map((m) => ({
      ...m,
      data_inicio: String(m.data_inicio).slice(0, 10),
      data_fim: m.data_fim ? String(m.data_fim).slice(0, 10) : null,
    })),
  )
    .map((c) => {
      const p = nomes.get(`${c.aula_id}:${c.aluno_id}`)!
      return { aula_id: c.aula_id, dia: c.dia, aluno: p.aluno?.nome ?? '', turma: p.aula.turma?.nome ?? '' }
    })
    .sort((x, y) => x.dia.localeCompare(y.dia) || x.aluno.localeCompare(y.aluno))
}
