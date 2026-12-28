import type { Captura, CorreccionCaptura } from '../repositories/capturasRepo'
import { letrasDeVale, numeroDeVale } from '../shared/vales'
import { normalizarDespacho } from '../shared/despacho'
import { lecturaEfectiva } from './capturasAlertas'
import { mismoChofer } from './capturasLigado'

/**
 * La CARGA a la que se refiere el chofer cuando escribe, y a cuál de sus fotos
 * va cada dato.
 *
 * Antes una corrección iba a su última foto. Como las fotos de una tanda se
 * leen a la vez, la última podía ser la del vale: "litros 116.3" la volvía un
 * ticket falso, "km 205830" no llegaba al ticket, y "vale 0020" partía la carga
 * en dos porque las demás fotos se quedaban con el número anterior.
 *
 * Aquí no se toca la base: solo se decide.
 */

export const esTicket = (c: Captura): boolean => {
  const l = lecturaEfectiva(c)
  return l.litros != null || l.importe != null
}

/**
 * ¿Qué tanto se ve el vale en las fotos de una carga? El papel es la evidencia:
 * que el chofer escriba el número, o que solo asome el folio debajo del ticket,
 * no basta. "completo" es el folio más dos de los datos que lleva escritos.
 */
export function fotoDelVale(fotos: Captura[]): 'completo' | 'incompleto' | 'falta' {
  const conVale = fotos.filter((c) => c.tiene_foto
    && (c.lectura.contenido === 'vale' || c.lectura.contenido === 'ambos'))
  if (!conVale.length) return 'falta'
  return conVale.some(({ lectura: l }) => !!l.vale_folio
    && [l.vale_fecha, l.vale_chofer, l.vale_placas, l.vale_sucursal].filter(Boolean).length >= 2)
    ? 'completo' : 'incompleto'
}

const numero = (c: Captura) => numeroDeVale(c.vale_numero)

/** Los números de vale distintos que traen estas fotos. */
const numerosDe = (cs: Captura[]) => new Set(cs.map(numero).filter(Boolean))

/** ¿Tienen el mismo vale? Por número, sin letras ni vale ligado que se contradigan. */
function mismoVale(a: Captura, b: Captura): boolean {
  if (!numero(a) || numero(a) !== numero(b)) return false
  if (a.vale_id != null && b.vale_id != null) return a.vale_id === b.vale_id
  const la = letrasDeVale(a.vale_folio ?? a.vale_numero), lb = letrasDeVale(b.vale_folio ?? b.vale_numero)
  return !la || !lb || la === lb
}

/**
 * Las fotos pendientes de la misma carga que `ultima`, en orden de llegada:
 *   - las que llegaron en su misma tanda (`tanda`), si no trae dos vales;
 *   - las que ya tienen su mismo vale;
 *   - si ninguna es el ticket, el que el chofer mandó casi junto;
 *   - los tableros atados a cualquiera de ellas.
 */
export function cargaDe(ultima: Captura, pendientes: Captura[], tanda: ReadonlySet<number>): Captura[] {
  const mias = pendientes.filter((c) => c.id !== ultima.id && c.estado === 'pendiente'
    && c.origen === 'whatsapp' && c.telefono === ultima.telefono)
  const carga = new Map<number, Captura>([[ultima.id, ultima]])
  const meter = (cs: Captura[]) => cs.forEach((c) => carga.set(c.id, c))
  const meterMismoVale = () => {
    const conNumero = [...carga.values()].filter((c) => numero(c))
    meter(mias.filter((c) => conNumero.some((o) => mismoVale(c, o))))
  }

  // Con dos números en la tanda (dos cargas seguidas) no se sabe de cuál es la
  // foto sin número: no se adivina.
  const juntas = mias.filter((c) => tanda.has(c.id))
  if (numerosDe([ultima, ...juntas]).size <= 1) meter(juntas)
  meterMismoVale()

  if (![...carga.values()].some(esTicket)) {
    const cerca = mias.filter((c) => esTicket(c) && mismoChofer(c, ultima))
    if (numerosDe([...carga.values(), ...cerca]).size <= 1) {
      meter(cerca)
      meterMismoVale()
    }
  }

  meter(mias.filter((c) => c.lectura.contenido === 'tablero'
    && c.lectura.junto_a != null && carga.has(c.lectura.junto_a)))
  return [...carga.values()].sort((a, b) => a.id - b.id)
}

/** ¿La foto ya tiene el vale que escribió el chofer? "0020" no le quita las letras a "SV-0020". */
function yaTieneVale(c: Captura, folio: string): boolean {
  if (!numero(c) || numero(c) !== numeroDeVale(folio)) return false
  const letras = letrasDeVale(folio)
  return !letras || letrasDeVale(c.vale_folio ?? c.vale_numero) === letras
}

/** De qué ticket habla: el que dijo, el único, el de ese despacho o al que le falta el dato. */
function cualTicket(tickets: Captura[], cambios: CorreccionCaptura, dicho: number): Captura | null {
  // "ticket 2" cuando solo hay uno: no es ese, se pregunta.
  if (tickets.length === 1) return dicho <= 1 ? tickets[0] : null
  if (dicho > 0) return tickets[dicho - 1] ?? null
  const desp = normalizarDespacho(cambios.despacho ?? null)
  if (desp) {
    const iguales = tickets.filter((c) => normalizarDespacho(lecturaEfectiva(c).despacho) === desp)
    if (iguales.length === 1) return iguales[0]
  }
  const sinDato = tickets.filter((c) => {
    const l = lecturaEfectiva(c)
    return (['litros', 'importe', 'despacho', 'hora'] as const).some((k) => cambios[k] != null && l[k] == null)
  })
  return sinDato.length === 1 ? sinDato[0] : null
}

export interface Reparto {
  /** Qué se le corrige a cada foto, por su id. */
  porCaptura: Map<number, CorreccionCaptura>
  /** Los datos que sí tienen a dónde ir. */
  aplicados: CorreccionCaptura
  /** Los del ticket no se aplicaron: hay varios y no dijo cuál, o no ha llegado. */
  pendiente: 'cual_ticket' | 'sin_ticket' | null
  /** El km no tiene ticket todavía: se guarda suelto. */
  kmSuelto: number | null
}

/**
 * A qué foto va cada dato: el vale, a toda la carga; el km, la fecha y el
 * producto, a todos sus tickets; litros, importe, despacho y hora, a uno solo.
 */
export function repartir(
  carga: Captura[], ultima: Captura, cambios: CorreccionCaptura, ticketDicho = 0,
): Reparto {
  const r: Reparto = { porCaptura: new Map(), aplicados: {}, pendiente: null, kmSuelto: null }
  const poner = (c: Captura, k: CorreccionCaptura) =>
    r.porCaptura.set(c.id, { ...(r.porCaptura.get(c.id) ?? {}), ...k })
  const tickets = carga.filter(esTicket)

  const { litros, importe, despacho, hora } = cambios
  const deTicket: CorreccionCaptura = {
    ...(litros != null ? { litros } : {}), ...(importe != null ? { importe } : {}),
    ...(despacho != null ? { despacho } : {}), ...(hora != null ? { hora } : {}),
  }
  if (Object.keys(deTicket).length) {
    const t = cualTicket(tickets, cambios, ticketDicho)
    if (t) {
      poner(t, deTicket)
      Object.assign(r.aplicados, deTicket)
    } else {
      r.pendiente = tickets.length ? 'cual_ticket' : 'sin_ticket'
    }
  }

  if (cambios.kilometraje != null) {
    if (tickets.length) {
      for (const t of tickets) poner(t, { kilometraje: cambios.kilometraje })
      r.aplicados.kilometraje = cambios.kilometraje
    } else {
      r.kmSuelto = cambios.kilometraje
    }
  }

  const deCarga: CorreccionCaptura = {
    ...(cambios.fecha != null ? { fecha: cambios.fecha } : {}),
    ...(cambios.producto != null ? { producto: cambios.producto } : {}),
  }
  if (Object.keys(deCarga).length) {
    for (const c of tickets.length ? tickets : [ultima]) poner(c, deCarga)
    Object.assign(r.aplicados, deCarga)
  }

  if (cambios.vale_folio) {
    for (const c of carga) if (!yaTieneVale(c, cambios.vale_folio)) poner(c, { vale_folio: cambios.vale_folio })
    r.aplicados.vale_folio = cambios.vale_folio
  }
  // Si el dato no tuvo a dónde ir, la nota hablaba de él: se vuelve a preguntar
  // y no se guarda nada a medias.
  if (cambios.nota && !(r.pendiente && !Object.keys(r.aplicados).length)) {
    poner(ultima, { nota: cambios.nota })
    r.aplicados.nota = cambios.nota
  }
  return r
}
