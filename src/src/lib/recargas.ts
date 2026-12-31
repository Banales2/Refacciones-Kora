// Cálculos de las recargas de combustible que comparten la ficha del vehículo
// (components/RecargasSection) y el listado de toda la flota
// (components/RecargasFlota).
import type { Recarga } from '../hooks/useRecargas'

// Rendimiento por recarga: los km recorridos son el kilometraje de esta recarga
// menos el de la recarga anterior (en orden cronológico). km/L = km recorridos
// / litros.
//
// La primera carga capturada no tiene rendimiento, y no es lo mismo que tenerlo
// en cero: los kilómetros que traía la unidad antes de esa carga los pagó
// combustible que nadie registró aquí. Tomar el anterior como 0 le atribuía el
// odómetro completo —30 000 km con un tanque en una unidad que se dio de alta
// usada—. Es el mismo criterio de lib/reportes/vehiculo y del análisis de
// costos de la flota: solo se mide de tanque a tanque.
//
// Las recargas de emergencia no llevan kilometraje, pero sus litros se
// quemaron en el tramo que cierra la siguiente carga con lectura: se le suman,
// o ese tramo saldría con un rendimiento inflado (el tanque llegó con esos
// litros de más y la carga normal fue más chica).
//
// Una carga SIN kilometraje corta la cadena: los km de la siguiente incluyen
// también lo que se quemó de esa, y medirlos solo contra los litros de la última
// inflaba el rendimiento. Ese tramo no se mide, igual que en el tablero.

/** Salto de odómetro entre dos cargas que ya no es creíble: es captura errónea. */
export const KM_ENTRE_CARGAS_MAX = 5_000

/** Lo mínimo de una recarga para medirla. */
export type CargaMedible = Pick<Recarga, 'id' | 'fecha' | 'litros' | 'kilometraje' | 'emergencia'>

/** Los km desde la carga anterior y los litros con que se recorrieron. */
export interface Tramo {
  km:     number
  litros: number
  /**
   * Si entra a los promedios. No, si el odómetro no avanzó o saltó más de
   * KM_ENTRE_CARGAS_MAX: es una lectura mal capturada, no consumo.
   */
  cuenta: boolean
}

/** El tramo que cierra cada recarga (por id). Las que no cierran ninguno no salen. */
export function medirTramos(items: CargaMedible[]): Map<number, Tramo> {
  const asc = [...items].sort((a, b) => {
    const fa = a.fecha.split('T')[0]
    const fb = b.fecha.split('T')[0]
    return fa === fb ? a.id - b.id : fa.localeCompare(fb)
  })

  const tramos = new Map<number, Tramo>()
  let kmAnterior: number | null = null
  let litrosEmergencia = 0
  for (const r of asc) {
    if (r.emergencia) {
      litrosEmergencia += Number(r.litros)
      continue
    }
    const litros = Number(r.litros) + litrosEmergencia
    litrosEmergencia = 0
    // 0 es "no se tomó lectura", igual que en la API (`kilometraje > 0`).
    const lectura = Number(r.kilometraje ?? 0)
    if (!(lectura > 0)) { kmAnterior = null; continue }
    if (kmAnterior != null && litros > 0 && lectura >= kmAnterior) {
      const km = lectura - kmAnterior
      tramos.set(r.id, { km, litros, cuenta: km > 0 && km <= KM_ENTRE_CARGAS_MAX })
    }
    kmAnterior = lectura
  }
  return tramos
}

/** km por litro de cada recarga; null si no cierra un tramo que se pueda medir. */
export function calcularRendimientos(items: Recarga[]): Map<number, number | null> {
  const tramos = medirTramos(items)
  return new Map(items.map((r) => {
    const t = tramos.get(r.id)
    return [r.id, t ? t.km / t.litros : null]
  }))
}

/** Rendimiento de un conjunto de tramos: km entre litros, sumados. */
export interface RendimientoMedido {
  km:     number
  litros: number
  /** Cargas que entraron a la cuenta. */
  cargas: number
  /** null si ninguna carga se pudo medir. */
  rendimiento: number | null
}

export interface RendimientoMes extends RendimientoMedido {
  /** "2026-12" */
  key:   string
  label: string
}

/**
 * El promedio de km/L por mes, del más nuevo al más viejo, y el total. Se suman
 * km y litros y luego se divide: promediar los km/L de cada carga le daría el
 * mismo peso a un tanque de 20 L que a uno de 400. Cada tramo cuenta en el mes
 * de la carga que lo cierra.
 */
export function rendimientoPorMes(items: CargaMedible[]): {
  meses: RendimientoMes[]
  total: RendimientoMedido
  /** Cargas que no entraron (sin contar la primera ni las de emergencia). */
  sinMedir: number
} {
  const tramos = medirTramos(items)
  const medir = (rs: CargaMedible[]): RendimientoMedido => {
    const ts = rs.map((r) => tramos.get(r.id)).filter((t): t is Tramo => !!t?.cuenta)
    const km = ts.reduce((s, t) => s + t.km, 0)
    const litros = ts.reduce((s, t) => s + t.litros, 0)
    return { km, litros, cargas: ts.length, rendimiento: litros > 0 ? km / litros : null }
  }
  const porMes = new Map<string, CargaMedible[]>()
  for (const r of items) {
    const key = r.fecha.slice(0, 7)
    porMes.set(key, [...(porMes.get(key) ?? []), r])
  }
  const total = medir(items)
  const normales = items.filter((r) => !r.emergencia).length
  return {
    meses: [...porMes.entries()]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([key, rs]) => ({
        key, label: `${MESES[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`, ...medir(rs),
      })),
    total,
    sinMedir: Math.max(0, normales - 1 - total.cargas),
  }
}

const MESES = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
]

// ── Agrupado año → mes ────────────────────────────────────────────────────────

type Grupo = {
  key:    string
  label:  string
  litros: number
  costo:  number
}

type GrupoMes<T extends Recarga = Recarga>  = Grupo & { items: T[] }
type GrupoAnio<T extends Recarga = Recarga> = Grupo & { meses: GrupoMes<T>[] }

// La fecha llega como "YYYY-MM-DD" (o ISO con hora). Se parte el string en vez
// de construir un Date para que el mes no se recorra por zona horaria.
export function agrupar<T extends Recarga>(items: T[]): GrupoAnio<T>[] {
  const anios = new Map<string, Map<string, T[]>>()

  for (const r of items) {
    const [anio, mes] = r.fecha.split('T')[0].split('-')
    if (!anios.has(anio)) anios.set(anio, new Map())
    const meses = anios.get(anio)!
    if (!meses.has(mes)) meses.set(mes, [])
    meses.get(mes)!.push(r)
  }

  const sumar = (rs: Recarga[]) => ({
    litros: rs.reduce((s, r) => s + Number(r.litros), 0),
    costo:  rs.reduce((s, r) => s + Number(r.costo),  0),
  })

  return [...anios.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([anio, mesesMap]) => {
      const meses: GrupoMes<T>[] = [...mesesMap.entries()]
        .sort((a, b) => b[0].localeCompare(a[0]))
        .map(([mes, rs]) => ({
          key:   `${anio}-${mes}`,
          label: MESES[parseInt(mes, 10) - 1],
          items: rs,
          ...sumar(rs),
        }))

      return {
        key:   anio,
        label: anio,
        meses,
        ...sumar(meses.flatMap((m) => m.items)),
      }
    })
}
