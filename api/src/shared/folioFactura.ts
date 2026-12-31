// El folio de una factura de gasolinera, escrito de varias formas.
//
// El papel imprime la serie y el número ("G-44703") y quien captura a mano pone
// lo que ve: "G44703", "g 44703" o solo "44703". Es la misma factura.

/** Los dígitos del final, sin ceros a la izquierda: "G-044703" → "44703". */
export function numeroFinal(folio: string): string {
  return (/(\d+)\s*$/.exec(folio)?.[1] ?? '').replace(/^0+(?=\d)/, '')
}

/**
 * ¿Son el mismo folio? Igual sin contar signos ni mayúsculas, o uno de los dos
 * viene sin serie y el número coincide. Con dos series distintas ("G-44703" y
 * "CF-44703") son dos facturas.
 */
export function mismoFolio(a: string, b: string): boolean {
  const limpio = (f: string) => f.toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (limpio(a) === limpio(b)) return true
  const sinSerie = (f: string) => /^\s*\d+\s*$/.test(f)
  if (!sinSerie(a) && !sinSerie(b)) return false
  return numeroFinal(a) !== '' && numeroFinal(a) === numeroFinal(b)
}
