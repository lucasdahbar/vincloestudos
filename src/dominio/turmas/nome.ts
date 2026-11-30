import type { Modalidade } from '@/dominio/tipos'

export interface ComponentesDoNome {
  materia: string | null
  anoEscolar: string | null
  escola: string | null
  servico: string | null
  modalidade: Modalidade | null
}

const SEPARADOR = ' · '

/**
 * Adendo v1.1, secao 5.2: o nome da turma e gerado por concatenacao e
 * recalculado sempre que um dos componentes muda. Componentes ausentes
 * (materia/escola condicionais, ou formulario ainda em preenchimento)
 * simplesmente nao entram.
 */
export function gerarNomeTurma(componentes: ComponentesDoNome): string {
  return [
    componentes.materia,
    componentes.anoEscolar,
    componentes.escola,
    componentes.servico,
    componentes.modalidade,
  ]
    .map((parte) => parte?.trim() ?? '')
    .filter((parte) => parte !== '')
    .join(SEPARADOR)
}

/**
 * O titulo do evento de uma aula so (30/11/2026, pedido do Julio): a aula que
 * mudou de modalidade leva a dela no fim do nome, sem mudar o nome da turma.
 * Nome que nao termina na modalidade da turma fica como esta.
 */
export function nomeDaAula(
  nomeDaTurma: string,
  modalidadeDaTurma: Modalidade,
  modalidadeDaAula: Modalidade,
): string {
  const fim = `${SEPARADOR}${modalidadeDaTurma}`
  if (modalidadeDaTurma === modalidadeDaAula || !nomeDaTurma.endsWith(fim)) return nomeDaTurma
  return `${nomeDaTurma.slice(0, -fim.length)}${SEPARADOR}${modalidadeDaAula}`
}
