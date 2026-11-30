'use server'

import { revalidatePath } from 'next/cache'
import { after } from 'next/server'
import { headers } from 'next/headers'
import { clienteServidor } from '@/dados/cliente'
import { sincronizarAulas } from '@/dados/aulas'
import { exigirGestora } from '@/dados/sessao'
import { limparAulasDaTurma, moverAulasDaTurma } from '@/dados/limpeza-aulas'
import { deveOferecerRenovacao, fimRenovado, resolverFim } from '@/dominio/agenda/recorrencia'
import { agoraNaEscola } from '@/dominio/agenda/relogio'
import { mudaQuandoDaTurma, validarTurma, type EntradaTurma } from '@/dominio/turmas/regras'
import { avaliarExclusaoTurma } from '@/dominio/turmas/exclusao'
import { recalcularTotais } from '@/dados/cobrancas'
import { gerarNomeTurma } from '@/dominio/turmas/nome'
import { avisarProfessorDaTurma } from '@/dados/avisos-turma'
import { apagarEventoDaTurma, atualizarAlunosNoEvento, sincronizarEventoDaTurma } from '@/dados/evento-da-turma'
import {
  executarEncerramento,
  previaEncerramento,
  type PreviaEncerramento,
} from '@/dados/encerramento'

export interface ResultadoTurma {
  ok: boolean
  erros?: string[]
  id?: number
}

export async function salvarTurma(
  id: number | null,
  entrada: EntradaTurma,
  nomesParaTitulo: {
    materia: string | null
    anoEscolar: string | null
    escola: string | null
    servico: string | null
  },
): Promise<ResultadoTurma> {
  await exigirGestora()
  const supabase = await clienteServidor()

  const { data: servico } = await supabase
    .from('servicos')
    .select('permite_materia, permite_escola')
    .eq('id', entrada.servico_id ?? -1)
    .maybeSingle()

  if (!servico) return { ok: false, erros: ['Selecione um serviço válido.'] }

  const erros = validarTurma(entrada, servico)
  if (erros.length > 0) return { ok: false, erros }

  const hojeISO = agoraNaEscola(new Date()).slice(0, 10)
  const recorrente = entrada.tipo_recorrencia === 'Recorrente'

  // O horario de antes da edicao: as aulas futuras sao movidas para o novo em
  // vez de ficarem duplicadas (ver `moverAulasDaTurma`).
  let horarioAntigo: string | null = null
  if (id !== null) {
    const { data } = await supabase
      .from('turmas')
      .select('tipo_recorrencia, data_unica, frequencia, intervalo, data_inicio, dias_semana, horario_inicio, horario_fim')
      .eq('id', id)
      .maybeSingle()
    // Bug de 31/10/2026: dia e horario so mudam pela tela de editar aula.
    const quando = data && {
      ...data,
      horario_inicio: String(data.horario_inicio),
      horario_fim: String(data.horario_fim),
      // A unica so tem data_unica; o formulario manda o padrao de hoje.
      data_inicio: data.tipo_recorrencia === 'Recorrente' ? data.data_inicio : entrada.data_inicio,
    }
    if (quando && mudaQuandoDaTurma(quando, entrada)) {
      return {
        ok: false,
        erros: ['Para mudar dia, horário, início ou repetição, use "Editar aula" na agenda da turma.'],
      }
    }
    horarioAntigo = data ? String(data.horario_inicio) : null
  }

  // Turma já renovada: salvar de novo sem informar fim não pode encurtá-la.
  let atual: { data_fim: string | null; fim_automatico: boolean } | null = null
  if (id !== null && recorrente) {
    const { data } = await supabase
      .from('turmas')
      .select('data_fim, fim_automatico')
      .eq('id', id)
      .maybeSingle()
    if (data) {
      atual = { data_fim: data.data_fim ? String(data.data_fim) : null, fim_automatico: data.fim_automatico }
    }
  }
  const fim = recorrente ? resolverFim(entrada.data_fim, entrada.data_inicio!, atual, hojeISO) : null

  const registro = {
    nome: gerarNomeTurma({ ...nomesParaTitulo, modalidade: entrada.modalidade }),
    servico_id: entrada.servico_id,
    materia_id: entrada.materia_id,
    escola_id: entrada.escola_id,
    ano_escolar_id: entrada.ano_escolar_id,
    professor_id: entrada.professor_id,
    modalidade: entrada.modalidade,
    tipo_recorrencia: entrada.tipo_recorrencia,
    data_unica: entrada.data_unica,
    // Rodada 4: os campos da regra só existem na recorrente (constraint
    // recorrencia_coerente); dia da semana, só na semanal.
    frequencia: recorrente ? entrada.frequencia : null,
    intervalo: recorrente ? entrada.intervalo : null,
    data_inicio: recorrente ? entrada.data_inicio : null,
    data_fim: fim?.data_fim ?? null,
    fim_automatico: fim?.fim_automatico ?? false,
    dias_semana: recorrente && entrada.frequencia === 'Semanal' ? entrada.dias_semana : [],
    horario_inicio: entrada.horario_inicio,
    horario_fim: entrada.horario_fim,
    status: entrada.status,
    link_videochamada: entrada.link_videochamada,
  }

  const resposta =
    id === null
      ? await supabase.from('turmas').insert(registro).select('id').single()
      : await supabase.from('turmas').update(registro).eq('id', id).select('id').single()

  if (resposta.error) return { ok: false, erros: [resposta.error.message] }

  // Materializa as aulas na hora. Sem isto a turma nasce vazia: a gestora
  // cadastra, abre a agenda e nao ve nada — parece que o sistema perdeu o
  // cadastro. Foi o que aconteceu com duas turmas reais.
  try {
    // Rodada 4: editar a regra tira as aulas futuras vazias que não cabem
    // mais nela (spec 4.2). Na criação não há o que limpar.
    if (id !== null) {
      if (horarioAntigo) await moverAulasDaTurma(resposta.data.id, horarioAntigo)
      await limparAulasDaTurma(resposta.data.id)
    }

    const hoje = new Date()
    const fimJanela = new Date(hoje.getFullYear(), hoje.getMonth() + 4, 0)
    const iso = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    // Início retroativo: as aulas passadas também nascem na hora.
    const primeira = (recorrente ? entrada.data_inicio : entrada.data_unica) ?? hojeISO
    await sincronizarAulas(primeira < hojeISO ? primeira : hojeISO, iso(fimJanela))
  } catch (e) {
    // Nao derruba o salvamento: a turma ja esta gravada, e a agenda se
    // recupera sozinha na proxima abertura.
    console.error('falha ao materializar aulas da turma:', e)
  }

  // G4: so na criacao. Reenviar a cada edicao encheria a caixa do professor de
  // avisos iguais, e o documento pede o e-mail "ao criar uma nova Turma".
  let urlBase: string | null = null
  if (id === null) {
    const cabecalhos = await headers()
    const anfitriao = cabecalhos.get('host') ?? ''
    const protocolo = anfitriao.startsWith('localhost') ? 'http' : 'https'
    urlBase = anfitriao ? `${protocolo}://${anfitriao}` : ''
  }

  // Em sequencia, de proposito: o evento (G2) cria antes a sala do Meet (G3),
  // e o aviso ao professor (G4) le o link que a sala acabou de gravar. Em dois
  // `after` separados o aviso podia sair antes, sem o link.
  after(async () => {
    try {
      const r = await sincronizarEventoDaTurma(resposta.data.id)
      if (!r.ok) console.warn('evento da turma nao sincronizado:', r.motivo)
    } catch (e) {
      // A turma ja esta gravada; o evento e reflexo dela. A proxima edicao refaz.
      console.error('falha ao sincronizar o evento da turma:', e)
    }

    if (urlBase === null) return
    try {
      await avisarProfessorDaTurma(resposta.data.id, urlBase)
    } catch (e) {
      // O aviso e conveniencia: a turma existe mesmo que o e-mail falhe.
      console.error('falha ao avisar o professor da turma nova:', e)
    }
  })

  revalidatePath('/turmas')
  revalidatePath('/agenda')
  return { ok: true, id: resposta.data.id }
}

/**
 * Encerrar turma (pedido do tio, 13/10/2026). Substitui o antigo
 * `alternarStatusTurma`, que mudava o status sem data e sem conferir alunos
 * nem cobranças — e que nenhuma tela chamava.
 */
export async function consultarEncerramento(
  id: number,
  data: string | null,
): Promise<PreviaEncerramento> {
  await exigirGestora()
  return previaEncerramento(id, data)
}

export async function encerrarTurma(
  id: number,
  data: string | null,
): Promise<{ ok: boolean; erros?: string[] }> {
  await exigirGestora()
  const r = await executarEncerramento(id, data)
  if (!r.ok) return r

  // O evento passa a terminar na véspera (ou sai, na aula única).
  after(async () => {
    try {
      const s = await sincronizarEventoDaTurma(id)
      if (!s.ok) console.warn('evento nao atualizado apos encerrar a turma:', s.motivo)
    } catch (e) {
      console.error('falha ao atualizar o evento apos encerrar a turma:', e)
    }
  })

  revalidatePath('/turmas', 'layout')
  revalidatePath('/agenda', 'layout')
  revalidatePath('/matriculas')
  revalidatePath('/cobrancas', 'layout')
  return { ok: true }
}

/**
 * "Refazer no Google": a gestora refaz a agenda de uma turma quando o selo
 * "Google desatualizado" aparece. É a mesma sincronização de quando se salva a
 * turma; repetir é seguro, porque ela só reescreve o que está diferente.
 * A espera é a própria ação (sem `after()`), para a tela mostrar o resultado.
 */
export async function refazerNoGoogle(id: number): Promise<{ ok: boolean; motivo?: string }> {
  await exigirGestora()
  let r: { ok: boolean; motivo?: string }
  try {
    r = await atualizarAlunosNoEvento(id)
  } catch (e) {
    console.error(`falha ao refazer o evento da turma ${id} no Google:`, e)
    r = { ok: false, motivo: 'Erro inesperado ao falar com o Google. Tente de novo em instantes.' }
  }
  revalidatePath('/turmas', 'layout')
  revalidatePath('/agenda', 'layout')
  return r
}

export interface PreviaExclusaoTurma {
  podeExcluir: boolean
  motivo: string
}

/**
 * O que acontece se esta turma for excluida — consultado ANTES de perguntar.
 * A regra mora em `dominio/turmas/exclusao.ts` (spec 6.1). Se qualquer
 * contagem falhar, nao libera: contar 0 por engano apagaria historico.
 */
export async function consultarExclusaoTurma(id: number): Promise<PreviaExclusaoTurma> {
  await exigirGestora()
  const supabase = await clienteServidor()
  const cabeca = { count: 'exact' as const, head: true }

  const resultados = await Promise.all([
    supabase.from('matriculas').select('id', cabeca).eq('turma_id', id).eq('status', 'Ativa'),
    supabase.from('presencas').select('id, aula:aulas!inner (turma_id)', cabeca).eq('aula.turma_id', id),
    supabase
      .from('pendencias_reposicao')
      .select('id, aula:aulas!aula_origem_id!inner (turma_id)', cabeca)
      .eq('aula.turma_id', id),
    supabase
      .from('pendencias_reposicao')
      .select('id, aula:aulas!aula_reposicao_id!inner (turma_id)', cabeca)
      .eq('aula.turma_id', id),
    // So o que passou do rascunho: item de Rascunho sai na exclusao (turma 406).
    supabase
      .from('itens_cobranca')
      .select('id, aula:aulas!inner (turma_id), cobranca:cobrancas!inner (status)', cabeca)
      .eq('aula.turma_id', id)
      .neq('cobranca.status', 'Rascunho'),
    supabase.from('itens_conta_pagar_professor').select('id', cabeca).eq('turma_id', id),
  ])

  if (resultados.some((r) => r.error)) {
    return {
      podeExcluir: false,
      motivo: 'Não foi possível conferir o histórico da turma agora. Tente de novo.',
    }
  }

  const [matriculasAtivas, presencas, comoOrigem, comoDestino, cobrancas, pagamentos] =
    resultados.map((r) => r.count ?? 0)

  return avaliarExclusaoTurma({
    matriculasAtivas,
    presencas,
    reposicoes: comoOrigem + comoDestino,
    cobrancas,
    pagamentos,
  })
}

export async function excluirTurma(id: number): Promise<{ ok: boolean; erro?: string }> {
  await exigirGestora()

  const previa = await consultarExclusaoTurma(id)
  if (!previa.podeExcluir) return { ok: false, erro: previa.motivo }

  // A agenda primeiro: depois do delete nao ha mais de onde ler qual evento
  // apagar, e ele ficaria orfao na agenda do professor para sempre.
  try {
    await apagarEventoDaTurma(id)
  } catch (e) {
    console.error('falha ao retirar o evento da agenda antes de excluir:', e)
  }

  const supabase = await clienteServidor()

  // Os itens que ainda estao so em rascunho seguram as aulas. A previa ja
  // garantiu que nenhum outro existe; o rascunho perde o item, o total e
  // refeito, e o rascunho que ficou vazio sai.
  const { data: itensRascunho, error: erroItens } = await supabase
    .from('itens_cobranca')
    .select('id, cobranca_id, aula:aulas!inner (turma_id), cobranca:cobrancas!inner (status)')
    .eq('aula.turma_id', id)
    .eq('cobranca.status', 'Rascunho')
  if (erroItens) return { ok: false, erro: erroItens.message }
  if (itensRascunho && itensRascunho.length > 0) {
    const { error } = await supabase
      .from('itens_cobranca')
      .delete()
      .in('id', itensRascunho.map((i) => i.id))
    if (error) return { ok: false, erro: error.message }
    for (const cobrancaId of new Set(itensRascunho.map((i) => i.cobranca_id as number))) {
      const { count } = await supabase
        .from('itens_cobranca')
        .select('id', { count: 'exact', head: true })
        .eq('cobranca_id', cobrancaId)
      if (count === 0) {
        await supabase.from('cobrancas').delete().eq('id', cobrancaId).eq('status', 'Rascunho')
      } else {
        await recalcularTotais(cobrancaId)
      }
    }
  }

  // As aulas geradas seguram a turma (on delete restrict). Sem historico, nao
  // ha o que preservar nelas; os links de presenca saem em cascata.
  const { error: erroAulas } = await supabase.from('aulas').delete().eq('turma_id', id)
  if (erroAulas) return { ok: false, erro: erroAulas.message }

  // As matriculas encerradas tambem seguram a turma. A previa ja garantiu que
  // nenhuma esta ativa nem deixou presenca, reposicao ou cobranca.
  const { error: erroMatriculas } = await supabase.from('matriculas').delete().eq('turma_id', id)
  if (erroMatriculas) return { ok: false, erro: erroMatriculas.message }

  const { error } = await supabase.from('turmas').delete().eq('id', id)
  if (error) return { ok: false, erro: error.message }

  revalidatePath('/turmas')
  revalidatePath('/agenda')
  revalidatePath('/cobrancas', 'layout')
  return { ok: true }
}

/**
 * Rodada 4: estende até o fim do ano seguinte as turmas com fim automático.
 * Confere de novo no servidor quais podem: a lista veio da tela.
 */
export async function estenderTurmas(ids: number[]): Promise<{ ok: boolean; erro?: string }> {
  await exigirGestora()
  const supabase = await clienteServidor()
  const hoje = agoraNaEscola(new Date()).slice(0, 10)

  const { data: turmas, error } = await supabase
    .from('turmas')
    .select('id, status, tipo_recorrencia, fim_automatico, data_fim')
    .in('id', ids)
  if (error) return { ok: false, erro: error.message }

  const alvo = (turmas ?? [])
    .map((t) => ({ ...t, data_fim: t.data_fim ? String(t.data_fim) : null }))
    .filter((t) => deveOferecerRenovacao(t, hoje))

  for (const t of alvo) {
    const { error: erro } = await supabase
      .from('turmas')
      .update({ data_fim: fimRenovado(t.data_fim!, hoje) })
      .eq('id', t.id)
    if (erro) return { ok: false, erro: erro.message }
  }

  // O evento de cada turma ganha o novo UNTIL e as exceções do ano novo.
  after(async () => {
    for (const t of alvo) {
      try {
        const r = await sincronizarEventoDaTurma(t.id)
        if (!r.ok) console.warn(`evento da turma ${t.id} nao estendido:`, r.motivo)
      } catch (e) {
        console.error(`falha ao estender o evento da turma ${t.id}:`, e)
      }
    }
  })

  revalidatePath('/turmas')
  revalidatePath('/agenda')
  return { ok: true }
}
