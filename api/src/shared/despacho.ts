/**
 * Número de despacho de la bomba, llevado a una forma comparable.
 *
 * La factura lo trae de `NoIdentificacion` ("576356-0", "34006") y el ticket lo
 * imprime a su manera ("DESPACHO: 0576356", "Desp 576356-0"). Se comparan solo
 * los dígitos del número principal —lo que va antes del guion, que en las
 * facturas vistas es la posición o la manguera—, sin ceros a la izquierda.
 *
 * Devuelve null si no queda número: un despacho vacío no casa con nada.
 */
export function normalizarDespacho(d: string | null | undefined): string | null {
  if (!d) return null
  const principal = d.split('-')[0]
  const digitos = principal.replace(/\D/g, '').replace(/^0+/, '')
  return digitos.length >= 3 ? digitos : null
}
