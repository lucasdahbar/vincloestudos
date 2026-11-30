import { describe, expect, it } from 'vitest'
import { gerarNomeTurma, nomeDaAula } from './nome'

describe('gerarNomeTurma', () => {
  it('concatena todos os componentes na ordem do requisito', () => {
    expect(
      gerarNomeTurma({
        materia: 'Matemática',
        anoEscolar: '9º ano',
        escola: 'Colégio São José',
        servico: 'Reforço',
        modalidade: 'Presencial',
      }),
    ).toBe('Matemática · 9º ano · Colégio São José · Reforço · Presencial')
  })

  it('omite materia quando o servico nao permite', () => {
    expect(
      gerarNomeTurma({
        materia: null,
        anoEscolar: '7º ano',
        escola: 'Colégio São José',
        servico: 'Aulão de revisão',
        modalidade: 'Online',
      }),
    ).toBe('7º ano · Colégio São José · Aulão de revisão · Online')
  })

  it('omite escola quando o servico nao permite', () => {
    expect(
      gerarNomeTurma({
        materia: 'Português',
        anoEscolar: '7º ano',
        escola: null,
        servico: 'Aula particular',
        modalidade: 'Online',
      }),
    ).toBe('Português · 7º ano · Aula particular · Online')
  })

  it('ignora componentes vazios ou so com espacos', () => {
    expect(
      gerarNomeTurma({
        materia: '  ',
        anoEscolar: '1º ano',
        escola: '',
        servico: 'Reforço',
        modalidade: 'Presencial',
      }),
    ).toBe('1º ano · Reforço · Presencial')
  })

  it('descreve a turma incompleta enquanto o formulario e preenchido', () => {
    expect(
      gerarNomeTurma({
        materia: null,
        anoEscolar: null,
        escola: null,
        servico: null,
        modalidade: null,
      }),
    ).toBe('')
  })
})

// 30/11/2026: a aula que mudou de modalidade não pode levar a da turma no título.
describe('nomeDaAula', () => {
  const nome = 'Português · 6º ano · Colégio Santo Inácio · Aula regular de reforço 1h - individual · Online'

  it('troca a modalidade do fim do nome pela da aula', () => {
    expect(nomeDaAula(nome, 'Online', 'Presencial')).toBe(
      'Português · 6º ano · Colégio Santo Inácio · Aula regular de reforço 1h - individual · Presencial',
    )
  })

  it('mantém o nome quando a modalidade é a mesma', () => {
    expect(nomeDaAula(nome, 'Online', 'Online')).toBe(nome)
  })

  it('não mexe em nome que não termina na modalidade da turma', () => {
    expect(nomeDaAula('Turma editada à mão', 'Online', 'Presencial')).toBe('Turma editada à mão')
  })
})
