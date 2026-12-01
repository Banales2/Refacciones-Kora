// Teléfonos de México: se guardan en sus 10 dígitos. Espeja
// api/src/shared/telefono.ts.

/**
 * "33 1234 5678", "(33) 1234-5678", "+52 33 1234 5678" y el "5213312345678"
 * que manda WhatsApp dan "3312345678". Null si no es un número de 10 dígitos.
 */
export function telefonoMx(valor: string | null | undefined): string | null {
  const d = (valor ?? '').replace(/\D/g, '')
  if (d.length === 10) return d
  if (d.length === 12 && d.startsWith('52')) return d.slice(2)
  if (d.length === 13 && d.startsWith('521')) return d.slice(3)
  return null
}

/** "3312345678" → "33 1234 5678", para leerlo de un vistazo. */
export function formatTelefono(t: string | null | undefined): string {
  if (!t || t.length !== 10) return t ?? ''
  return `${t.slice(0, 2)} ${t.slice(2, 6)} ${t.slice(6)}`
}
