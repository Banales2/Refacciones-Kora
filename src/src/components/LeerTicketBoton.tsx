// Botón "Leer foto": elige la foto (galería o cámara en el teléfono, archivo en
// la computadora) o la PEGA, la reduce y la manda a leer. Lo leído llena el
// formulario, que se revisa y se guarda como siempre: es un atajo para no
// teclear, no un camino aparte. Si falla, se captura a mano igual que antes.
//
// Pegar es el camino de la computadora: en WhatsApp Web, clic derecho en la
// foto → "Copiar imagen", y Ctrl+V con el formulario abierto. No hace falta
// descargarla.
import { useEffect, useRef } from 'react'
import { Button, Group, Tooltip } from '@mantine/core'
import { IconCamera, IconClipboard } from '@tabler/icons-react'
import { useLeerTicket, type LecturaTicket } from '../hooks/useRecargas'

// Lado mayor de la foto que se manda. Un ticket se lee bien a esta medida y la
// foto pasa de unos 4 MB a unos 300 KB: sube rápido con los datos del teléfono.
const LADO_MAX = 1600

/** La foto reducida a JPEG, en base64 sin el prefijo `data:`. */
async function reducir(imagen: Blob): Promise<{ imagen: string; media_type: string }> {
  const bitmap = await createImageBitmap(imagen)
  const escala = Math.min(1, LADO_MAX / Math.max(bitmap.width, bitmap.height))
  const canvas = document.createElement('canvas')
  canvas.width  = Math.round(bitmap.width * escala)
  canvas.height = Math.round(bitmap.height * escala)
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  bitmap.close()
  const dataUrl = canvas.toDataURL('image/jpeg', 0.85)
  return { imagen: dataUrl.slice(dataUrl.indexOf(',') + 1), media_type: 'image/jpeg' }
}

// ── Ctrl+V ──
//
// Un solo escucha para toda la página, y el pegado va al botón montado más
// reciente: si hay dos formularios abiertos (una pestaña detrás de un modal),
// la foto va al de enfrente, no a los dos.
const receptores: ((img: Blob) => void)[] = []

function alPegar(e: ClipboardEvent) {
  const receptor = receptores[receptores.length - 1]
  if (!receptor) return
  const archivo = Array.from(e.clipboardData?.items ?? [])
    .find((i) => i.kind === 'file' && i.type.startsWith('image/'))
    ?.getAsFile()
  // Sin imagen es un pegado normal de texto: se deja pasar al campo.
  if (!archivo) return
  e.preventDefault()
  receptor(archivo)
}

/** El navegador deja leer imágenes del portapapeles con un botón (Chrome, Edge, Safari). */
const puedeLeerPortapapeles = typeof navigator !== 'undefined' && !!navigator.clipboard?.read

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
      onLeido(await leer.mutateAsync(await reducir(imagen)))
    } catch (err) {
      onError(err instanceof Error ? err.message : 'No se pudo leer la foto. Captúralo a mano.')
    }
  }

  // El escucha llama siempre a la versión más nueva de `procesar` (trae los
  // `onLeido` del último render), sin volver a registrarse en cada uno.
  const procesarRef = useRef(procesar)
  useEffect(() => { procesarRef.current = procesar })
  useEffect(() => {
    const receptor = (img: Blob) => { void procesarRef.current(img) }
    receptores.push(receptor)
    if (receptores.length === 1) document.addEventListener('paste', alPegar)
    return () => {
      receptores.splice(receptores.indexOf(receptor), 1)
      if (receptores.length === 0) document.removeEventListener('paste', alPegar)
    }
  }, [])

  async function elegido(archivo: File | undefined) {
    if (archivo) await procesar(archivo)
    // Para poder volver a elegir la misma foto.
    if (input.current) input.current.value = ''
  }

  async function pegarConBoton() {
    try {
      for (const item of await navigator.clipboard.read()) {
        const tipo = item.types.find((t) => t.startsWith('image/'))
        if (tipo) { await procesar(await item.getType(tipo)); return }
      }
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
