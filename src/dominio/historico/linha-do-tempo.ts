/**
 * Historico do aluno/responsavel (pedido do Julio, 07/12/2026, depois do caso
 * das aulas da Luana de 30/11): uma linha do tempo com o que o banco ja guarda,
 * para a gestora achar sozinha o que aconteceu com um aluno.
 *
 * Parte 1: so le o que existe. "Quem fez" so aparece onde o banco ja registra
 * (log de matricula, 16/11/2026); o resto fica para a parte 2.
 *
 * Regra pura: a camada de dados junta as linhas e esta funcao as transforma em
 * eventos. Datas chegam ja no horario da escola ('YYYY-MM-DD' ou
 * 'YYYY-MM-DDTHH:mm'), entao a ordenacao e por texto.
 */
import { formatarBRL, type Centavos } from '@/dominio/dinheiro'
import { rotuloDoStatus } from '@/dominio/cobrancas/lista'

export type TipoDeEvento = 'matricula' | 'aula' | 'reposicao' | 'financeiro'

export interface EventoDoHistorico {
  quando: string
  tipo: TipoDeEvento
  titulo: string
  detalhe?: string
  /** Nome do aluno: no historico do responsavel diz de qual filho e. */
  aluno?: string
  href?: string
}

interface PeriodoDeMatricula {
  aluno_id: number
  turma_id: number
  data_inicio: string
  data_fim: string | null
}

export interface FontesDoHistorico {
  alunos: Record<number, string>
  turmas: Record<number, string>
  aulas: Record<number, { turma_id: number; quando: string }>
  matriculas: (PeriodoDeMatricula & { id: number; flag_reposicao: boolean; criada_em: string })[]
  logsDeMatricula: {
    acao: string
    usuario: string | null
    criado_em: string
    antes: PeriodoDeMatricula
    depois: PeriodoDeMatricula | null
  }[]
  presencas: { aluno_id: number; aula_id: number; presente: boolean }[]
  pendencias: {
    aluno_id: number
    aula_origem_id: number
    origem: string
    status: string
    aula_reposicao_id: number | null
  }[]
  cobrancas: {
    id: number
    mes_referencia: string
    criada_em: string
    status: string
    valor_total: Centavos
    /** A parte dos alunos deste historico; no do responsavel, o total. */
    valorDosAlunos: Centavos
  }[]
  recebimentos: { cobranca_id: number; mes_referencia: string; valor: Centavos; data: string; forma: string | null }[]
  creditos: { id: number; aluno_id: number | null; valor: Centavos; descricao: string | null; criada_em: string }[]
  usosDeCredito: { credito_id: number; tipo: string; valor: Centavos; data: string }[]
}

function dataBR(iso: string | null): string {
  if (!iso) return '(sem fim)'
  const [a, m, d] = iso.slice(0, 10).split('-')
  return `${d}/${m}/${a}`
}

function mesBR(iso: string): string {
  const [a, m] = iso.split('-')
  return `${m}/${a}`
}

function periodo(p: PeriodoDeMatricula): string {
  return `${dataBR(p.data_inicio)} a ${dataBR(p.data_fim)}`
}

export function montarLinhaDoTempo(f: FontesDoHistorico): EventoDoHistorico[] {
  const ev: EventoDoHistorico[] = []
  const turma = (id: number) => f.turmas[id] ?? `turma ${id}`
  const aluno = (id: number | null) => (id == null ? undefined : f.alunos[id])

  for (const m of f.matriculas) {
    const base = { tipo: 'matricula' as const, aluno: aluno(m.aluno_id), href: `/turmas/${m.turma_id}` }
    if (m.flag_reposicao) {
      ev.push({ ...base, quando: m.data_inicio, titulo: `Reposição na turma ${turma(m.turma_id)}` })
      continue
    }
    ev.push({ ...base, quando: m.data_inicio, titulo: `Entrou na turma ${turma(m.turma_id)}` })
    if (m.data_fim) ev.push({ ...base, quando: m.data_fim, titulo: `Saiu da turma ${turma(m.turma_id)}` })
  }

  for (const l of f.logsDeMatricula) {
    const por = l.usuario ? ` · por ${l.usuario}` : ''
    const base = { tipo: 'matricula' as const, quando: l.criado_em, aluno: aluno(l.antes.aluno_id) }
    if (l.acao === 'excluir_matricula') {
      ev.push({ ...base, titulo: `Matrícula excluída da turma ${turma(l.antes.turma_id)}`, detalhe: `Período era ${periodo(l.antes)}${por}` })
    } else if (l.depois) {
      const mudouTurma = l.antes.turma_id !== l.depois.turma_id
      ev.push({
        ...base,
        titulo: `Matrícula alterada na turma ${turma(l.depois.turma_id)}`,
        detalhe: `${mudouTurma ? `Veio da turma ${turma(l.antes.turma_id)} · ` : ''}Período: ${periodo(l.antes)} → ${periodo(l.depois)}${por}`,
      })
    }
  }

  for (const p of f.presencas) {
    const a = f.aulas[p.aula_id]
    if (!a) continue
    ev.push({
      quando: a.quando,
      tipo: 'aula',
      titulo: `${p.presente ? 'Presença' : 'Falta'} em ${turma(a.turma_id)}`,
      aluno: aluno(p.aluno_id),
      href: `/agenda/aulas/${p.aula_id}`,
    })
  }

  for (const p of f.pendencias) {
    const a = f.aulas[p.aula_origem_id]
    if (!a) continue
    const destino = p.aula_reposicao_id ? f.aulas[p.aula_reposicao_id] : undefined
    ev.push({
      quando: a.quando,
      tipo: 'reposicao',
      titulo: `${p.origem === 'Aviso' ? 'Avisou que não vem' : 'Faltou, ficou reposição'} em ${turma(a.turma_id)}`,
      detalhe: `Reposição: ${p.status}${destino ? ` · em ${dataBR(destino.quando)}, ${turma(destino.turma_id)}` : ''}`,
      aluno: aluno(p.aluno_id),
      href: `/agenda/aulas/${p.aula_origem_id}`,
    })
  }

  for (const c of f.cobrancas) {
    const valor =
      c.valorDosAlunos === c.valor_total
        ? formatarBRL(c.valor_total)
        : `${formatarBRL(c.valorDosAlunos)} deste aluno, de ${formatarBRL(c.valor_total)}`
    ev.push({
      quando: c.criada_em,
      tipo: 'financeiro',
      titulo: `Cobrança de ${mesBR(c.mes_referencia)} gerada`,
      detalhe: `${valor} · ${rotuloDoStatus(c.status)}`,
      href: `/cobrancas/${c.id}`,
    })
  }

  for (const r of f.recebimentos) {
    ev.push({
      quando: r.data,
      tipo: 'financeiro',
      titulo: 'Pagamento recebido',
      detalhe: `${formatarBRL(r.valor)}${r.forma ? ` (${r.forma})` : ''} · cobrança de ${mesBR(r.mes_referencia)}`,
      href: `/cobrancas/${r.cobranca_id}`,
    })
  }

  const alunoDoCredito = new Map(f.creditos.map((c) => [c.id, c.aluno_id]))
  for (const c of f.creditos) {
    ev.push({
      quando: c.criada_em,
      tipo: 'financeiro',
      titulo: 'Crédito gerado',
      detalhe: `${formatarBRL(c.valor)}${c.descricao ? ` · ${c.descricao}` : ''}`,
      aluno: aluno(c.aluno_id),
      href: '/creditos',
    })
  }
  for (const u of f.usosDeCredito) {
    ev.push({
      quando: u.data,
      tipo: 'financeiro',
      titulo: `Crédito usado: ${u.tipo}`,
      detalhe: formatarBRL(u.valor),
      aluno: aluno(alunoDoCredito.get(u.credito_id) ?? null),
      href: '/creditos',
    })
  }

  // Mais recente primeiro; sort e estavel, entao empate mantem a ordem acima.
  return ev.sort((a, b) => (a.quando < b.quando ? 1 : a.quando > b.quando ? -1 : 0))
}
