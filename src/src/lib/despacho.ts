// Comparar números de despacho de la bomba. Espejo de
// `api/src/shared/despacho.ts`: si cambia uno, cambia el otro.

/** Los dígitos del número principal, sin ceros a la izquierda; null si no hay. */
function normalizarDespacho(d: string | null | undefined): string | null {
  if (!d) return null
  const digitos = d.split('-')[0].replace(/\D/g, '').replace(/^0+/, '')
  return digitos.length >= 3 ? digitos : null
}

/**
 * Los dos traen número y difieren en más de un dígito: no pueden ser la misma
 * carga por un error de lectura.
 */
export function despachoContradice(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = normalizarDespacho(a), y = normalizarDespacho(b)
  if (x === null || y === null || x === y) return false
  if (x.length !== y.length) return true
  let diferentes = 0
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) diferentes++
  return diferentes > 1
}
