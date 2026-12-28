import * as repo from '../repositories/capturasRepo'
import type { AlertaCaptura, Captura, TicketRegistrado } from '../repositories/capturasRepo'
import type { LecturaTicket } from './lecturaTicketService'
import { letrasDeVale } from '../shared/vales'
import { cargarSeries, type Series } from './seriesVales'
import { despachoCasiIgual, normalizarDespacho } from '../shared/despacho'

/**
 * Qué captura de la bandeja merece una segunda mirada antes de aprobarse.
 *
 * EVIDENCIA REPETIDA (error humano): el chofer manda dos fotos del mismo
 * ticket, dos personas suben la misma, o alguien ya registró la recarga a mano.
 * La foto idéntica se ataja al subirla por su huella (`crearDesdeFoto`); aquí
 * van las otras tomas del mismo ticket, que solo se reconocen por lo leído.
 *
 * LECTURA DUDOSA (error de la IA): un número de vale mal leído liga la foto al
 * vale de otra unidad; un dígito de más en los litros da un precio absurdo.
 *
 * Nada de esto bloquea: avisa. Lo que sí bloquea es registrar dos veces el
 * mismo despacho (`recargasService.validarDespachos`).
 */

/** Cuántos días alrededor de la fecha leída se buscan recargas ya registradas. */
const DIAS_VENTANA = 7

/** Precio por litro creíble. Fuera de esto, litros o importe se leyeron mal. */
const PRECIO_MIN = 15
const PRECIO_MAX = 40

/** Litros que pueden diferir y seguir siendo la misma carga (ver la conciliación). */
const LITROS_TOLERANCIA = 0.1

/** Lo leído con la corrección encima. Espeja `lecturaEfectiva` del frontend. */
export function lecturaEfectiva(c: Captura): LecturaTicket {
  const l = { ...c.lectura }
  const k = c.correccion ?? {}
  for (const campo of ['litros', 'importe', 'kilometraje', 'despacho', 'fecha', 'hora', 'producto', 'vale_folio'] as const) {
    if (k[campo] !== undefined) (l as Record<string, unknown>)[campo] = k[campo]
  }
  return l
}

const centavos = (n: number) => Math.round(n * 100)
const milesimas = (n: number) => Math.round(n * 1000)

function sumarDias(iso: string, dias: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + dias)
  return d.toISOString().slice(0, 10)
}

function diasEntre(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000)
}

/** ¿La misma gasolinera? Si alguna no se sabe, no se descarta. */
function mismaGasolinera(a: number | null | undefined, b: number | null | undefined): boolean {
  return a == null || b == null || a === b
}

/** ¿Esta carga ya está registrada como recarga? La primera razón que se encuentre. */
function yaRegistrada(c: Captura, l: LecturaTicket, tickets: TicketRegistrado[]): AlertaCaptura | null {
  const desp = normalizarDespacho(l.despacho)
  const cuadra = (t: TicketRegistrado) =>
    (l.litros != null && Math.abs(t.litros - l.litros) <= LITROS_TOLERANCIA)
    || (l.importe != null && centavos(t.costo) === centavos(l.importe))
  const donde = (t: TicketRegistrado) => `la recarga del ${t.fecha} de ${t.vehiculo}`

  if (desp) {
    const exacto = tickets.find((t) => normalizarDespacho(t.despacho) === desp
      && mismaGasolinera(l.gasolinera_id, t.gasolinera_id))
    if (exacto) {
      return { tipo: 'ya_registrada', grave: true, recarga_id: exacto.recarga_id,
        mensaje: `El despacho ${l.despacho} ya está registrado en ${donde(exacto)}.` }
    }
    // Un dígito distinto y los litros o el importe cuadran: el mismo ticket con
    // el despacho mal leído, de un lado o del otro.
    const casi = tickets.find((t) => despachoCasiIgual(desp, normalizarDespacho(t.despacho))
      && cuadra(t) && mismaGasolinera(l.gasolinera_id, t.gasolinera_id))
    if (casi) {
      return { tipo: 'ya_registrada', grave: true, recarga_id: casi.recarga_id,
        mensaje: `Parece ${donde(casi)}: mismos litros o importe y despacho casi igual `
          + `(${casi.despacho} contra ${l.despacho}). Uno de los dos se leyó o tecleó mal.` }
    }
  }

  // Sin despacho que compare: mismos litros, importe y día. Las cargas de
  // $1,000 dan los mismos litros en muchas unidades, así que solo es grave si
  // además es la misma unidad.
  if (l.litros == null || l.importe == null || !l.fecha) return null
  const iguales = tickets.filter((t) => milesimas(t.litros) === milesimas(l.litros!)
    && centavos(t.costo) === centavos(l.importe!)
    && Math.abs(diasEntre(t.fecha, l.fecha!)) <= 1
    && mismaGasolinera(l.gasolinera_id, t.gasolinera_id)
    // Una con despacho distinto es otra carga.
    && !(desp && t.despacho && normalizarDespacho(t.despacho) !== desp))
  const deLaUnidad = c.vehiculo_id != null ? iguales.find((t) => t.vehiculo_id === c.vehiculo_id) : undefined
  if (deLaUnidad) {
    return { tipo: 'ya_registrada', grave: true, recarga_id: deLaUnidad.recarga_id,
      mensaje: `Mismos litros e importe que ${donde(deLaUnidad)}: casi seguro ya se registró.` }
  }
  if (iguales.length) {
    return { tipo: 'posible_registrada', grave: false, recarga_id: iguales[0].recarga_id,
      mensaje: `Hay una recarga con los mismos litros e importe ese día (${iguales[0].vehiculo}). `
        + 'Revisa que no sea la misma carga.' }
  }
  return null
}

/** ¿Otra captura de la bandeja es la misma carga? Se marca la más nueva. */
function repetidaEnBandeja(c: Captura, l: LecturaTicket, anteriores: { c: Captura; l: LecturaTicket }[]): AlertaCaptura | null {
  const desp = normalizarDespacho(l.despacho)
  for (const o of anteriores) {
    const mismoDespacho = desp != null && normalizarDespacho(o.l.despacho) === desp
      && mismaGasolinera(l.gasolinera_id, o.l.gasolinera_id)
    // Dos tanques cargados por monto fijo dan los mismos litros, importe y
    // minuto; con despachos distintos son dos tickets, no uno repetido.
    const otroDespacho = desp != null && normalizarDespacho(o.l.despacho) != null
      && normalizarDespacho(o.l.despacho) !== desp
    const mismaCarga = !otroDespacho
      && l.litros != null && l.importe != null && l.fecha != null && l.hora != null
      && o.l.litros != null && o.l.importe != null
      && milesimas(o.l.litros) === milesimas(l.litros) && centavos(o.l.importe) === centavos(l.importe)
      && o.l.fecha === l.fecha && o.l.hora === l.hora
    if (mismoDespacho || mismaCarga) {
      return { tipo: 'repetida_en_bandeja', grave: true, captura_id: o.c.id,
        mensaje: mismoDespacho
          ? `Otra foto de la bandeja trae el mismo despacho (${l.despacho}): es el mismo ticket.`
          : 'Otra foto de la bandeja trae los mismos litros, importe, fecha y hora: es el mismo ticket.' }
    }
  }
  return null
}

/** Lo que sugiere que la IA leyó mal algo: el vale de otra unidad, fechas o precio imposibles. */
function lecturaDudosa(c: Captura, l: LecturaTicket, series: Series): AlertaCaptura[] {
  const alertas: AlertaCaptura[] = []

  // Un vale TN en la gasolinera de los GT: o se cargó donde no tocaba, o el
  // vale es otro.
  const folio = c.vale_folio ?? c.vale_numero
  const letras = letrasDeVale(folio), normales = series.letrasDeGasolinera(l.gasolinera_id)
  if (letras && normales && letras !== normales) {
    alertas.push({ tipo: 'vale_otra_gasolinera', grave: false,
      mensaje: `En ${l.estacion ?? 'esa gasolinera'} se cargan los vales ${normales}, y este es ${folio}. `
        + 'Revisa que sea ese vale, o si se cargó en otra gasolinera.' })
  }

  // Las placas de la foto son de otra unidad que la del vale: puede ser un
  // número de vale mal leído. No es grave por sí solo: Servigaso imprime las
  // placas de la cuenta de crédito, no las de la unidad que cargó.
  if (c.vale_id != null && l.vehiculo_id != null && c.vehiculo_id != null && l.vehiculo_id !== c.vehiculo_id) {
    alertas.push({ tipo: 'vale_otra_unidad', grave: false,
      mensaje: `Las placas de la foto son de ${l.vehiculo_label ?? 'otra unidad'}, pero el vale `
        + `${c.vale_folio} es de ${c.vehiculo}. Revisa que el número de vale se haya leído bien.` })
  }

  // El vale se entrega antes de cargar: un ticket anterior al vale es de otro
  // vale (o la fecha se leyó mal).
  if (c.vale_fecha && l.fecha && l.litros != null) {
    const dias = diasEntre(c.vale_fecha, l.fecha)
    if (dias < 0) {
      alertas.push({ tipo: 'fecha_vale', grave: true,
        mensaje: `El ticket es del ${l.fecha} y el vale ${c.vale_folio} del ${c.vale_fecha}: `
          + 'no se pudo cargar antes de recibir el vale. Revisa el número de vale o la fecha.' })
    } else if (dias > DIAS_VENTANA) {
      alertas.push({ tipo: 'fecha_vale', grave: false,
        mensaje: `El ticket es ${dias} días después del vale ${c.vale_folio}. Revisa que sea ese vale.` })
    }
  }

  if (l.litros != null && l.importe != null && l.litros > 0) {
    const precio = l.importe / l.litros
    if (precio < PRECIO_MIN || precio > PRECIO_MAX) {
      alertas.push({ tipo: 'precio_raro', grave: false,
        mensaje: `${l.litros} L por $${l.importe} da $${precio.toFixed(2)} por litro: `
          + 'casi seguro los litros o el importe se leyeron mal.' })
    }
  }
  return alertas
}

/** Llena `alertas` de cada captura pendiente. */
export async function calcularAlertas(capturas: Captura[]): Promise<void> {
  const conLectura = capturas.map((c) => ({ c, l: lecturaEfectiva(c) }))

  // Las recargas registradas alrededor de las fechas leídas.
  const fechas = conLectura.map((x) => x.l.fecha).filter((f): f is string => !!f).sort()
  const tickets = fechas.length
    ? await repo.ticketsEntre(sumarDias(fechas[0], -DIAS_VENTANA), sumarDias(fechas[fechas.length - 1], DIAS_VENTANA))
    : []

  const series = await cargarSeries()
  const vistas: { c: Captura; l: LecturaTicket }[] = []
  for (const { c, l } of conLectura) {
    const alertas: AlertaCaptura[] = []
    const traeTicket = l.litros != null || l.importe != null
    if (traeTicket) {
      const repetida = repetidaEnBandeja(c, l, vistas)
      if (repetida) alertas.push(repetida)
      const registrada = yaRegistrada(c, l, tickets)
      if (registrada) alertas.push(registrada)
    }
    alertas.push(...lecturaDudosa(c, l, series))
    c.alertas = alertas
    const numero = c.vale_numero?.replace(/\D/g, '')
    const letras = series.letrasDeSucursal(c.lectura.sucursal_id) ?? series.letrasDeGasolinera(l.gasolinera_id)
    c.vale_probable = c.vale_id == null && numero && letras && !letrasDeVale(c.vale_numero)
      ? `${letras}-${numero}` : null
    // Viene en orden de llegada: cada una se compara con las de antes.
    if (traeTicket) vistas.push({ c, l })
  }
}
