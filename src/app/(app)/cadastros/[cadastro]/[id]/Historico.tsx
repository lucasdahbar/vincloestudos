'use client'

import Link from 'next/link'
import { useMemo, useState } from 'react'
import { Cartao } from '@/ui/Cartao'
import { Selo } from '@/ui/Selo'
import type { EventoDoHistorico, TipoDeEvento } from '@/dominio/historico/linha-do-tempo'

const FILTROS: { valor: TipoDeEvento | 'tudo'; rotulo: string }[] = [
  { valor: 'tudo', rotulo: 'Tudo' },
  { valor: 'matricula', rotulo: 'Matrículas' },
  { valor: 'aula', rotulo: 'Aulas' },
  { valor: 'reposicao', rotulo: 'Ausências e reposições' },
  { valor: 'financeiro', rotulo: 'Financeiro' },
]

const SELO: Record<TipoDeEvento, string> = {
  matricula: 'Matrícula',
  aula: 'Aula',
  reposicao: 'Reposição',
  financeiro: 'Financeiro',
}

const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro']
const PASSO = 60

function quandoBR(quando: string): string {
  const [d, h] = quando.split('T')
  const [, m, dia] = d.split('-')
  return h ? `${dia}/${m} ${h}` : `${dia}/${m}`
}

/** Historico do aluno/responsavel (pedido do Julio, 07/12/2026). */
export function Historico({ eventos, mostrarAluno }: { eventos: EventoDoHistorico[]; mostrarAluno: boolean }) {
  const [filtro, setFiltro] = useState<TipoDeEvento | 'tudo'>('tudo')
  const [limite, setLimite] = useState(PASSO)

  const filtrados = useMemo(
    () => (filtro === 'tudo' ? eventos : eventos.filter((e) => e.tipo === filtro)),
    [eventos, filtro],
  )
  const visiveis = filtrados.slice(0, limite)

  // Agrupa por mes, mantendo a ordem (mais recente primeiro).
  const grupos: { mes: string; itens: EventoDoHistorico[] }[] = []
  for (const e of visiveis) {
    const [a, m] = e.quando.split('-')
    const mes = `${MESES[Number(m) - 1]} de ${a}`
    if (grupos.at(-1)?.mes !== mes) grupos.push({ mes, itens: [] })
    grupos.at(-1)!.itens.push(e)
  }

  return (
    <Cartao>
      <h2 className="text-lg">Histórico</h2>
      <p className="mb-3 mt-1 text-sm text-tinta-suave">
        Tudo que o sistema registra, do mais recente para o mais antigo.
      </p>

      <div className="mb-4 flex flex-wrap gap-2">
        {FILTROS.map((f) => (
          <button
            key={f.valor}
            type="button"
            onClick={() => {
              setFiltro(f.valor)
              setLimite(PASSO)
            }}
            aria-pressed={filtro === f.valor}
            className={`rounded-full border px-3 py-1 text-sm ${
              filtro === f.valor
                ? 'border-destaque bg-destaque-suave text-destaque-forte'
                : 'border-borda text-tinta-suave hover:border-destaque'
            }`}
          >
            {f.rotulo}
          </button>
        ))}
      </div>

      {filtrados.length === 0 ? (
        <p className="text-tinta-suave">Nada registrado ainda.</p>
      ) : (
        <div className="flex flex-col gap-5">
          {grupos.map((g) => (
            <section key={g.mes}>
              <h3 className="mb-1 text-sm font-medium capitalize text-tinta-suave">{g.mes}</h3>
              <ul className="divide-y divide-borda/60">
                {g.itens.map((e, i) => (
                  <li key={i} className="flex flex-wrap items-start gap-x-3 gap-y-1 py-2">
                    <span className="w-24 shrink-0 text-sm tabular-nums text-tinta-suave">{quandoBR(e.quando)}</span>
                    <div className="min-w-0 flex-1">
                      <div>
                        {e.href ? (
                          <Link href={e.href} className="font-medium text-destaque hover:underline">
                            {e.titulo}
                          </Link>
                        ) : (
                          <span className="font-medium">{e.titulo}</span>
                        )}
                        {mostrarAluno && e.aluno && <span className="text-tinta-suave"> · {e.aluno}</span>}
                      </div>
                      {e.detalhe && <p className="text-sm text-tinta-suave">{e.detalhe}</p>}
                    </div>
                    <Selo tom="encerrado">{SELO[e.tipo]}</Selo>
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {filtrados.length > limite && (
            <button
              type="button"
              onClick={() => setLimite((l) => l + PASSO)}
              className="self-start text-sm font-medium text-destaque hover:underline"
            >
              Ver mais ({filtrados.length - limite} restantes)
            </button>
          )}
        </div>
      )}
    </Cartao>
  )
}
