// Botón "Leer foto del ticket": elige la foto (galería o cámara en el teléfono,
// archivo en la computadora), la reduce y la manda a leer. Lo leído llena el formulario de
// la recarga, que se revisa y se guarda como siempre: es un atajo para no
// teclear, no un camino aparte. Si falla, se captura a mano igual que antes.
import { useRef } from 'react'
import { Button } from '@mantine/core'
import { IconCamera } from '@tabler/icons-react'
import { useLeerTicket, type LecturaTicket } from '../hooks/useRecargas'

// Lado mayor de la foto que se manda. Un ticket se lee bien a esta medida y la
// foto pasa de unos 4 MB a unos 300 KB: sube rápido con los datos del teléfono.
const LADO_MAX = 1600

/** La foto reducida a JPEG, en base64 sin el prefijo `data:`. */
async function reducir(archivo: File): Promise<{ imagen: string; media_type: string }> {
  const bitmap = await createImageBitmap(archivo)
  const escala = Math.min(1, LADO_MAX / Math.max(bitmap.width, bitmap.height))
  const canvas = document.createElement('canvas')
  canvas.width  = Math.round(bitmap.width * escala)
  canvas.height = Math.round(bitmap.height * escala)
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  bitmap.close()
  const dataUrl = canvas.toDataURL('image/jpeg', 0.85)
  return { imagen: dataUrl.slice(dataUrl.indexOf(',') + 1), media_type: 'image/jpeg' }
}

export default function LeerTicketBoton({ onLeido, onError, label = 'Leer foto del ticket' }: {
  onLeido: (l: LecturaTicket) => void
  onError: (mensaje: string) => void
  label?: string
}) {
  const input = useRef<HTMLInputElement>(null)
  const leer = useLeerTicket()

  async function elegido(archivo: File | undefined) {
    if (!archivo) return
    try {
      const img = await reducir(archivo)
      onLeido(await leer.mutateAsync(img))
    } catch (err) {
      onError(err instanceof Error ? err.message : 'No se pudo leer el ticket. Captúralo a mano.')
    } finally {
      // Para poder volver a elegir la misma foto.
      if (input.current) input.current.value = ''
    }
  }

  return (
    <>
      {/* Sin `capture`: forzaría la cámara, y los tickets llegan casi siempre
          como foto de WhatsApp, ya guardada en la galería. */}
      <input
        ref={input} type="file" accept="image/*" hidden
        onChange={(e) => elegido(e.currentTarget.files?.[0])}
      />
      <Button
        variant="light" size="xs" leftSection={<IconCamera size={14} />}
        loading={leer.isPending} onClick={() => input.current?.click()}
      >
        {label}
      </Button>
    </>
  )
}
