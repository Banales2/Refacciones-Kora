// Botón "Leer foto": elige la foto (galería o cámara en el teléfono, archivo en
// la computadora) o la PEGA, la reduce y la manda a leer. Lo leído llena el
// formulario, que se revisa y se guarda como siempre: es un atajo para no
// teclear, no un camino aparte. Si falla, se captura a mano igual que antes.
//
// Pegar es el camino de la computadora: en WhatsApp Web, clic derecho en la
// foto → "Copiar imagen", y Ctrl+V con el formulario abierto. No hace falta
// descargarla.
import { useRef } from 'react'
import { Button, Group, Tooltip } from '@mantine/core'
import { IconCamera, IconClipboard } from '@tabler/icons-react'
import { useLeerTicket, type LecturaTicket } from '../hooks/useRecargas'
import {
  imagenesDelPortapapeles, puedeLeerPortapapeles, reducirFoto, usePegarImagenes,
} from '../lib/fotos'

export default function LeerTicketBoton({ onLeido, onError, label = 'Leer foto del ticket' }: {
  onLeido: (l: LecturaTicket) => void
  onError: (mensaje: string) => void
  label?: string
}) {
  const input = useRef<HTMLInputElement>(null)
  const leer = useLeerTicket()

  async function procesar(imagen: Blob) {
    if (leer.isPending) return
    try {
      onLeido(await leer.mutateAsync(await reducirFoto(imagen)))
    } catch (err) {
      onError(err instanceof Error ? err.message : 'No se pudo leer la foto. Captúralo a mano.')
    }
  }

  // Aquí se lee una a la vez: si pegan varias, la primera.
  usePegarImagenes((imgs) => { void procesar(imgs[0]) })

  async function elegido(archivo: File | undefined) {
    if (archivo) await procesar(archivo)
    // Para poder volver a elegir la misma foto.
    if (input.current) input.current.value = ''
  }

  async function pegarConBoton() {
    try {
      const [img] = await imagenesDelPortapapeles()
      if (img) { await procesar(img); return }
      onError('No hay una imagen copiada. Copia la foto (en WhatsApp: clic derecho → Copiar imagen) y vuelve a intentar.')
    } catch {
      onError('El navegador no dejó leer lo copiado. Pega con Ctrl+V o elige la foto.')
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
      <Group gap={6} wrap="nowrap">
        <Tooltip label="También puedes pegar la foto con Ctrl+V" withArrow>
          <Button
            variant="light" size="xs" leftSection={<IconCamera size={14} />}
            loading={leer.isPending} onClick={() => input.current?.click()}
          >
            {label}
          </Button>
        </Tooltip>
        {puedeLeerPortapapeles && (
          <Button
            variant="subtle" size="xs" leftSection={<IconClipboard size={14} />}
            disabled={leer.isPending} onClick={pegarConBoton}
          >
            Pegar
          </Button>
        )}
      </Group>
    </>
  )
}
