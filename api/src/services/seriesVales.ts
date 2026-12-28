import * as valesRepo from '../repositories/valesGasolinaRepo'
import * as gasolinerasRepo from '../repositories/gasolinerasRepo'
import * as sucursalesRepo from '../repositories/sucursalesRepo'
import type { SerieUsada } from '../repositories/valesGasolinaRepo'

/**
 * Las letras de un folio dicen de qué sucursal es el vale y, normalmente, en
 * qué gasolinera se carga: TN es de Tepic y va a Vázquez, GT es de Tuberosa y
 * va a Dakota. Sabiendo la gasolinera del ticket se saben las letras, que en la
 * foto casi siempre quedan tapadas.
 *
 * Se APRENDE de los vales registrados, para que una serie nueva (o una sucursal
 * que cambia de gasolinera) funcione sin tocar código; `CONOCIDAS` solo cubre a
 * las que aún no tienen historia.
 *
 * Es una pista, no una regla: a veces se carga donde no toca. Sirve para
 * desempatar y para no ligar a ciegas; lo que sí se leyó en el papel manda.
 */

export interface Series {
  letrasDeGasolinera(id: number | null | undefined): string | null
  letrasDeSucursal(id: number | null | undefined): string | null
  sucursalDeLetras(letras: string | null | undefined): number | null
}

/** Por nombre, como salen en los catálogos. */
const CONOCIDAS: { letras: string; sucursal: string; gasolinera: string | null }[] = [
  { letras: 'TN', sucursal: 'TEPIC',    gasolinera: 'VAZQUEZ' },
  { letras: 'GT', sucursal: 'TUBEROSA', gasolinera: 'DAKOTA' },
  { letras: 'SV', sucursal: 'VALLARTA', gasolinera: null },
]

/** Vales mínimos, y qué parte de ellos debe coincidir, para dar por buena una relación. */
const MINIMO = 3
const MAYORIA = 0.7

const normalizar = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase()

/** De cada clave, el valor que domina; nada si no hay historia suficiente o está repartida. */
function dominante<K, V>(
  filas: SerieUsada[], clave: (f: SerieUsada) => K | null, valor: (f: SerieUsada) => V | null,
): Map<K, V> {
  const cuentas = new Map<K, Map<V, number>>()
  for (const f of filas) {
    const k = clave(f), v = valor(f)
    if (k == null || v == null) continue
    const m = cuentas.get(k) ?? new Map<V, number>()
    m.set(v, (m.get(v) ?? 0) + f.n)
    cuentas.set(k, m)
  }
  const r = new Map<K, V>()
  for (const [k, m] of cuentas) {
    const total = [...m.values()].reduce((a, b) => a + b, 0)
    const [v, n] = [...m].sort((a, b) => b[1] - a[1])[0]
    if (n >= MINIMO && n / total >= MAYORIA) r.set(k, v)
  }
  return r
}

export function calcularSeries(
  filas: SerieUsada[], gasolineras: { id: number; nombre: string }[], sucursales: { id: number; nombre: string }[],
): Series {
  const porGasolinera = dominante(filas, (f) => f.gasolinera_id, (f) => f.letras)
  const porSucursal   = dominante(filas, (f) => f.sucursal_id, (f) => f.letras)
  const deLetras      = dominante(filas, (f) => f.letras, (f) => f.sucursal_id)
  for (const c of CONOCIDAS) {
    for (const g of gasolineras) {
      if (c.gasolinera && normalizar(g.nombre).includes(c.gasolinera) && !porGasolinera.has(g.id)) {
        porGasolinera.set(g.id, c.letras)
      }
    }
    const suyas = sucursales.filter((s) => normalizar(s.nombre).includes(c.sucursal))
    if (suyas.length !== 1) continue
    if (!porSucursal.has(suyas[0].id)) porSucursal.set(suyas[0].id, c.letras)
    if (!deLetras.has(c.letras)) deLetras.set(c.letras, suyas[0].id)
  }
  return {
    letrasDeGasolinera: (id) => (id == null ? null : porGasolinera.get(id) ?? null),
    letrasDeSucursal:   (id) => (id == null ? null : porSucursal.get(id) ?? null),
    sucursalDeLetras:   (l) => (l ? deLetras.get(l) ?? null : null),
  }
}

const SIN_SERIES = calcularSeries([], [], [])
const VIGENCIA_MS = 10 * 60_000
let guardadas: { series: Series; hasta: number } | null = null

/** Las series, guardadas unos minutos. No lanza: sin ellas, se liga como si no hubiera pista. */
export async function cargarSeries(): Promise<Series> {
  if (guardadas && guardadas.hasta > Date.now()) return guardadas.series
  try {
    const [filas, gasolineras, sucursales] = await Promise.all([
      valesRepo.seriesUsadas(), gasolinerasRepo.findAll(), sucursalesRepo.findAll(),
    ])
    guardadas = { series: calcularSeries(filas, gasolineras, sucursales), hasta: Date.now() + VIGENCIA_MS }
    return guardadas.series
  } catch (err) {
    console.error('[series] no se pudieron calcular', err)
    return guardadas?.series ?? SIN_SERIES
  }
}
