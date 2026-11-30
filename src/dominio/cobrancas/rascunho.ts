import type { Centavos } from '@/dominio/dinheiro'
import type { ItemMontado } from './geracao'

/**
 * Refazer o rascunho a cada "Gerar cobranças" (pedido do tio, 14/10/2026).
 *
 * Antes, gerar de novo só acrescentava as aulas que faltavam: o que já estava
 * no rascunho nunca era revisto, e continuava lá mesmo depois de o aluno ser
 * desmatriculado, a aula ser cancelada ou a gestora decidir não cobrar. Agora
 * o rascunho acompanha o que o mês pede neste momento.
 *
 * Esta função só planeja; quem aplica, numa transação, é a função
 * `aplicar_plano_rascunho` no banco. Cobrança confirmada nunca entra aqui.
 */
export interface ItemDoRascunho {
  id: number
  aula_id: number
  aluno_id: number
  descricao: string
  valor_original: Centavos
  desconto: Centavos
  /** Item da diferenca de servico (24/11/2026): outro item da mesma aula. */
  diferenca_id?: number | null
}

export interface PlanoDoRascunho {
  /** Ids dos itens que deixaram de valer. */
  apagar: number[]
  atualizar: {
    id: number
    descricao: string
    valor_original: Centavos
    desconto: Centavos
    valor_final: Centavos
  }[]
  inserir: ItemMontado[]
}

/**
 * Por aula E aluno: numa turma em grupo, o colega é outro item. A diferença da
 * troca de serviço (24/11/2026) é mais um item da mesma aula.
 */
const chave = (i: { aula_id: number; aluno_id: number; diferenca_id?: number | null }) =>
  `${i.aula_id}:${i.aluno_id}:${i.diferenca_id ?? ''}`

/**
 * O que o rascunho do responsavel deve conter (30/11/2026). Se nada do que a
 * montagem devolve tem valor, nao ha o que cobrar: a cobranca de R$ 0,00 nao
 * pode ser confirmada nem receber baixa e so polui a lista. O caso tipico e a
 * reposicao em turma de mesmo valor depois de o mes ja ter sido confirmado. O
 * item de R$ 0,00 so entra quando vai junto de algo a cobrar, para a familia
 * ver a reposicao listada. A reposicao continua registrada na pendencia e na
 * presenca; o pagamento do professor nao depende desse item.
 */
export function devidosDoRascunho(montados: ItemMontado[]): ItemMontado[] {
  return montados.some((m) => m.valor_final > 0) ? montados : []
}

/**
 * Compara o que está no rascunho com o que a montagem devolve agora.
 *
 * O desconto digitado à mão é da gestora e sobrevive: só é limitado ao novo
 * valor da aula, para nunca passar dele. O item excluído à mão volta na
 * próxima geração (decisão do tio, 14/10/2026) — quem não quer cobrar uma aula
 * usa o "não cobrar", que a montagem respeita.
 */
export function planejarRascunho(
  existentes: ItemDoRascunho[],
  montados: ItemMontado[],
): PlanoDoRascunho {
  const devidos = new Map(montados.map((m) => [chave(m), m]))
  const jaNoRascunho = new Set(existentes.map((e) => chave(e)))

  const apagar: number[] = []
  const atualizar: PlanoDoRascunho['atualizar'] = []

  for (const e of existentes) {
    const devido = devidos.get(chave(e))
    if (!devido) {
      apagar.push(e.id)
      continue
    }

    const desconto = Math.min(e.desconto, devido.valor_original)
    const mudou =
      devido.valor_original !== e.valor_original ||
      devido.descricao !== e.descricao ||
      desconto !== e.desconto
    if (mudou) {
      atualizar.push({
        id: e.id,
        descricao: devido.descricao,
        valor_original: devido.valor_original,
        desconto,
        valor_final: devido.valor_original - desconto,
      })
    }
  }

  const inserir = montados.filter((m) => !jaNoRascunho.has(chave(m)))

  return { apagar, atualizar, inserir }
}

const plural = (n: number, um: string, varios: string) => `${n} ${n === 1 ? um : varios}`

/** O que a tela diz depois de gerar: só o que mudou. */
export function resumoDaGeracao(r: {
  criadas: number
  adicionados: number
  removidos: number
  atualizados: number
}): string {
  const partes = [
    r.criadas > 0 && plural(r.criadas, 'cobrança criada', 'cobranças criadas'),
    r.adicionados > 0 && plural(r.adicionados, 'aula adicionada', 'aulas adicionadas'),
    r.removidos > 0 && plural(r.removidos, 'aula removida', 'aulas removidas'),
    r.atualizados > 0 && plural(r.atualizados, 'aula atualizada', 'aulas atualizadas'),
  ].filter((p): p is string => Boolean(p))

  return partes.length > 0
    ? `${partes.join(', ')}.`
    : 'Nada mudou: os rascunhos já estavam em dia. Cobranças confirmadas não são alteradas.'
}
