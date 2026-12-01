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

/**
 * Los dos despachos difieren en UN solo dígito, en la misma posición: un 6
 * leído como 8, un 1 como 7. Es el error típico de teclear o de leer una foto.
 *
 * Ojo: los despachos de una estación son consecutivos, así que uno casi igual
 * puede ser la carga de OTRA unidad. Por eso esto solo vale junto con los
 * litros o el importe (ver `proponer`), nunca solo.
 */
export function despachoCasiIgual(a: string | null, b: string | null): boolean {
  if (!a || !b || a.length !== b.length || a === b) return false
  let diferentes = 0
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diferentes++
  return diferentes === 1
}
