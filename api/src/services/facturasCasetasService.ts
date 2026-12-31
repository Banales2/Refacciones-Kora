import * as repo from '../repositories/facturasCasetasRepo'
import { CATEGORIAS } from '../repositories/facturasCasetasRepo'
import type {
  CandidatoDeAjuste, Categoria, CruceDeImporte, CruceDelTag, CruceRow, CruceVecino, FacturaCasetas, HistorialTag, TarifaTramo,
  TarifaVigente,
} from '../repositories/facturasCasetasRepo'
import type {
  FacturaCasetasImport, TagCreate, TagUpdate, TarifaCreate, TarifaUpdate, TramoCreate,
} from '../schemas/facturaCasetasSchema'
import { AppError, ConflictError, NotFoundError, ValidationError, esLlaveDuplicada } from '../shared/errors'
import { aCentavos } from '../shared/totales'

// Las facturas de casetas de PASE: importarlas y decir qué hay que mirar.
//
// AQUÍ NO SE CUADRA CONTRA NADA CAPTURADO. En gasolina la recarga existe antes
// que la factura y se casan; aquí el cruce no existe hasta que PASE lo cobra.
// Lo que se puede revisar sale de dos lados:
//
//   el documento      que los cruces sumen lo impreso, cruces repetidos, ajustes
//                     y cruces de fuera del periodo
//   las tarifas       que el importe sea el de algún tramo que esa caseta
//                     cobra, y cuál tramo fue (ver la 071)
//   la historia       la clase que el tag suele pagar en esa caseta, y las
//                     casetas que nunca cruza
//   el recorrido      la clase que le cobraron las otras casetas del mismo
//                     viaje: si todas dijeron 7 y una 9, la rara es esa
//
// Ninguno de los hallazgos es una conclusión: es "esto hay que mirarlo", con el
// dinero que está en juego al lado. Un tráiler que cruza clase 9 donde siempre
// paga 5 puede llevar doble caja ese día; quien lo sabe es quien revisa.
//
// Ver `db/migrations/064_facturas_de_casetas.sql` y `071_tarifas_de_casetas.sql`.

/** Ya se importó una factura con ese UUID. */
export const FACTURA_DUPLICADA = 'FACTURA_DUPLICADA'

/**
 * Dos cruces del mismo tag por la misma caseta con menos de esto entre ellos se
 * señalan como posible doble cobro. Una ida y vuelta por la misma caseta tarda
 * horas; una hora deja fuera eso y atrapa el doble registro del carril.
 */
const DOBLE_COBRO_MINUTOS = 60

/**
 * Para decir cuál es la clase habitual de un tag en una caseta hacen falta al
 * menos estos cruces. Con menos, "habitual" es una coincidencia.
 */
const MIN_CRUCES_CLASE = 3

/**
 * Un tag necesita esta historia en OTRAS facturas antes de que una caseta nueva
 * cuente como inusual. Sin el mínimo, en la primera factura importada todas las
 * casetas serían nuevas.
 */
const MIN_HISTORIA_CASETA = 30

/**
 * Para decir cuál es la clase de siempre de un tag, sumando todas las casetas,
 * hacen falta al menos estos cruces, y que esa clase sea la mayoría.
 */
const MIN_CRUCES_TAG = 10

/**
 * Cuánto tiene que alejarse la clase cobrada de la de siempre para señalarla.
 * Un 5 contra un 6 es un eje de más o de menos que pasa todos los días (el eje
 * retráctil); un 3 contra un 9 es otro vehículo.
 */
const SALTO_CLASE = 2

/**
 * Si en estas horas el tag pagó una clase parecida en otra caseta, ese día el
 * vehículo sí venía así (un tráiler con doble caja) y no se señala.
 */
const MISMO_DIA_HORAS = 12

/**
 * Los cruces de un tag con menos de esto entre uno y el siguiente son un mismo
 * recorrido. Sta. Ma. del Oro → Plan de Barrancas tarda unas dos horas; con
 * más, una vuelta cargado y otra vacío (con menos ejes) se juntarían.
 */
const RECORRIDO_HORAS = 3

/** La tolerancia al comparar sumas contra lo impreso: un centavo. */
const TOLERANCIA = 0.01

/**
 * La clase de PASE y las clasificaciones del operador que puede ser. Sale de la
 * factura de septiembre de 2026 contra las tarifas: la clase es el número de
 * ejes, con 1 para el automóvil. De 2 a 4 no se distingue el autobús del
 * camión, así que vale cualquiera de los dos.
 *
 * Las casetas EASYTRIP mandan clase 1 a todo, también a los tráileres: para
 * ellas (`ignora_clase`) se compara contra todas las clasificaciones y el
 * importe dice cuántos ejes se cobraron.
 */
const CATEGORIAS_DE_CLASE: Record<number, Categoria[]> = {
  1: ['auto'],
  2: ['autobus_2', 'camion_2'], 3: ['autobus_3', 'camion_3'], 4: ['autobus_4', 'camion_4'],
  5: ['camion_5'], 6: ['camion_6'], 7: ['camion_7'], 8: ['camion_8'], 9: ['camion_9'],
}

/** Lo que puede cobrarse a un vehículo: todo menos los ejes excedentes, que se suman aparte. */
const VEHICULOS = CATEGORIAS.filter((c) => !c.startsWith('eje_'))

/**
 * Las clasificaciones contra las que se compara un cruce: las de su clase, o
 * todas si la caseta no manda la clase real.
 */
function categoriasDe(t: TarifaTramo, clase: number): readonly Categoria[] {
  return t.ignora_clase ? VEHICULOS : CATEGORIAS_DE_CLASE[clase] ?? []
}

/**
 * Cómo se dice un grupo de clasificaciones: los ejes seguidos se juntan, como
 * los agrupa el operador. [camion_4, camion_5] → "camión 4-5 ejes".
 */
function nombreGrupo(cats: readonly Categoria[]): string {
  const partes: string[] = []
  if (cats.includes('moto')) partes.push('motocicleta')
  if (cats.includes('auto')) partes.push('automóvil')
  for (const [prefijo, nombre] of [['autobus_', 'autobús'], ['camion_', 'camión']] as const) {
    const ejes = cats.filter((c) => c.startsWith(prefijo)).map((c) => Number(c.slice(prefijo.length)))
      .sort((x, y) => x - y)
    let i = 0
    while (i < ejes.length) {
      let j = i
      while (j + 1 < ejes.length && ejes[j + 1] === ejes[j] + 1) j++
      partes.push(`${nombre} ${ejes[i] === ejes[j] ? ejes[i] : `${ejes[i]}-${ejes[j]}`} ejes`)
      i = j + 1
    }
  }
  if (cats.includes('eje_ligero')) partes.push('eje excedente ligero')
  if (cats.includes('eje_pesado')) partes.push('eje excedente pesado')
  return partes.join(' o ')
}

export async function getAll(p: {
  page: number; pageSize: number; search?: string; por_revisar?: boolean
}) {
  const { data, total } = await repo.findAll(p)
  return { data, total, page: p.page, pageSize: p.pageSize }
}

// ── Importar ─────────────────────────────────────────────────────────────────

/**
 * Guarda la factura y sus cruces, después de comprobar que el archivo está
 * entero.
 *
 * La pantalla ya leyó el XML, pero lo que llega aquí se vuelve a comprobar
 * contra los totales que el mismo documento imprime. Si no cuadra, se rechaza
 * ENTERO: el codigo de este repo ya quitó una vez un lector de PDF que "se
 * equivocaba en silencio", y la defensa contra eso es no guardar nada que no
 * sume lo que el papel dice.
 */
export async function importar(data: FacturaCasetasImport, capturadoPor: string): Promise<number> {
  const existente = await repo.findByUuid(data.uuid)
  if (existente) throw duplicada(existente.folio)

  const partidas = data.cruces.map((c) => c.renglon).sort((a, b) => a - b)
  const faltantes: number[] = []
  for (let i = 0; i < partidas.length; i++) {
    if (partidas[i] !== i + 1) { faltantes.push(i + 1); break }
  }
  if (faltantes.length > 0 || new Set(partidas).size !== partidas.length) {
    throw new ValidationError(
      `Las partidas no van de 1 a ${partidas.length} sin huecos ni repetidas. ` +
      'El archivo parece incompleto.',
    )
  }

  const descuadrado = data.cruces.find(
    (c) => Math.abs(c.importe + c.iva - c.total) > TOLERANCIA * 2,
  )
  if (descuadrado) {
    throw new ValidationError(
      `En la partida ${descuadrado.renglon} el importe más el IVA no da el total.`,
    )
  }

  const suma = (k: 'importe' | 'iva' | 'total') =>
    aCentavos(data.cruces.reduce((s, c) => s + c[k], 0))
  const comparaciones: [string, number, number][] = [
    ['total', suma('total'), data.total],
    ['subtotal', suma('importe'), data.subtotal],
    ['IVA', suma('iva'), data.iva],
  ]
  for (const [nombre, sumado, impreso] of comparaciones) {
    if (Math.abs(sumado - impreso) > TOLERANCIA) {
      throw new ValidationError(
        `Los cruces suman ${sumado.toFixed(2)} de ${nombre} y la factura dice ` +
        `${impreso.toFixed(2)}. No se importó nada.`,
      )
    }
  }

  try {
    return await repo.crear(data, capturadoPor)
  } catch (err) {
    // Dos personas importando el mismo XML a la vez pasan las dos la consulta de
    // arriba; la segunda choca con la UNIQUE del UUID. Es el mismo duplicado y
    // debe decirse igual, no como un error interno.
    if (esLlaveDuplicada(err, 'UQ_facturas_casetas_uuid')) {
      throw duplicada((await repo.findByUuid(data.uuid))?.folio ?? data.folio)
    }
    throw err
  }
}

function duplicada(folio: string): AppError {
  return new AppError(`Esta factura ya está importada (folio ${folio}).`, 409, FACTURA_DUPLICADA)
}

// ── Revisar ──────────────────────────────────────────────────────────────────

export type TipoHallazgo =
  | 'cobrado_antes' | 'fuera_de_tarifa' | 'doble_cobro' | 'clase_en_recorrido' | 'clase_mayor'
  | 'clase_atipica' | 'ajuste' | 'corregido' | 'fuera_de_periodo' | 'tag_sin_unidad' | 'caseta_inusual'

/**
 * De qué lado está el problema. Son dos preguntas distintas y no se suman:
 * lo que PASE pudo cobrar de más, y cómo se están usando las unidades.
 */
export type GrupoHallazgo = 'cobro' | 'uso'

export interface Hallazgo {
  tipo: TipoHallazgo
  grupo: GrupoHallazgo
  /** Las partidas del documento: es como se le reclama a PASE. */
  renglones: number[]
  tag: string
  vehiculo: string | null
  caseta: string | null
  /**
   * El dinero en juego. En los de cobro, lo que pudo cobrarse de más; en los de
   * uso, lo que suman esos cruces.
   */
  monto: number
  detalle: string
  /**
   * Solo en `cobrado_antes`: el mismo cruce como viene en cada una de las otras
   * facturas, de la más vieja a la más nueva, para ponerlos lado a lado sin ir a
   * buscarlas.
   */
  otras?: CruceEnOtra[]
  /** Solo en `ajuste`: el cruce que corrige, cuando se encontró. */
  corrige?: CorreccionDeClase
  /** Solo en `corregido`: la factura donde vino el ajuste. */
  ajuste_en?: { factura_id: number; serie: string | null; folio: string }
  /** Solo en `clase_en_recorrido`: el recorrido entero, para ver qué cobraron las demás. */
  recorrido?: Recorrido
}

/**
 * Los cruces seguidos de un tag (menos de RECORRIDO_HORAS entre uno y otro),
 * con la clase que les cobraron. No es para rastrear la unidad: es para
 * comparar cada caseta contra las demás del mismo viaje.
 */
export interface Recorrido {
  tag: string
  vehiculo: string | null
  /**
   * La clase que cobró la mayoría de las casetas, contando cada caseta una vez
   * (ida y vuelta por San Blas no son dos votos). null si no hay dos casetas
   * que coincidan o hay empate: entonces no hay contra qué comparar.
   */
  clase: number | null
  pasos: PasoRecorrido[]
}

export interface PasoRecorrido {
  /** La partida en esta factura; null si el cruce vino en otra. */
  renglon: number | null
  /** La factura donde vino, si no es esta. */
  otra: { factura_id: number; serie: string | null; folio: string; renglon: number } | null
  fecha_hora: string
  caseta: string
  descripcion: string
  clase: number
  total: number
  /** La caseta no manda la clase real (EASYTRIP): no cuenta para la del recorrido. */
  sin_clase: boolean
  /** Cobró una clase arriba de la del recorrido. */
  arriba: boolean
}

/**
 * Un ajuste puesto junto al cruce que corrige. El caso típico: el carril cobró
 * un tráiler como automóvil y días después PASE manda la diferencia con clase 0.
 */
export interface CorreccionDeClase {
  factura_id: number
  serie: string | null
  folio: string
  /** Si el cruce original viene en esta misma factura. */
  misma_factura: boolean
  renglon: number
  fecha_hora: string
  clase: number
  total: number
  /**
   * Con tarifa: el tramo y las clasificaciones de antes y después. Sin tarifa
   * no se sabe a qué clase se corrigió, solo cuánto quedó pagado.
   */
  tramo: string | null
  de: string | null
  a: string | null
  /** Original + ajuste: lo que quedó pagado por ese cruce. */
  suma: number
  /** La clase que el tag suele pagar en esa caseta; null si no hay historia. */
  clase_habitual: number | null
  /**
   * Lo que debió quedar: la tarifa de la clase habitual o, sin tarifa, lo más
   * que el tag ha pagado en esa clase ahí. null si no hay historia.
   */
  esperado: number | null
  /** De dónde sale `esperado`. */
  segun: 'tarifa' | 'historial' | null
}

export interface CruceEnOtra {
  factura_id: number
  serie: string | null
  folio: string
  periodo: string | null
  fecha_emision: string
  /** Si la otra se emitió antes que esta. */
  anterior: boolean
  revisada: boolean
  renglon: number
  fecha_hora: string
  clase: number
  total: number
}

export interface ResumenUnidad {
  vehiculo_id: number | null
  vehiculo: string | null
  tipo_vehiculo: string | null
  tags: string[]
  cruces: number
  total: number
  casetas: number
}

/** El cruce con el tramo que su importe identifica, si la caseta tiene tarifa. */
export type CruceConTramo = CruceRow & { tramo: string | null }

/** Las casetas de la factura sin tarifa cargada: lo que no se pudo revisar. */
export interface CasetaSinTarifa {
  caseta: string
  descripcion: string
  cruces: number
  total: number
}

export interface DetalleFactura {
  factura: FacturaCasetas
  cruces: CruceConTramo[]
  hallazgos: Hallazgo[]
  por_unidad: ResumenUnidad[]
  sin_tarifa: CasetaSinTarifa[]
  /** Los recorridos de cada tag que tocan esta factura, del más viejo al más nuevo. */
  recorridos: Recorrido[]
}

const GRUPO: Record<TipoHallazgo, GrupoHallazgo> = {
  cobrado_antes: 'cobro',
  fuera_de_tarifa: 'cobro',
  doble_cobro: 'cobro',
  clase_en_recorrido: 'cobro',
  clase_mayor: 'cobro',
  clase_atipica: 'cobro',
  ajuste: 'cobro',
  corregido: 'cobro',
  fuera_de_periodo: 'cobro',
  tag_sin_unidad: 'uso',
  caseta_inusual: 'uso',
}

function fechaDe(c: { fecha_hora: string }): string { return c.fecha_hora.slice(0, 10) }
function minutos(a: { fecha_hora: string }, b: { fecha_hora: string }): number {
  return (Date.parse(`${b.fecha_hora}Z`) - Date.parse(`${a.fecha_hora}Z`)) / 60000
}
function esAjuste(c: { clase: number; descripcion: string }): boolean {
  return c.clase === 0 || /^AJUSTE\b/i.test(c.descripcion)
}
function pesos(n: number): string { return `$${n.toFixed(2)}` }
function iguales(a: number, b: number): boolean { return Math.abs(a - b) <= TOLERANCIA }

/**
 * Las tarifas vigentes el día del cruce, una por tramo, de los tramos que su
 * caseta puede cobrar. Vacío si la caseta no tiene tarifa cargada.
 */
function vigentes(
  porCaseta: Map<string, TarifaTramo[]>, c: { caseta: string; fecha_hora: string },
): TarifaTramo[] {
  const fecha = fechaDe(c)
  const porTramo = new Map<number, TarifaTramo>()
  for (const t of porCaseta.get(c.caseta) ?? []) {
    if (t.vigente_desde > fecha) continue
    const actual = porTramo.get(t.tramo_id)
    if (!actual || t.vigente_desde > actual.vigente_desde) porTramo.set(t.tramo_id, t)
  }
  return [...porTramo.values()]
}

/**
 * Lo que cuesta `clase` donde cruzó: en el tramo que su importe identificó o,
 * si el importe no es de ningún tramo, en cualquiera de los de la caseta. De
 * varios, el más caro, para no reclamar de más. null sin tarifa.
 */
function tarifaDeClase(
  porCaseta: Map<string, TarifaTramo[]>, tramoDe: Map<number, string[]>, c: CruceRow, clase: number,
): number | null {
  const tramos = tramoDe.get(c.renglon)
  const precios = vigentes(porCaseta, c)
    .filter((t) => !tramos || tramos.includes(t.tramo))
    .flatMap((t) => (CATEGORIAS_DE_CLASE[clase] ?? [])
      .flatMap((cat) => (t[cat] === null ? [] : [Number(t[cat])])))
  return precios.length > 0 ? Math.max(...precios) : null
}

/** Los importes válidos para la clase del cruce: un tramo y una clasificación cada uno. */
function validas(ts: TarifaTramo[], clase: number) {
  return ts.flatMap((t) => categoriasDe(t, clase).flatMap((cat) =>
    t[cat] === null ? [] : [{ tramo: t.tramo, categoria: cat, total: Number(t[cat]) }]))
}

/** La tarifa más parecida a un importe que no es de ningún tramo. */
export interface TarifaCercana {
  tramo: string
  /** Las clasificaciones que pagan ese importe en ese tramo: "camión 2-4 ejes". */
  clases: string
  total: number
  vigente_desde: string
}

/**
 * De los importes válidos para la clase (o, con `clase` null, de cualquier
 * clasificación), el más parecido a `total`, con todas las clasificaciones que
 * lo pagan en su tramo. null si no hay contra qué.
 */
function masCercana(ts: TarifaTramo[], clase: number | null, total: number): TarifaCercana | null {
  const vs = clase === null
    ? ts.flatMap((t) => VEHICULOS.flatMap((cat) =>
      t[cat] === null ? [] : [{ tramo: t.tramo, categoria: cat, total: Number(t[cat]) }]))
    : validas(ts, clase)
  if (vs.length === 0) return null
  const c = [...vs].sort((a, b) => Math.abs(a.total - total) - Math.abs(b.total - total))[0]
  const t = ts.find((x) => x.tramo === c.tramo)!
  return {
    tramo: c.tramo,
    clases: nombreGrupo(vs.filter((v) => v.tramo === c.tramo && iguales(v.total, c.total)).map((v) => v.categoria)),
    total: c.total,
    vigente_desde: t.vigente_desde,
  }
}

/**
 * Los importes distintos de un tramo, de menor a mayor, cada uno con las
 * clasificaciones que lo pagan. Es la escala por la que un ajuste sube: de un
 * importe a otro, sin importar cómo agrupa los ejes el operador.
 */
function escalones(t: TarifaTramo) {
  const porImporte = new Map<number, Categoria[]>()
  for (const c of VEHICULOS) {
    const v = t[c]
    if (v === null) continue
    porImporte.set(Number(v), [...(porImporte.get(Number(v)) ?? []), c])
  }
  return [...porImporte].map(([total, cats]) => ({ total, cats })).sort((a, b) => a.total - b.total)
}

/**
 * El cruce que un ajuste corrige: el más cercano en el tiempo cuyo importe es
 * un escalón de algún tramo, y que con el ajuste sube exacto a otro escalón
 * mayor del mismo tramo.
 */
function buscarCorreccion(candidatos: CandidatoDeAjuste[], ts: TarifaTramo[], total: number) {
  for (const o of candidatos) {
    for (const t of ts) {
      const es = escalones(t)
      const de = es.find((e) => iguales(e.total, o.total))
      if (!de) continue
      const a = es.find((e) => e.total > de.total && iguales(e.total - de.total, total))
      if (a) return { original: o, tarifa: t, de: nombreGrupo(de.cats), a: nombreGrupo(a.cats), suma: a.total }
    }
  }
  return null
}

/**
 * Lo que un ajuste puede ser: la diferencia entre dos escalones de un tramo
 * (el carril leyó menos ejes y lo corrigieron) o el cobro de un eje excedente.
 * Vacío si no cuadra con nada.
 */
function explicarAjuste(ts: TarifaTramo[], total: number): string[] {
  const r: string[] = []
  for (const t of ts) {
    const es = escalones(t)
    for (let i = 0; i < es.length; i++) {
      for (let j = i + 1; j < es.length; j++) {
        if (!iguales(es[j].total - es[i].total, total)) continue
        r.push(`corrección de ${nombreGrupo(es[i].cats)} (${pesos(es[i].total)}) a ` +
          `${nombreGrupo(es[j].cats)} (${pesos(es[j].total)}) en ${t.tramo}`)
      }
    }
    for (const eje of ['eje_ligero', 'eje_pesado'] as const) {
      const v = t[eje]
      if (v !== null && iguales(Number(v), total)) r.push(`${nombreGrupo([eje])} en ${t.tramo}`)
    }
  }
  return r
}

/**
 * La clase que cada tag suele pagar en cada caseta, y lo que cuesta.
 *
 * En empate gana la más alta: entre dos clases igual de frecuentes no se puede
 * decir que la cara sea la rara, y señalarla sería una falsa alarma segura.
 */
function clasesHabituales(historial: HistorialTag[]) {
  const porClave = new Map<string, HistorialTag[]>()
  for (const h of historial) {
    const k = `${h.tag}|${h.caseta}`
    porClave.set(k, [...(porClave.get(k) ?? []), h])
  }
  const habitual = new Map<string, HistorialTag>()
  for (const [k, filas] of porClave) {
    const n = filas.reduce((s, f) => s + f.n, 0)
    if (n < MIN_CRUCES_CLASE) continue
    const moda = [...filas].sort((a, b) => b.n - a.n || b.clase - a.clase)[0]
    if (moda.n < 2) continue
    habitual.set(k, moda)
  }
  return habitual
}

/**
 * La clase que cada tag paga casi siempre, sumando todas sus casetas menos las
 * que no mandan la clase real. Solo con MIN_CRUCES_TAG cruces y si esa clase es
 * la mayoría: un tag que reparte sus cruces entre clases no tiene "de siempre".
 */
function clasesDeSiempre(historial: HistorialTag[], sinClase: Set<string>) {
  const porTag = new Map<string, Map<number, number>>()
  for (const h of historial) {
    if (h.clase === 0 || sinClase.has(h.caseta)) continue
    const m = porTag.get(h.tag) ?? new Map<number, number>()
    m.set(h.clase, (m.get(h.clase) ?? 0) + h.n)
    porTag.set(h.tag, m)
  }
  const r = new Map<string, { clase: number; n: number; total: number }>()
  for (const [tag, m] of porTag) {
    const total = [...m.values()].reduce((s, n) => s + n, 0)
    const [clase, n] = [...m].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]
    if (total < MIN_CRUCES_TAG || n * 2 <= total) continue
    r.set(tag, { clase, n, total })
  }
  return r
}

/**
 * Corta los cruces de cada tag en recorridos: uno nuevo cuando pasan más de
 * RECORRIDO_HORAS sin cruzar nada. Entran los de las otras facturas que quedan
 * pegados (el viaje del último día del periodo sigue en la siguiente), pero solo
 * se devuelven los recorridos que tienen al menos un cruce de esta.
 */
function armarRecorridos(
  cruces: CruceRow[], vecinos: CruceVecino[], sinClase: Set<string>,
  deSiempre: Map<string, { clase: number }>,
): Recorrido[] {
  const porTag = new Map<string, PasoRecorrido[]>()
  const vehiculoDe = new Map<string, string | null>()
  for (const c of cruces) {
    if (esAjuste(c)) continue
    if (!vehiculoDe.has(c.tag)) vehiculoDe.set(c.tag, c.vehiculo)
    porTag.set(c.tag, [...(porTag.get(c.tag) ?? []), {
      renglon: c.renglon, otra: null, fecha_hora: c.fecha_hora, caseta: c.caseta,
      descripcion: c.descripcion, clase: c.clase, total: c.total,
      sin_clase: sinClase.has(c.caseta), arriba: false,
    }])
  }
  for (const v of vecinos) {
    porTag.set(v.tag, [...(porTag.get(v.tag) ?? []), {
      renglon: null,
      otra: { factura_id: v.factura_id, serie: v.serie, folio: v.folio, renglon: v.renglon },
      fecha_hora: v.fecha_hora, caseta: v.caseta, descripcion: v.descripcion,
      clase: v.clase, total: Number(v.total), sin_clase: sinClase.has(v.caseta), arriba: false,
    }])
  }

  const recorridos: Recorrido[] = []
  for (const [tag, ps] of porTag) {
    ps.sort((a, b) => a.fecha_hora.localeCompare(b.fecha_hora))
    let actual: PasoRecorrido[] = []
    const cerrar = () => {
      if (actual.some((p) => p.renglon !== null)) {
        recorridos.push({ tag, vehiculo: vehiculoDe.get(tag) ?? null, clase: claseDelRecorrido(actual), pasos: actual })
      }
      actual = []
    }
    for (const p of ps) {
      const ultimo = actual[actual.length - 1]
      if (ultimo && minutos(ultimo, p) > RECORRIDO_HORAS * 60) cerrar()
      actual.push(p)
    }
    cerrar()
  }

  // Arriba de la del recorrido, salvo que no pase la que el tag paga casi
  // siempre: un tráiler de 9 al que Plan de Barrancas y Sta. Ma. del Oro
  // cobraron 5 deja el recorrido en 5, y el 9 de Arenal es el bueno.
  for (const r of recorridos) {
    if (r.clase === null) continue
    const siempre = deSiempre.get(r.tag)
    for (const p of r.pasos) {
      p.arriba = !p.sin_clase && p.clase > r.clase && !(siempre && p.clase <= siempre.clase)
    }
  }
  return recorridos.sort((a, b) => a.pasos[0].fecha_hora.localeCompare(b.pasos[0].fecha_hora))
}

/**
 * La clase que cobró la mayoría de las casetas del recorrido, cada caseta un
 * voto. Hacen falta dos que coincidan y que ninguna otra clase empate.
 */
function claseDelRecorrido(pasos: PasoRecorrido[]): number | null {
  const porClase = new Map<number, Set<string>>()
  for (const p of pasos) {
    if (p.sin_clase) continue
    porClase.set(p.clase, (porClase.get(p.clase) ?? new Set()).add(p.caseta))
  }
  const votos = [...porClase].map(([clase, cs]) => ({ clase, n: cs.size })).sort((a, b) => b.n - a.n)
  if (votos.length === 0 || votos[0].n < 2 || votos[1]?.n === votos[0].n) return null
  return votos[0].clase
}

export async function detalle(facturaId: number): Promise<DetalleFactura> {
  const factura = await repo.findById(facturaId)
  if (!factura) throw new NotFoundError('Factura')

  const cruces = await repo.cruces(facturaId)
  const historial = await repo.historialDeTags(facturaId)
  const cobrados = await repo.cobradosAntes(facturaId)
  const candidatos = new Map<number, CandidatoDeAjuste[]>()
  for (const o of await repo.candidatosDeAjustes(facturaId)) {
    candidatos.set(o.renglon, [...(candidatos.get(o.renglon) ?? []), o])
  }
  const ajustesDespues = await repo.ajustesDeCruces(facturaId)
  const sinClase = await repo.casetasSinClase()
  // El mismo cruce puede venir en dos facturas más: se queda el de la primera.
  const vecinos = [...new Map((await repo.crucesVecinos(facturaId, MISMO_DIA_HORAS))
    .reverse().map((v) => [`${v.tag}|${v.caseta}|${v.fecha_hora}`, v])).values()]
  const tarifas = new Map<string, TarifaTramo[]>()
  for (const t of await repo.tarifasDeFactura(facturaId)) {
    tarifas.set(t.caseta, [...(tarifas.get(t.caseta) ?? []), t])
  }

  const hallazgos: Hallazgo[] = []
  const agregar = (h: Omit<Hallazgo, 'grupo'>) =>
    hallazgos.push({ ...h, grupo: GRUPO[h.tipo], monto: aCentavos(h.monto) })
  const porRenglon = new Map(cruces.map((c) => [c.renglon, c]))

  // ── Lo que PASE pudo cobrar de más ──

  // Un hallazgo por cruce, con todas las facturas donde vuelve a venir. La
  // primera vez que se cobró es el cobro legítimo; cada vez que aparece después
  // es un cobro de más. Así, de tres facturas con el mismo cruce, la primera
  // muestra el hallazgo en $0 y las otras dos lo cuentan.
  const otrasPorRenglon = new Map<number, CruceEnOtra[]>()
  for (const o of cobrados) {
    const anterior = o.fecha_emision < factura.fecha_emision
      || (o.fecha_emision === factura.fecha_emision && o.factura_id < factura.id)
    otrasPorRenglon.set(o.renglon, [...(otrasPorRenglon.get(o.renglon) ?? []), {
      factura_id: o.factura_id, serie: o.serie, folio: o.folio, periodo: o.periodo,
      fecha_emision: o.fecha_emision, anterior, revisada: !!o.revisada,
      renglon: o.renglon_otra, fecha_hora: o.fecha_hora_otra,
      clase: o.clase_otra, total: o.total_otra,
    }])
  }
  const folioDe = (o: CruceEnOtra) => `${o.serie ? `${o.serie}-` : ''}${o.folio} (partida ${o.renglon})`
  for (const [renglon, otras] of otrasPorRenglon) {
    const c = porRenglon.get(renglon)
    if (!c) continue
    const primera = otras.find((o) => o.anterior)
    const despues = otras.filter((o) => !o.anterior)
    agregar({
      tipo: 'cobrado_antes', renglones: [c.renglon], tag: c.tag, vehiculo: c.vehiculo,
      caseta: c.descripcion, monto: primera ? c.total : 0,
      detalle: primera
        ? `El mismo cruce ya se había cobrado en la factura ${folioDe(primera)}.`
        : `Aquí se cobró por primera vez; se volvió a cobrar en ${despues.map(folioDe).join(', ')}. ` +
          'Lo cobrado de más está en esa(s).',
      otras,
    })
  }

  // Contra la tarifa: el importe dice por qué tramo se cobró. Si no es el de
  // ningún tramo que la caseta cobra, es un hallazgo; si es más caro que todos,
  // lo de más es contra el más caro, porque cualquiera de los válidos pudo ser.
  const tramoDe = new Map<number, string[]>()
  const ejesDe = new Map<number, string>()
  const sinTarifa = new Map<string, CasetaSinTarifa>()
  for (const c of cruces) {
    if (esAjuste(c)) continue
    const ts = vigentes(tarifas, c)
    if (ts.length === 0) {
      const s = sinTarifa.get(c.caseta)
        ?? { caseta: c.caseta, descripcion: c.descripcion, cruces: 0, total: 0 }
      s.cruces++
      s.total += c.total
      sinTarifa.set(c.caseta, s)
      continue
    }
    const vs = validas(ts, c.clase)
    if (vs.length === 0) continue
    const coinciden = vs.filter((v) => iguales(v.total, c.total))
    if (coinciden.length > 0) {
      tramoDe.set(c.renglon, [...new Set(coinciden.map((v) => v.tramo))])
      // Sin la clase real, el importe es lo único que dice cuántos ejes se
      // cobraron: se enseña junto al tramo.
      if (ts[0].ignora_clase) {
        ejesDe.set(c.renglon, nombreGrupo([...new Set(coinciden.map((v) => v.categoria))]))
      }
      continue
    }
    const maximo = Math.max(...vs.map((v) => v.total))
    const minimo = Math.min(...vs.map((v) => v.total))
    const cercana = [...vs].sort((a, b) => Math.abs(a.total - c.total) - Math.abs(b.total - c.total))[0]
    const clases = nombreGrupo([...new Set(vs.map((v) => v.categoria))])
    agregar({
      tipo: 'fuera_de_tarifa', renglones: [c.renglon], tag: c.tag, vehiculo: c.vehiculo,
      caseta: c.descripcion, monto: c.total > maximo ? c.total - maximo : 0,
      detalle: (ts[0].ignora_clase
        ? 'Esta caseta no manda la clase real: ningún tramo que cobra cuesta '
        : `Clase ${c.clase} (${clases}): ningún tramo que cobra esta caseta cuesta `) +
        `${pesos(c.total)}. Lo más cercano: ${cercana.tramo}, ${pesos(cercana.total)}.` +
        (c.total < minimo ? ' Cobró menos que cualquier tarifa: revisa que la tarifa cargada sea la de esa fecha.' : ''),
    })
  }

  // Por tag y caseta antes que por hora: si el tag pasa por otra caseta en
  // medio, los dos cruces de la primera siguen quedando juntos.
  // Los ajustes no entran: una corrección no es un cobro repetido.
  const ordenados = cruces.filter((c) => !esAjuste(c)).sort(
    (a, b) => a.tag.localeCompare(b.tag) || a.caseta.localeCompare(b.caseta)
      || a.fecha_hora.localeCompare(b.fecha_hora),
  )
  // Una ráfaga es una cadena de cruces con menos de DOBLE_COBRO_MINUTOS entre
  // uno y el siguiente. Sale como UN hallazgo con todos sus cruces, no como un
  // par por cada dos seguidos: tres lecturas del carril son un solo problema.
  // De más es todo menos un cruce, y se descuenta el más caro: ese pudo ser el
  // legítimo, y así no se reclama de más.
  //
  // Con tarifa, dos cruces de tramos distintos tampoco se encadenan: es un
  // recorrido en dos partes (salió en La Peñita y volvió a entrar), no un cobro
  // repetido.
  const dosTramos = (a: CruceRow, b: CruceRow) => {
    const ta = tramoDe.get(a.renglon)
    const tb = tramoDe.get(b.renglon)
    return !!ta && !!tb && !ta.some((t) => tb.includes(t))
  }
  const rafagas: CruceRow[][] = []
  for (let i = 0; i < ordenados.length; i++) {
    const a = ordenados[i - 1]
    const b = ordenados[i]
    const sigue = a && a.tag === b.tag && a.caseta === b.caseta
      && minutos(a, b) < DOBLE_COBRO_MINUTOS && !dosTramos(a, b)
    if (sigue) rafagas[rafagas.length - 1].push(b)
    else rafagas.push([b])
  }
  for (const r of rafagas) {
    if (r.length < 2) continue
    const ultimo = r[r.length - 1]
    const lapso = Math.round(minutos(r[0], ultimo))
    agregar({
      tipo: 'doble_cobro', renglones: r.map((c) => c.renglon), tag: ultimo.tag,
      vehiculo: ultimo.vehiculo, caseta: ultimo.descripcion,
      monto: r.reduce((s, c) => s + c.total, 0) - Math.max(...r.map((c) => c.total)),
      detalle: r.length === 2
        ? `Dos cruces por la misma caseta con ${lapso} min de diferencia.`
        : `${r.length} cruces por la misma caseta en ${lapso} min.`,
    })
  }

  // Clase arriba de la del recorrido: si Sta. Ma. del Oro y Arenal cobraron 5
  // y en medio Plan de Barrancas cobró 9, el error es de Plan de Barrancas. Va
  // antes que las revisiones por caseta y por tag porque es la que tiene más
  // contexto: los cruces que mira ya no se repiten en aquellas.
  //
  // Y al revés: un cruce que cobró lo mismo que su recorrido (o menos) queda
  // confirmado por las demás casetas. Sta. Ma. del Oro suele cobrar 5 a un
  // tráiler de 9; el día que cobra 9 junto con Arenal y Plan de Barrancas, la
  // clase habitual de esa caseta lo marcaba de más, y el recorrido dice que no.
  //
  // De más, contra la tarifa de la clase del recorrido en el mismo tramo. Si
  // cuesta igual (en Arenal 5 y 6 son $413), no hay nada que reclamar. Sin
  // tarifa, contra lo más que el tag ha pagado ahí en esa clase; sin eso
  // tampoco, se dice en $0, pero solo si el salto es grande (San Blas cobrando
  // 9 en un recorrido de 3).
  const deSiempre = clasesDeSiempre(historial, sinClase)
  const recorridos = armarRecorridos(cruces, vecinos, sinClase, deSiempre)
  const maximoEn = new Map(historial.map((h) => [`${h.tag}|${h.caseta}|${h.clase}`, Number(h.total_maximo)]))
  const enRecorrido = new Set<number>()
  for (const r of recorridos) {
    if (r.clase === null) continue
    const clase = r.clase
    const grupos = new Map<string, CruceRow[]>()
    for (const p of r.pasos) {
      if (p.renglon === null || p.sin_clase) continue
      if (p.clase <= clase) { enRecorrido.add(p.renglon); continue }
      if (!p.arriba) continue
      enRecorrido.add(p.renglon)
      const c = porRenglon.get(p.renglon)!
      const k = `${c.caseta}|${c.clase}`
      grupos.set(k, [...(grupos.get(k) ?? []), c])
    }
    const coinciden = [...new Set(r.pasos
      .filter((p) => !p.sin_clase && p.clase === clase)
      .map((p) => p.descripcion.replace(/^PEAJE /i, '')))]
    for (const cs of grupos.values()) {
      const c = cs[0]
      let monto = 0
      let porTarifa = 0
      let porHistoria = 0
      let sinPrecio = 0
      for (const x of cs) {
        const tarifa = tarifaDeClase(tarifas, tramoDe, x, clase)
        const precio = tarifa ?? maximoEn.get(`${x.tag}|${x.caseta}|${clase}`) ?? null
        if (precio === null) { sinPrecio++; continue }
        if (tarifa !== null) porTarifa++
        else porHistoria++
        monto += Math.max(0, x.total - precio)
      }
      if (monto <= TOLERANCIA && !(sinPrecio > 0 && c.clase - clase >= SALTO_CLASE)) continue
      const veces = cs.length === 1 ? '' : ` en ${cs.length} cruces`
      const contra = [
        porTarifa > 0 ? `la tarifa de la clase ${clase} en el mismo tramo` : null,
        porHistoria > 0 ? `lo más que el tag ha pagado aquí en clase ${clase}` : null,
      ].filter(Boolean).join(' y ')
      agregar({
        tipo: 'clase_en_recorrido', renglones: cs.map((x) => x.renglon), tag: c.tag,
        vehiculo: c.vehiculo, caseta: c.descripcion, monto,
        detalle: `Cobró clase ${c.clase}${veces}; en el mismo recorrido ` +
          `${coinciden.length === 1 ? 'la otra caseta cobró' : `${coinciden.length} casetas cobraron`} ` +
          `clase ${clase} (${coinciden.join(', ')}). ` + (
          sinPrecio === cs.length
            ? 'Sin tarifa de esta caseta no se sabe cuánto es de más: pregunta a PASE cuánto ' +
              `cuesta ahí la clase ${clase}.`
            : `De más, contra ${contra}.` + (sinPrecio > 0
              ? ` ${sinPrecio} de los cruces no tienen con qué compararse y no entran al monto.`
              : '')
        ),
        recorrido: r,
      })
    }
  }

  const habitual = clasesHabituales(historial)
  const claseMayor = new Set<number>()
  for (const c of cruces) {
    if (esAjuste(c) || enRecorrido.has(c.renglon)) continue
    const h = habitual.get(`${c.tag}|${c.caseta}`)
    if (!h || c.clase <= h.clase) continue
    // Tampoco si es la clase que el tag paga casi siempre: es la caseta la que
    // suele cobrarle de menos (Sta. Ma. del Oro, 5 a un tráiler de 9).
    const siempre = deSiempre.get(c.tag)
    if (siempre && c.clase <= siempre.clase) continue
    // Contra lo más caro que pagó en su clase habitual: hay casetas que cobran
    // igual dos clases, y entonces la clase distinta no costó nada de más.
    const exceso = c.total - h.total_maximo
    if (exceso <= 0) continue
    claseMayor.add(c.renglon)
    agregar({
      tipo: 'clase_mayor', renglones: [c.renglon], tag: c.tag, vehiculo: c.vehiculo,
      caseta: c.descripcion, monto: exceso,
      detalle: `Cobró clase ${c.clase}; en esta caseta el tag suele pagar clase ${h.clase} ` +
        `(${h.n} de sus cruces).`,
    })
  }

  // Clase distinta a la de siempre del tag, sumando todas sus casetas. La clase
  // habitual de arriba es por caseta y no ve una caseta que SIEMPRE lo cobra
  // mal: San Blas cobró clase 9 a un camión que en 89 cruces más pagó clase 3,
  // y como ahí siempre fue 9, para ella eso era lo habitual.
  //
  // Solo hacia arriba: lo que se busca es lo cobrado de más. Hacia abajo era
  // casi todo ruido (Sta. Ma. del Oro cobra 4-5 a un tráiler que paga 9 en
  // todas partes), y eso PASE lo corrige con un ajuste, que se liga solo.
  //
  // No se señala si ese mismo día el tag pagó una clase parecida en otra
  // caseta: entonces el vehículo sí venía así. Se agrupa por caseta y clase,
  // para que nueve cruces iguales sean un hallazgo y no nueve. Lo del mismo
  // día sale también de las otras facturas: un cruce del último día del
  // periodo tiene el resto del viaje en la siguiente.
  //
  // Lo que ya vio el recorrido no se repite aquí: aquel compara contra el
  // mismo viaje, que dice más que la costumbre del tag.
  type Testigo = { tag: string; caseta: string; clase: number; fecha_hora: string; descripcion: string }
  const delDia: Testigo[] = [...cruces.filter((o) => !esAjuste(o)), ...vecinos]
    .filter((o) => !sinClase.has(o.caseta))
  const atipicos = new Map<string, { cruces: CruceRow[]; testigo: Testigo | null }>()
  for (const c of cruces) {
    if (esAjuste(c) || sinClase.has(c.caseta) || claseMayor.has(c.renglon) || enRecorrido.has(c.renglon)) continue
    const g = deSiempre.get(c.tag)
    if (!g || c.clase - g.clase < SALTO_CLASE) continue
    const ese = delDia.filter((o) => o.tag === c.tag && o.caseta !== c.caseta
      && Math.abs(minutos(o, c)) <= MISMO_DIA_HORAS * 60)
    if (ese.some((o) => Math.abs(o.clase - c.clase) <= 1)) continue
    const testigo = [...ese].sort((a, b) => Math.abs(minutos(a, c)) - Math.abs(minutos(b, c)))[0] ?? null
    const k = `${c.tag}|${c.caseta}|${c.clase}`
    const a = atipicos.get(k) ?? { cruces: [], testigo: null }
    a.cruces.push(c)
    a.testigo ??= testigo
    atipicos.set(k, a)
  }
  for (const { cruces: cs, testigo } of atipicos.values()) {
    const c = cs[0]
    const g = deSiempre.get(c.tag)!
    // Lo de más, contra la tarifa de la clase de siempre en el tramo que se
    // cobró. Sin tarifa no hay contra qué: se dice y queda en $0. Si todos
    // tienen tarifa y ninguno costó más, la clase está mal leída pero no hay
    // nada que reclamar.
    let monto = 0
    let sinPrecio = 0
    for (const x of cs) {
      const esperado = tarifaDeClase(tarifas, tramoDe, x, g.clase)
      if (esperado === null) { sinPrecio++; continue }
      monto += Math.max(0, x.total - esperado)
    }
    if (sinPrecio === 0 && monto <= TOLERANCIA) continue
    const veces = cs.length === 1 ? '' : ` en ${cs.length} cruces`
    const dia = testigo
      ? `, y ese día pasó en clase ${testigo.clase} por ${testigo.descripcion.replace(/^PEAJE /i, '')}`
      : ''
    agregar({
      tipo: 'clase_atipica', renglones: cs.map((x) => x.renglon), tag: c.tag, vehiculo: c.vehiculo,
      caseta: c.descripcion, monto,
      detalle: `Cobró clase ${c.clase}${veces}; el tag paga clase ${g.clase} en ${g.n} de sus ` +
        `${g.total} cruces${dia}. ` + (
        sinPrecio === cs.length
          ? 'Sin tarifa de esta caseta no se sabe cuánto es de más: pregunta a PASE cuánto ' +
            `cuesta ahí la clase ${g.clase}.`
          : `De más, contra la tarifa de la clase ${g.clase} en el mismo tramo.` + (sinPrecio > 0
            ? ` ${sinPrecio} de los cruces no tienen tarifa y no entran al monto.`
            : '')
      ),
    })
  }

  for (const c of cruces) {
    if (esAjuste(c)) {
      const ts = vigentes(tarifas, c)
      const cs = candidatos.get(c.renglon) ?? []
      // PASE fecha el ajuste con la hora del cruce que corrige: si hay uno a la
      // misma hora, es ese, haya tarifa o no. Si no, las tarifas dicen cuál.
      const exacto = cs.find((o) => o.segundos === 0)
      const porTarifa = buscarCorreccion(exacto ? [exacto] : cs, ts, c.total)
      const o = porTarifa?.original ?? exacto
      if (o) {
        // Contra la clase que el tag suele pagar ahí: si el original más el
        // ajuste da esa tarifa, la corrección es correcta y no hay nada que
        // reclamar. Si da más, lo de encima es cobro de más. Sin tarifa, contra
        // lo más que el tag ha pagado en esa clase en esa caseta.
        const suma = aCentavos(o.total + c.total)
        // Donde la clase no es la real, la "clase habitual" tampoco dice nada.
        const h = ts[0]?.ignora_clase ? undefined : habitual.get(`${c.tag}|${c.caseta}`)
        let esperado: number | null = null
        let segun: CorreccionDeClase['segun'] = null
        if (h && porTarifa) {
          const t = porTarifa.tarifa
          const vs = (CATEGORIAS_DE_CLASE[h.clase] ?? [])
            .flatMap((cat) => (t[cat] === null ? [] : [Number(t[cat])]))
          if (vs.length > 0) { esperado = Math.max(...vs); segun = 'tarifa' }
        }
        if (h && esperado === null) { esperado = Number(h.total_maximo); segun = 'historial' }
        const misma = o.factura_id === factura.id
        const folio = `${o.serie ? `${o.serie}-` : ''}${o.folio}`
        const cobro = porTarifa
          ? `se cobró como ${porTarifa.de} (${pesos(o.total)}) y con el ajuste queda en ` +
            `${pesos(suma)}, la tarifa de ${porTarifa.a} en ${porTarifa.tarifa.tramo}.`
          : `se cobró en clase ${o.clase} (${pesos(o.total)}) y con el ajuste queda en ${pesos(suma)}.`
        const cuadra = esperado !== null && (iguales(suma, esperado) || suma < esperado)
        agregar({
          tipo: 'ajuste', renglones: [c.renglon], tag: c.tag, vehiculo: c.vehiculo,
          caseta: c.descripcion,
          monto: esperado === null ? c.total : Math.max(0, suma - esperado),
          detalle: `Corrige la partida ${o.renglon_original} ` +
            `${misma ? 'de esta factura' : `de la factura ${folio}`}, del ${o.fecha_hora.slice(0, 10)}` +
            `${o.segundos === 0 ? ', a la misma hora' : ''}: ${cobro} ` + (
            esperado === null
              ? 'El tag no tiene historia en esta caseta: revisa que la unidad sea de esa clase.'
              : cuadra
                ? `El tag suele pagar clase ${h!.clase} aquí` +
                  `${segun === 'historial' ? ` (hasta ${pesos(esperado)})` : ''}: la corrección es correcta.`
                : `El tag suele pagar clase ${h!.clase} aquí (${pesos(esperado)}): quedó ` +
                  `${pesos(suma - esperado)} arriba.`
          ),
          corrige: {
            factura_id: o.factura_id, serie: o.serie, folio: o.folio, misma_factura: misma,
            renglon: o.renglon_original, fecha_hora: o.fecha_hora, clase: o.clase, total: o.total,
            tramo: porTarifa?.tarifa.tramo ?? null,
            de: porTarifa?.de ?? null,
            a: porTarifa?.a ?? null,
            suma, clase_habitual: h?.clase ?? null, esperado, segun,
          },
        })
        continue
      }
      const explicaciones = explicarAjuste(ts, c.total)
      agregar({
        tipo: 'ajuste', renglones: [c.renglon], tag: c.tag, vehiculo: c.vehiculo,
        caseta: c.descripcion, monto: c.total,
        detalle: `Ajuste de PASE del ${fechaDe(c)}. ` + (
          explicaciones.length > 0
            ? `Cuadra con ${explicaciones.join(', o con ')}. Revisa que la unidad sea de esa clase.`
            : ts.length > 0
              ? 'No cuadra con ninguna diferencia de tarifas de esta caseta. Pide el detalle de qué corrige.'
              : 'Pide el detalle de qué corrige.'
        ),
      })
      continue
    }
    const fuera = (factura.periodo_desde && fechaDe(c) < factura.periodo_desde)
      || (factura.periodo_hasta && fechaDe(c) > factura.periodo_hasta)
    if (fuera) {
      // Siempre en $0: si el cruce vino también en otra factura, el dinero ya
      // lo cuenta "Ya cobrado en otra factura"; si no, es un cobro tardío y no
      // hay nada que reclamar. Contarlo aquí lo sumaba dos veces.
      const otras = otrasPorRenglon.get(c.renglon) ?? []
      agregar({
        tipo: 'fuera_de_periodo', renglones: [c.renglon], tag: c.tag, vehiculo: c.vehiculo,
        caseta: c.descripcion, monto: 0,
        detalle: `Cruce del ${fechaDe(c)}, fuera del periodo que cobra la factura. ` + (
          otras.length > 0
            ? `También viene en ${otras.map(folioDe).join(', ')}: ver "Ya cobrado en otra factura".`
            : 'Cobro tardío: no aparece en ninguna otra factura importada. ' +
              'Si la del periodo anterior aún no se importa, revisa que no venga ahí.'
        ),
      })
    }
  }

  // La vuelta del ajuste: el cruce de esta factura que después se corrigió en
  // otra. No es dinero de más aquí; el ajuste se revisa en su factura.
  for (const a of ajustesDespues) {
    const c = porRenglon.get(a.renglon)
    if (!c) continue
    agregar({
      tipo: 'corregido', renglones: [c.renglon], tag: c.tag, vehiculo: c.vehiculo,
      caseta: c.descripcion, monto: 0,
      detalle: `PASE lo corrigió después con un ajuste de ${pesos(a.total_ajuste)} en la factura ` +
        `${a.serie ? `${a.serie}-` : ''}${a.folio}, partida ${a.renglon_ajuste}: quedó en ` +
        `${pesos(aCentavos(c.total + a.total_ajuste))}.`,
      ajuste_en: { factura_id: a.factura_id, serie: a.serie, folio: a.folio },
    })
  }

  // ── Cómo se usan las unidades ──

  const porTag = new Map<string, CruceRow[]>()
  for (const c of cruces) porTag.set(c.tag, [...(porTag.get(c.tag) ?? []), c])

  for (const [tag, cs] of porTag) {
    if (cs.some((c) => c.vehiculo_id !== null)) continue
    agregar({
      tipo: 'tag_sin_unidad', renglones: cs.map((c) => c.renglon), tag, vehiculo: null,
      caseta: null, monto: cs.reduce((s, c) => s + c.total, 0),
      detalle: `${cs.length} cruce(s) de un tag que no está ligado a ninguna unidad.`,
    })
  }

  // La historia de cada tag en las otras facturas: cuántos cruces lleva y por
  // qué casetas.
  const otras = new Map<string, { n: number; casetas: Set<string> }>()
  for (const h of historial) {
    if (h.n_otras === 0) continue
    const o = otras.get(h.tag) ?? { n: 0, casetas: new Set<string>() }
    o.n += h.n_otras
    o.casetas.add(h.caseta)
    otras.set(h.tag, o)
  }
  for (const [tag, cs] of porTag) {
    const o = otras.get(tag)
    if (!o || o.n < MIN_HISTORIA_CASETA) continue
    const nuevas = new Map<string, CruceRow[]>()
    for (const c of cs) {
      if (esAjuste(c) || o.casetas.has(c.caseta)) continue
      nuevas.set(c.caseta, [...(nuevas.get(c.caseta) ?? []), c])
    }
    for (const ns of nuevas.values()) {
      agregar({
        tipo: 'caseta_inusual', renglones: ns.map((c) => c.renglon), tag,
        vehiculo: ns[0].vehiculo, caseta: ns[0].descripcion,
        monto: ns.reduce((s, c) => s + c.total, 0),
        detalle: `Este tag no había cruzado esta caseta en ${o.n} cruces anteriores.`,
      })
    }
  }

  return {
    factura,
    cruces: cruces.map((c) => {
      const tramo = tramoDe.get(c.renglon)?.join(' / ') ?? null
      const ejes = ejesDe.get(c.renglon)
      return { ...c, tramo: tramo && ejes ? `${tramo} · ${ejes}` : tramo }
    }),
    hallazgos,
    por_unidad: resumenPorUnidad(cruces),
    sin_tarifa: [...sinTarifa.values()]
      .map((s) => ({ ...s, total: aCentavos(s.total) }))
      .sort((a, b) => b.total - a.total),
    recorridos,
  }
}

/**
 * Lo que cruzó cada unidad. Los cruces sin unidad se agrupan por tag, para que
 * se vea cuánto suma lo que nadie ha reclamado.
 */
function resumenPorUnidad(cruces: CruceRow[]): ResumenUnidad[] {
  const grupos = new Map<string, CruceRow[]>()
  for (const c of cruces) {
    const k = c.vehiculo_id !== null ? `v${c.vehiculo_id}` : `t${c.tag}`
    grupos.set(k, [...(grupos.get(k) ?? []), c])
  }
  return [...grupos.values()]
    .map((cs) => ({
      vehiculo_id: cs[0].vehiculo_id,
      vehiculo: cs[0].vehiculo,
      tipo_vehiculo: cs[0].tipo_vehiculo,
      tags: [...new Set(cs.map((c) => c.tag))],
      cruces: cs.length,
      total: aCentavos(cs.reduce((s, c) => s + c.total, 0)),
      casetas: new Set(cs.map((c) => c.caseta)).size,
    }))
    .sort((a, b) => b.total - a.total)
}

export async function revisar(id: number, quien: string, nota: string | null): Promise<void> {
  const f = await repo.findById(id)
  if (!f) throw new NotFoundError('Factura')
  if (!(await repo.revisar(id, quien, nota))) {
    throw new ConflictError('Esta factura ya está marcada como revisada.')
  }
}

export async function reabrir(id: number): Promise<void> {
  const f = await repo.findById(id)
  if (!f) throw new NotFoundError('Factura')
  if (!(await repo.reabrir(id))) {
    throw new ConflictError('Esta factura no estaba revisada.')
  }
}

// ── Las tarifas ──────────────────────────────────────────────────────────────

export interface ImporteCobrado {
  clase: number
  total: number
  /** Cuántos cruces se cobraron así, en todas las facturas. */
  cruces: number
  /** Los tramos que cuestan eso para esa clase; vacío = fuera de tarifa. */
  tramos: string[]
  /** En las casetas sin clase real: cuántos ejes dice el importe que se cobraron. */
  ejes: string | null
  /** Fuera de tarifa: la tarifa de hoy más parecida para su clase, para ir a verificarla. */
  cercana: TarifaCercana | null
  /**
   * Fuera de tarifa: la más parecida de cualquier clasificación, si no es la
   * misma. La clase de PASE no siempre es la real (EASYTRIP, San Blas).
   */
  cercana_otra: TarifaCercana | null
}

export interface TarifasDeCaseta {
  caseta: string
  nombre: string | null
  /** La caseta no manda la clase real (EASYTRIP): se compara contra todas. */
  ignora_clase: boolean
  cruces: number
  total: number
  /** Cada tramo con su tarifa de hoy y las casetas que lo cobran. */
  tramos: (Omit<TarifaVigente, 'caseta'> & { casetas: string[] })[]
  /** Solo si la caseta tiene tarifa: lo cobrado, contra la tarifa de hoy. */
  cobrados: ImporteCobrado[]
}

/**
 * Las casetas con sus tramos y tarifas de hoy, y lo que PASE ha cobrado en cada
 * una contra esas tarifas. Primero las que tienen tarifa; las demás, por lo que
 * han costado: son las que conviene cargar.
 */
export async function tarifasPorCaseta(): Promise<TarifasDeCaseta[]> {
  const [casetas, tarifas, cobrados] = await Promise.all([
    repo.casetas(), repo.tarifasVigentes(), repo.importesCobrados(),
  ])
  return casetas
    .map((k) => {
      const ts = tarifas.filter((t) => t.caseta === k.caseta)
      const conClase = ts.map((t) => ({ ...t, ignora_clase: k.ignora_clase }))
      return {
        caseta: k.caseta,
        nombre: k.nombre,
        ignora_clase: k.ignora_clase,
        cruces: k.cruces,
        total: aCentavos(Number(k.total)),
        tramos: ts.map(({ caseta: _, ...t }) => ({
          ...t,
          casetas: [...new Set(tarifas.filter((x) => x.tramo_id === t.tramo_id).map((x) => x.caseta))],
        })),
        cobrados: ts.length === 0 ? [] : cobrados
          .filter((c) => c.caseta === k.caseta)
          .map((c) => {
            const coinciden = validas(conClase, c.clase).filter((v) => iguales(v.total, Number(c.total)))
            return {
              clase: c.clase,
              total: Number(c.total),
              cruces: c.n,
              tramos: [...new Set(coinciden.map((v) => v.tramo))],
              ejes: k.ignora_clase && coinciden.length > 0
                ? nombreGrupo([...new Set(coinciden.map((v) => v.categoria))])
                : null,
              ...cercanas(conClase, c.clase, Number(c.total), coinciden.length > 0),
            }
          })
          .sort((a, b) => a.clase - b.clase || a.total - b.total),
      }
    })
    .sort((a, b) =>
      Number(b.tramos.length > 0) - Number(a.tramos.length > 0) || b.total - a.total)
}

/** Un cruce cobrado con cierto importe, revisado contra la tarifa de su fecha. */
export type CruceCobrado = CruceDeImporte & {
  /** Los tramos que cuestan eso el día que cruzó; vacío = fuera de tarifa. */
  tramos: string[]
  /** Fuera de tarifa: la más parecida de ese día, para su clase y para cualquiera. */
  cercana: TarifaCercana | null
  cercana_otra: TarifaCercana | null
}

function cercanas(ts: TarifaTramo[], clase: number, total: number, cuadra: boolean) {
  if (cuadra) return { cercana: null, cercana_otra: null }
  const cercana = masCercana(ts, clase, total)
  const otra = masCercana(ts, null, total)
  const igual = !!cercana && !!otra && cercana.tramo === otra.tramo && iguales(cercana.total, otra.total)
  return { cercana, cercana_otra: igual ? null : otra }
}

/**
 * Los cruces que PASE cobró en una caseta con esa clase y ese importe, para
 * rastrear un "fuera de tarifa" hasta sus facturas. La pestaña Tarifas compara
 * contra la tarifa de hoy; aquí cada cruce va contra la de su fecha, y eso
 * separa un cobro mal hecho de una tarifa que cambió.
 */
export async function crucesDeImporte(caseta: string, clase: number, total: number): Promise<CruceCobrado[]> {
  const [ts, cs] = await Promise.all([repo.tarifasDeCaseta(caseta), repo.crucesDeImporte(caseta, clase, total)])
  const porCaseta = new Map([[caseta, ts]])
  return cs.map((c) => {
    const vs = vigentes(porCaseta, { caseta, fecha_hora: c.fecha_hora })
    const coinciden = validas(vs, c.clase).filter((v) => iguales(v.total, Number(c.total)))
    return {
      ...c,
      revisada: !!c.revisada,
      total: Number(c.total),
      tramos: [...new Set(coinciden.map((v) => v.tramo))],
      ...cercanas(vs, c.clase, Number(c.total), coinciden.length > 0),
    }
  })
}

/** Un cruce del tag en la caseta, contra la tarifa de su fecha. */
export type PasoDelTag = CruceDelTag & {
  ajuste: boolean
  /** Los tramos que cuestan eso el día que cruzó; vacío = fuera de tarifa (o sin tarifa). */
  tramos: string[]
  /** En las casetas sin clase real: cuántos ejes dice el importe. */
  ejes: string | null
}

/** Un importe que el tag pagó en la caseta: cuántas veces y entre qué fechas. */
export interface ImporteDelTag {
  total: number
  clases: number[]
  cruces: number
  primera: string
  ultima: string
  /** Los tramos que cuestan eso (en alguna de sus fechas); vacío = fuera de tarifa. */
  tramos: string[]
  /** Lo que pagaron los demás tags ahí con ese mismo importe; null si ninguno. */
  otros: { cruces: number; tags: number; primera: string; ultima: string } | null
}

export interface HistorialEnCaseta {
  tag: string
  vehiculo: string | null
  caseta: string
  nombre: string | null
  /** Si la caseta tiene tarifa cargada: sin ella `tramos` siempre sale vacío. */
  con_tarifa: boolean
  pasos: PasoDelTag[]
  /** Los importes que pagó (sin ajustes), del que pagó primero al más reciente. */
  importes: ImporteDelTag[]
}

/**
 * Todo lo que un tag ha pagado en una caseta, factura por factura. Es la
 * evidencia para PASE: "este tag pagó $218 doce veces y desde el 2 de
 * septiembre paga $219", con folio y partida de cada una, y si los demás tags
 * también empezaron a pagar eso (un aumento) o solo este (un cobro raro).
 */
export async function historialEnCaseta(tag: string, caseta: string): Promise<HistorialEnCaseta> {
  const [cs, ts, otros] = await Promise.all([
    repo.crucesDelTag(tag, caseta), repo.tarifasDeCaseta(caseta), repo.importesDeOtros(tag, caseta),
  ])
  if (cs.length === 0) throw new NotFoundError('Cruce de ese tag en esa caseta')
  const porCaseta = new Map([[caseta, ts]])
  const pasos: PasoDelTag[] = cs.map((c) => {
    const total = Number(c.total)
    const ajuste = esAjuste(c)
    const vs = ajuste ? [] : vigentes(porCaseta, { caseta, fecha_hora: c.fecha_hora })
    const coinciden = validas(vs, c.clase).filter((v) => iguales(v.total, total))
    return {
      ...c,
      total,
      ajuste,
      tramos: [...new Set(coinciden.map((v) => v.tramo))],
      ejes: vs[0]?.ignora_clase && coinciden.length > 0
        ? nombreGrupo([...new Set(coinciden.map((v) => v.categoria))])
        : null,
    }
  })

  const porImporte = new Map<number, PasoDelTag[]>()
  for (const p of pasos) {
    if (p.ajuste) continue
    const k = aCentavos(p.total)
    porImporte.set(k, [...(porImporte.get(k) ?? []), p])
  }
  const importes = [...porImporte].map(([total, ps]) => {
    const o = otros.find((x) => iguales(Number(x.total), total))
    return {
      total,
      clases: [...new Set(ps.map((p) => p.clase))].sort((a, b) => a - b),
      cruces: ps.length,
      primera: ps[0].fecha_hora,
      ultima: ps[ps.length - 1].fecha_hora,
      tramos: [...new Set(ps.flatMap((p) => p.tramos))],
      otros: o ? { cruces: o.cruces, tags: o.tags, primera: o.primera, ultima: o.ultima } : null,
    }
  }).sort((a, b) => a.primera.localeCompare(b.primera))

  return {
    tag, caseta,
    vehiculo: [...cs].reverse().find((c) => c.vehiculo)?.vehiculo ?? null,
    nombre: cs[cs.length - 1].descripcion.replace(/^AJUSTE /i, 'PEAJE '),
    con_tarifa: ts.length > 0,
    pasos,
    importes,
  }
}

// Las tarifas se editan desde la pantalla. Corregir cambia la vigencia que ya
// existe; un aumento es una vigencia nueva, para que los cruces de antes se
// sigan revisando contra el precio de su día.

function tarifaDuplicada(err: unknown, fecha: string): never {
  if (esLlaveDuplicada(err, 'UQ_tarifas_casetas')) {
    throw new ConflictError(`Ese tramo ya tiene una tarifa vigente desde el ${fecha}.`)
  }
  throw err
}

export async function actualizarTarifa(id: number, data: TarifaUpdate): Promise<void> {
  if (!(await repo.findTarifa(id))) throw new NotFoundError('Tarifa')
  try {
    await repo.actualizarTarifa(id, data)
  } catch (err) { tarifaDuplicada(err, data.vigente_desde) }
}

export async function crearTarifa(data: TarifaCreate): Promise<number> {
  if (!(await repo.existeTramo(data.tramo_id))) throw new NotFoundError('Tramo')
  try {
    return await repo.crearTarifa(data)
  } catch (err) { return tarifaDuplicada(err, data.vigente_desde) }
}

export async function crearTramo(data: TramoCreate) {
  try {
    return await repo.crearTramo(data)
  } catch (err) {
    if (esLlaveDuplicada(err, 'UQ_tramos_casetas')) {
      throw new ConflictError(`Ya existe el tramo "${data.nombre}" en ${data.autopista}.`)
    }
    throw err
  }
}

export async function tramos() {
  return repo.tramos()
}

/**
 * Liga un tramo que ya existe a una caseta: los que se cargaron sin caseta
 * (aún no salían en una factura) o uno que resulta que otra caseta también
 * cobra.
 */
export async function ligarTramo(caseta: string, tramoId: number): Promise<void> {
  if (!(await repo.existeTramo(tramoId))) throw new NotFoundError('Tramo')
  if (!(await repo.ligarTramo(caseta, tramoId))) {
    throw new ConflictError('Ese tramo ya está ligado a esta caseta.')
  }
}

export async function guardarIgnoraClase(caseta: string, ignora: boolean): Promise<void> {
  await repo.guardarIgnoraClase(caseta, ignora)
}

// ── Los tags ─────────────────────────────────────────────────────────────────

/** Una clase que se le ha cobrado a un tag. */
export interface ClaseCobrada {
  clase: number
  /** Lo que es para el operador: "camión 5 ejes". La columna de la tarifa. */
  nombre: string
  cruces: number
  ultimo_cruce: string
  casetas: { caseta: string; descripcion: string; cruces: number }[]
}

/**
 * Las clases de cada tag, de la más cobrada a la menos. En empate va primero la
 * más alta: para calcular un viaje es mejor pasarse que quedarse corto.
 */
function clasesPorTag(filas: repo.ClaseDeTag[]): Map<string, ClaseCobrada[]> {
  const porTag = new Map<string, Map<number, ClaseCobrada>>()
  for (const f of filas) {
    const clases = porTag.get(f.tag) ?? new Map<number, ClaseCobrada>()
    porTag.set(f.tag, clases)
    const c = clases.get(f.clase) ?? {
      clase: f.clase, nombre: nombreGrupo(CATEGORIAS_DE_CLASE[f.clase] ?? []),
      cruces: 0, ultimo_cruce: f.ultimo, casetas: [],
    }
    clases.set(f.clase, c)
    c.cruces += f.n
    if (f.ultimo > c.ultimo_cruce) c.ultimo_cruce = f.ultimo
    c.casetas.push({ caseta: f.caseta, descripcion: f.descripcion, cruces: f.n })
  }
  return new Map([...porTag].map(([tag, clases]) => {
    const cs = [...clases.values()].sort((a, b) => b.cruces - a.cruces || b.clase - a.clase)
    for (const c of cs) c.casetas.sort((a, b) => b.cruces - a.cruces)
    return [tag, cs]
  }))
}

/**
 * Los tags con las clases que les cobran. `clase_segura` con el mismo criterio
 * que "la clase de siempre" de los hallazgos: suficientes cruces y mayoría.
 */
export async function tags() {
  const [ts, filas] = await Promise.all([repo.tags(), repo.clasesDeTags()])
  const clases = clasesPorTag(filas)
  return ts.map((t) => {
    const cs = clases.get(t.tag) ?? []
    const total = cs.reduce((s, c) => s + c.cruces, 0)
    return { ...t, clases: cs, clase_segura: total >= MIN_CRUCES_TAG && cs[0].cruces * 2 > total }
  })
}

export async function crearTag(data: TagCreate): Promise<number> {
  if (await repo.findTagPorNombre(data.tag)) {
    throw new ConflictError(`El tag ${data.tag} ya está registrado.`)
  }
  if (data.vehiculo_id !== null && !(await repo.existeVehiculo(data.vehiculo_id))) {
    throw new NotFoundError('Vehículo')
  }
  return repo.crearTag(data.tag, data.vehiculo_id, data.nota ?? null)
}

/** Devuelve cuántos cruces sin unidad quedaron ligados a la nueva. */
export async function actualizarTag(id: number, data: TagUpdate): Promise<number> {
  if (!(await repo.findTag(id))) throw new NotFoundError('Tag')
  if (data.vehiculo_id !== null && !(await repo.existeVehiculo(data.vehiculo_id))) {
    throw new NotFoundError('Vehículo')
  }
  return repo.actualizarTag(id, data.vehiculo_id, data.nota ?? null)
}
