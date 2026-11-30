'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { desfazerPagamento } from '../acoes'

/**
 * 30/11/2026: desfaz uma baixa lançada errada, para a gestora lançar de novo.
 * Pede confirmação, como o cancelamento do fechamento. A trava de 3 meses é
 * conferida no servidor, e o motivo aparece aqui se ela barrar.
 */
export function DesfazerPagamento({ baixaId }: { baixaId: number }) {
  const router = useRouter()
  const [confirmando, setConfirmando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)
  const [pendente, iniciar] = useTransition()

  if (!confirmando) {
    return (
      <button
        type="button"
        onClick={() => setConfirmando(true)}
        className="text-sm text-tinta-suave underline-offset-2 hover:text-erro hover:underline"
      >
        Desfazer
      </button>
    )
  }

  return (
    <span className="flex flex-col items-end gap-1 text-sm">
      <span className="flex gap-3">
        <button
          type="button"
          disabled={pendente}
          onClick={() =>
            iniciar(async () => {
              const r = await desfazerPagamento(baixaId)
              if (r.ok) router.refresh()
              else setErro(r.erros?.join(' ') ?? 'Não foi possível desfazer.')
            })
          }
          className="font-medium text-erro hover:underline"
        >
          {pendente ? 'Desfazendo…' : 'Sim, desfazer este pagamento'}
        </button>
        <button type="button" onClick={() => setConfirmando(false)} className="text-tinta-suave hover:underline">
          Voltar
        </button>
      </span>
      {erro && <span className="text-erro">{erro}</span>}
    </span>
  )
}
