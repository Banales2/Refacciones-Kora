// Qué le pasó a un vale de gasolina.
//
// El estado no se guarda —salvo el archivado, que es una decisión de alguien y
// no un hecho derivable—; se calcula al leerlo. Ver la cabecera de la
// migración 055.

export type EstadoVale = 'creado' | 'usado' | 'perdido' | 'archivado'

/**
 * Cuántos días sin usarse convierten un vale en perdido.
 *
 * Vive aquí y no en la base porque es una política, no una regla del dato: el
 * día que se quiera cambiar el plazo, esto es una línea y no una migración.
 *
 * Tres es corto a propósito. Un vale se entrega para cargar ese día o el
 * siguiente; si a las 72 horas nadie lo gastó, o se perdió o alguien lo trae en
 * la cartera, y las dos cosas hay que salir a preguntarlas mientras todavía se
 * acuerdan de él. (Eran dos; se subió a tres para darle un día más de margen.)
 */
export const DIAS_PARA_PERDERSE = 3

/**
 * El estado de un vale, como expresión SQL.
 *
 * El orden de los CASE es la precedencia, y no es arbitrario:
 *
 *   archivado gana sobre todo: es la decisión de una persona, y mientras esté
 *             puesta no importa lo que digan las fechas.
 *   usado     gana sobre perdido: un vale que apareció y se gastó ya no está
 *             perdido, aunque haya tardado dos semanas.
 *   perdido   es el que nadie gastó y ya pasó el plazo.
 *   creado    todo lo demás.
 *
 * `alias` es el alias de `vales_gasolina` en la consulta.
 */
export function estadoDelVale(alias = 'vg'): string {
  return `
    CASE
      WHEN ${alias}.archivado_en IS NOT NULL THEN 'archivado'
      WHEN EXISTS (SELECT 1 FROM recargas_combustible rc
                   WHERE rc.vale_id = ${alias}.id AND rc.archivado_en IS NULL)
        THEN 'usado'
      WHEN ${alias}.fecha <= DATEADD(day, -${DIAS_PARA_PERDERSE},
             CAST(SYSDATETIMEOFFSET() AT TIME ZONE 'Central Standard Time (Mexico)' AS date))
        THEN 'perdido'
      ELSE 'creado'
    END`
}

/**
 * El número de un folio, sin letras ni ceros a la izquierda: "SV-0020",
 * "SV Nº 0020" y "20" dan "20". En las fotos las letras del vale casi siempre
 * quedan tapadas por el ticket; el número basta para encontrarlo. Espeja
 * `numeroDeVale` del frontend (lib/vales.ts).
 */
export function numeroDeVale(folio: string | null | undefined): string {
  return (folio ?? '').replace(/\D/g, '').replace(/^0+/, '')
}

/** Las letras del folio, si se leyeron ("SV" de "SV-0020"); null si no. */
export function letrasDeVale(folio: string | null | undefined): string | null {
  const l = (folio ?? '').toUpperCase().replace(/[^A-Z]/g, '')
  return l.length >= 2 ? l : null
}
