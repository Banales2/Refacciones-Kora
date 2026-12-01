/**
 * Un teléfono de México llevado a sus 10 dígitos, que es como se guarda.
 *
 * Llega de muchas formas: tecleado ("33 1234 5678", "(33) 1234-5678",
 * "+52 33 1234 5678") o de WhatsApp, que manda el número internacional sin
 * signos y, en los celulares de México, a veces con el "1" de antes:
 * "5213312345678" o "523312345678". Las cuatro son el mismo chofer, y la única
 * forma de reconocerlo siempre es quedarse con los 10 dígitos.
 *
 * Devuelve null si no es un número de México de 10 dígitos.
 */
export function telefonoMx(valor: string | null | undefined): string | null {
  const d = (valor ?? '').replace(/\D/g, '')
  if (d.length === 10) return d
  if (d.length === 12 && d.startsWith('52')) return d.slice(2)
  if (d.length === 13 && d.startsWith('521')) return d.slice(3)
  return null
}
