// Fotos de tickets y vales: reducirlas antes de mandarlas, y recibirlas
// pegadas con Ctrl+V. Lo usan el botón "Leer foto" de los formularios y la
// bandeja de capturas.
import { useEffect, useRef } from 'react'

// Lado mayor de la foto que se manda. Un ticket se lee bien a esta medida y la
// foto pasa de unos 4 MB a unos 300 KB: sube rápido con los datos del teléfono.
const LADO_MAX = 1600

/** La foto reducida a JPEG, en base64 sin el prefijo `data:`. */
export async function reducirFoto(imagen: Blob): Promise<{ imagen: string; media_type: string }> {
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
// Un solo escucha para toda la página, y el pegado va al receptor montado más
// reciente: si hay dos lugares abiertos (una pestaña detrás de un modal), las
// fotos van al de enfrente, no a los dos.
const receptores: ((imgs: Blob[]) => void)[] = []

function alPegar(e: ClipboardEvent) {
  const receptor = receptores[receptores.length - 1]
  if (!receptor) return
  const imagenes = Array.from(e.clipboardData?.items ?? [])
    .filter((i) => i.kind === 'file' && i.type.startsWith('image/'))
    .map((i) => i.getAsFile())
    .filter((f): f is File => f !== null)
  // Sin imagen es un pegado normal de texto: se deja pasar al campo.
  if (!imagenes.length) return
  e.preventDefault()
  receptor(imagenes)
}

/** Recibe las imágenes pegadas con Ctrl+V mientras el componente está montado. */
export function usePegarImagenes(alRecibir: (imgs: Blob[]) => void) {
  // El escucha llama siempre a la versión más nueva de `alRecibir` sin
  // volver a registrarse en cada render.
  const ref = useRef(alRecibir)
  useEffect(() => { ref.current = alRecibir })
  useEffect(() => {
    const receptor = (imgs: Blob[]) => ref.current(imgs)
    receptores.push(receptor)
    if (receptores.length === 1) document.addEventListener('paste', alPegar)
    return () => {
      receptores.splice(receptores.indexOf(receptor), 1)
      if (receptores.length === 0) document.removeEventListener('paste', alPegar)
    }
  }, [])
}

/** El navegador deja leer imágenes del portapapeles con un botón (Chrome, Edge, Safari). */
export const puedeLeerPortapapeles = typeof navigator !== 'undefined' && !!navigator.clipboard?.read

/** Las imágenes copiadas, leídas con un botón. Lanza si el navegador no deja. */
export async function imagenesDelPortapapeles(): Promise<Blob[]> {
  const imgs: Blob[] = []
  for (const item of await navigator.clipboard.read()) {
    const tipo = item.types.find((t) => t.startsWith('image/'))
    if (tipo) imgs.push(await item.getType(tipo))
  }
  return imgs
}
