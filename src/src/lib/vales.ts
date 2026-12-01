// Encontrar un vale por lo que se leyó de su foto.
//
// El vale ya está dado de alta cuando se registra la recarga, así que basta con
// su NÚMERO: en la foto las letras suelen quedar tapadas por el ticket ("0095"
// de un "SV-0095"), y aunque se lean, no hacen falta.

/** "SV-0020", "SV Nº 0020" y "20" dan "20". */
export function numeroDeVale(folio: string): string {
  return folio.replace(/\D/g, '').replace(/^0+/, '')
}

/**
 * Los vales con ese número. Puede haber más de uno si dos sucursales usan el
 * mismo número con distintas letras; entonces `vehiculoId` (la unidad que se
 * reconoció por las placas de la foto) desempata.
 */
export function valesConNumero<T extends { folio: string; vehiculo_id: number }>(
  vales: T[], leido: string, vehiculoId?: number | null,
): T[] {
  const n = numeroDeVale(leido)
  if (!n) return []
  const iguales = vales.filter((v) => numeroDeVale(v.folio) === n)
  if (iguales.length > 1 && vehiculoId != null) {
    const deLaUnidad = iguales.filter((v) => v.vehiculo_id === vehiculoId)
    if (deLaUnidad.length === 1) return deLaUnidad
  }
  return iguales
}
