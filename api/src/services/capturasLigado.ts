import * as capturasRepo from '../repositories/capturasRepo'
import * as whatsappRepo from '../repositories/whatsappRepo'
import * as valesRepo from '../repositories/valesGasolinaRepo'
import type { Captura } from '../repositories/capturasRepo'
import type { ValeGasolina } from '../repositories/valesGasolinaRepo'
import { letrasDeVale, numeroDeVale } from '../shared/vales'
import { normalizarDespacho } from '../shared/despacho'
import { lecturaEfectiva } from './capturasAlertas'
import { cargarSeries, type Series } from './seriesVales'

/**
 * Ligar capturas de la bandeja con su vale, por el NÚMERO del folio.
 *
 * Vive aparte de `capturasService` para que el alta de vales pueda llamarlo
 * sin traerse el servicio de recargas (y su ciclo de imports).
 *
 * Solo liga cuando hay UN vale posible. Dos sucursales pueden repetir número
 * con distintas letras (SV-0020 y TN-0020); para desempatar se usan, en orden,
 * las letras si se leyeron, las que tocan por la gasolinera o la sucursal
 * (`seriesVales`), la sucursal de la captura, la unidad que se reconoció por las
 * placas de la foto y el chofer. Si aun así hay dos, se queda esperando
 * y lo resuelve una persona corrigiendo el número.
 */

/** ¿Este vale puede ser el de esta captura? Por número, y por letras si las hay. */
function corresponde(c: Captura, v: ValeGasolina): boolean {
  const n = numeroDeVale(c.vale_numero)
  if (!n || numeroDeVale(v.folio) !== n) return false
  const letras = letrasDeVale(c.vale_numero)
  return !letras || letrasDeVale(v.folio) === letras
}

/** Quita candidatos con un criterio, solo si deja al menos uno. */
function acotar<T>(xs: T[], filtro: (x: T) => boolean): T[] {
  const ys = xs.filter(filtro)
  return ys.length ? ys : xs
}

/** Los vales que todavía se pueden gastar. */
async function valesLibres(): Promise<ValeGasolina[]> {
  return (await valesRepo.findAll()).filter((v) => v.estado === 'creado' || v.estado === 'perdido')
}

/** Las letras que debe llevar su vale, por la sucursal impresa en él o por la gasolinera del ticket. */
function letrasPorLugar(c: Captura, series: Series): string | null {
  return series.letrasDeSucursal(c.lectura.sucursal_id)
    ?? series.letrasDeGasolinera(lecturaEfectiva(c).gasolinera_id)
}

/** Las de la foto o, si no dice, las de otra foto de su misma carga (la del vale no trae gasolinera). */
function letrasEsperadas(c: Captura, pendientes: Captura[], series: Series): string | null {
  const suyas = letrasPorLugar(c, series)
  if (suyas) return suyas
  const n = numeroDeVale(c.vale_numero)
  const deOtras = new Set(pendientes
    .filter((o) => o.id !== c.id && numeroDeVale(o.vale_numero) === n && mismoChofer(c, o))
    .map((o) => letrasDeVale(o.vale_numero) ?? letrasPorLugar(o, series)).filter(Boolean))
  return deOtras.size === 1 ? [...deOtras][0] : null
}

/** Busca el vale de una captura que todavía no lo tiene. Devuelve si la ligó. */
export async function ligarCaptura(c: Captura, libres?: ValeGasolina[], pendientes?: Captura[]): Promise<boolean> {
  if (c.vale_id != null || !numeroDeVale(c.vale_numero)) return false
  let candidatos = (libres ?? await valesLibres()).filter((v) => corresponde(c, v))
  // Sin letras leídas, las que tocan. Si el único vale con ese número es de
  // otra serie, lo más probable es que el suyo no esté registrado todavía: solo
  // se liga si además es del mismo chofer o de la misma unidad (cargó en una
  // gasolinera que no le tocaba).
  if (candidatos.length && !letrasDeVale(c.vale_numero)) {
    const letras = letrasEsperadas(c, pendientes ?? await capturasRepo.findPendientes(), await cargarSeries())
    if (letras) {
      const suyos = candidatos.filter((v) => (letrasDeVale(v.folio) ?? letras) === letras)
      candidatos = suyos.length ? suyos : candidatos.filter((v) =>
        (c.conductor_id != null && v.conductor_id === c.conductor_id)
        || (c.lectura.vehiculo_id != null && v.vehiculo_id === c.lectura.vehiculo_id))
    }
  }
  if (candidatos.length > 1 && c.sucursal_id != null) {
    candidatos = acotar(candidatos, (v) => v.sucursal_id === c.sucursal_id)
  }
  const vehiculo = c.lectura.vehiculo_id
  if (candidatos.length > 1 && vehiculo != null) {
    candidatos = acotar(candidatos, (v) => v.vehiculo_id === vehiculo)
  }
  if (candidatos.length > 1 && c.conductor_id != null) {
    candidatos = acotar(candidatos, (v) => v.conductor_id === c.conductor_id)
  }
  if (candidatos.length !== 1) return false
  return capturasRepo.ligarVale(c.id, candidatos[0].id)
}

/** Por qué una carga con número de vale sigue sin ligarse, para decírselo al chofer. */
export interface ValeSinLigar {
  estado:   'no_registrado' | 'usado' | 'archivado' | 'varios'
  /** El folio completo, si se sabe: el registrado o el que debe ser. */
  folio:    string | null
}

export async function porQueSinVale(carga: Captura[]): Promise<ValeSinLigar> {
  const c = carga.find((x) => letrasDeVale(x.vale_numero)) ?? carga.find((x) => numeroDeVale(x.vale_numero))
  if (!c) return { estado: 'no_registrado', folio: null }
  const series = await cargarSeries()
  const letras = letrasDeVale(c.vale_numero)
    ?? carga.map((x) => letrasPorLugar(x, series)).find(Boolean) ?? null
  const mismos = (await valesRepo.findAll(true)).filter((v) =>
    numeroDeVale(v.folio) === numeroDeVale(c.vale_numero) && (!letras || letrasDeVale(v.folio) === letras))
  if (mismos.filter((v) => v.estado === 'creado' || v.estado === 'perdido').length > 1) {
    return { estado: 'varios', folio: null }
  }
  // Sin letras no se sabe si el gastado es el suyo: no se le dice que lo es.
  const v = letras ? mismos.find((x) => x.estado === 'usado') ?? mismos.find((x) => x.estado === 'archivado') : undefined
  if (v) return { estado: v.estado === 'usado' ? 'usado' : 'archivado', folio: v.folio }
  return { estado: 'no_registrado', folio: letras ? `${letras}-${c.vale_numero!.replace(/\D/g, '')}` : null }
}

/**
 * Se acaba de registrar (o corregir) un vale: las capturas que lo esperaban se
 * ligan solas. Es lo que hace que la foto del lunes encuentre el vale que el
 * encargado registró el martes sin que nadie se acuerde de buscarla.
 *
 * Nunca hace fallar el alta del vale: si algo sale mal aquí, las capturas
 * siguen esperando y se pueden ligar corrigiendo el número.
 */
export async function alRegistrarVale(vale: ValeGasolina): Promise<void> {
  try {
    const esperando = await capturasRepo.findEsperandoVale()
    const libres = await valesLibres()
    const pendientes = await capturasRepo.findPendientes()
    for (const c of esperando) {
      // Solo las que podrían ser de este vale; `ligarCaptura` decide entre
      // todos los libres, por si el número también es de otro.
      if (corresponde(c, vale)) await ligarCaptura(c, libres, pendientes)
    }
  } catch (err) {
    console.error('[capturas] no se pudieron ligar al registrar el vale', vale.id, err)
  }
}

// ── Varios tanques, varias fotos ────────────────────────────────────────────
//
// Un trailer carga cada tanque aparte y la bomba imprime un ticket por tanque.
// Llegan en fotos separadas, y casi siempre solo una trae el vale. La foto del
// otro tanque se quedaría sin número para siempre; aquí se junta sola con la
// que sí lo trae, por lo que comparten los tickets de una misma carga.

/** Despachos de la misma bomba con a lo más esta distancia: tanques seguidos. */
const DESPACHOS_SEGUIDOS = 5
/** Minutos entre tickets de la misma carga cuando no hay despacho que comparar. */
const MINUTOS_MISMA_CARGA = 30

function minutos(hora: string | null): number | null {
  const m = hora?.match(/^(\d{2}):(\d{2})$/)
  return m ? Number(m[1]) * 60 + Number(m[2]) : null
}

function placas(p: string | null): string | null {
  const s = p?.toUpperCase().replace(/[^A-Z0-9]/g, '') ?? ''
  return s.length >= 5 ? s : null
}

// Letras y números que se confunden al escribir a mano o al leer una foto.
const CONFUSIONES: Record<string, string> = { S: '5', O: '0', Q: '0', D: '0', I: '1', L: '1', B: '8', Z: '2', G: '6' }

/**
 * ¿Pueden ser las mismas placas? Las del vale van escritas a mano y la S se lee
 * como 5 (en diciembre de 2026, "95AT9S" del ticket se leyó "95 AT 95" en el
 * vale y la foto del vale no se juntó con sus tickets). Se igualan las
 * confusiones típicas y se tolera un carácter distinto.
 */
function placasParecidas(a: string, b: string): boolean {
  const norm = (x: string) => [...x].map((ch) => CONFUSIONES[ch] ?? ch).join('')
  const na = norm(a), nb = norm(b)
  if (na === nb) return true
  if (na.length !== nb.length) return false
  let distintas = 0
  for (let i = 0; i < na.length; i++) if (na[i] !== nb[i]) distintas++
  return distintas <= 1
}

/** Minutos entre tickets de la misma carga (tanques de un trailer). */
const MINUTOS_TANQUES = 90
/** Km que pueden diferir entre el vale (escrito a mano) y el ticket de la misma carga. */
export const KM_TOLERANCIA_VALE = 50
/**
 * Minutos entre fotos del mismo chofer por WhatsApp que pueden ser una carga.
 * Corto a propósito: se cuenta por la hora en que LLEGÓ la foto, no por la del
 * ticket, y con 2 horas el ticket de una carga nueva se juntaba con el vale de
 * la anterior si esa seguía pendiente en la bandeja. Las fotos de una carga
 * llegan seguidas; los choferes no suelen mandar varias cargas de golpe.
 */
const MINUTOS_MISMO_CHOFER = 7

/** El mismo chofer por WhatsApp, con fotos mandadas casi juntas. */
export function mismoChofer(a: Captura, b: Captura): boolean {
  return a.origen === 'whatsapp' && b.origen === 'whatsapp' && !!a.telefono && a.telefono === b.telefono
    && Math.abs(new Date(a.creado_en).getTime() - new Date(b.creado_en).getTime()) <= MINUTOS_MISMO_CHOFER * 60_000
}

function diasEntre(desde: string, hasta: string): number {
  return Math.round((Date.parse(`${hasta}T00:00:00Z`) - Date.parse(`${desde}T00:00:00Z`)) / 86_400_000)
}

/**
 * ¿Dos tickets son tanques de la misma carga? Misma fecha y gasolinera, placas
 * que no se contradigan, a lo más MINUTOS_TANQUES de diferencia, y además algo
 * que los ate: el mismo chofer, las mismas placas, o despachos seguidos.
 *
 * Los despachos no tienen que ser seguidos: en Vázquez la secuencia es de toda
 * la estación, y entre el tanque 1 y el 2 de un trailer se meten otras cargas
 * (8471268 y 8471280, con 6 minutos de diferencia, en noviembre de 2026).
 */
function mismosTanques(a: Captura, b: Captura): boolean {
  // Dos vales distintos son dos cargas, por parecidos que sean los tickets.
  const va = numeroDeVale(a.vale_numero), vb = numeroDeVale(b.vale_numero)
  if (va && vb && va !== vb) return false
  const la = lecturaEfectiva(a), lb = lecturaEfectiva(b)
  if (!la.fecha || la.fecha !== lb.fecha) return false
  if (la.gasolinera_id == null || la.gasolinera_id !== lb.gasolinera_id) return false
  const pa = placas(la.placas), pb = placas(lb.placas)
  if (pa && pb && pa !== pb) return false
  const ma = minutos(la.hora), mb = minutos(lb.hora)
  if (ma != null && mb != null && Math.abs(ma - mb) > MINUTOS_TANQUES) return false
  // Dos km distintos son dos cargas (o dos unidades).
  if (la.kilometraje != null && lb.kilometraje != null
    && Math.abs(la.kilometraje - lb.kilometraje) > KM_TOLERANCIA_VALE) return false
  const da = Number(normalizarDespacho(la.despacho)), db = Number(normalizarDespacho(lb.despacho))
  return mismoChofer(a, b)
    || (!!pa && pa === pb)
    || (!!da && !!db && da !== db && Math.abs(da - db) <= DESPACHOS_SEGUIDOS)
    || (ma != null && mb != null && Math.abs(ma - mb) <= MINUTOS_MISMA_CARGA && !pa && !pb)
}

/** El km escrito en el vale y el del ticket son el mismo (a KM_TOLERANCIA_VALE). */
function mismoKm(ticket: Captura, vale: Captura): boolean {
  const kt = lecturaEfectiva(ticket).kilometraje, kv = lecturaEfectiva(vale).kilometraje
  return kt != null && kv != null && Math.abs(kt - kv) <= KM_TOLERANCIA_VALE
}

/**
 * ¿Este ticket es de la carga de esta foto del vale? La foto de solo el vale
 * no trae fecha de ticket ni gasolinera, así que se ata por quién la mandó, por
 * el km o por la unidad.
 *
 * LO LEÍDO NO VETA CUANDO HAY UNA PRUEBA FUERTE. Cada vez que una carga se
 * partió en la bandeja fue porque un dato leído dijo "no son la misma" y todo
 * lo demás coincidía (diciembre de 2026):
 *   - la placa escrita a mano en el vale se leyó "95AT95" por "95AT9S";
 *   - la fecha escrita a mano "01/12/26" se leyó 1 de noviembre;
 *   - el ticket de Vázquez trae las placas de la TARJETA de crédito
 *     (PA8165B), no las de la unidad que cargó (PD-8791-C en el vale), con el
 *     mismo km 75684 en ticket, vale y tablero.
 * Pruebas fuertes: el mismo chofer mandándolas juntas por WhatsApp, o el mismo
 * km en el vale y en el ticket. Con una, placas y fechas solo dejan un aviso
 * (`juntarTanques`). Sin ninguna (fotos sueltas desde la oficina), sí vetan.
 */
function deEsteVale(ticket: Captura, vale: Captura): boolean {
  const lt = lecturaEfectiva(ticket), lv = lecturaEfectiva(vale)
  const pt = placas(lt.placas), pv = placas(lv.vale_placas ?? null)
  const parecidas = !!pt && !!pv && placasParecidas(pt, pv)
  const fuerte = mismoChofer(ticket, vale) || mismoKm(ticket, vale)
  if (!fuerte) {
    if (pt && pv && !parecidas) return false
    if (fechaNoCuadra(ticket, vale)) return false
  }
  const mismaUnidad = lt.vehiculo_id != null && lt.vehiculo_id === lv.vehiculo_id
  return fuerte || mismaUnidad || parecidas
}

/** Las placas del ticket y las del vale no se parecen (para el aviso). */
function placasNoCuadran(ticket: Captura, vale: Captura): boolean {
  const pt = placas(lecturaEfectiva(ticket).placas), pv = placas(lecturaEfectiva(vale).vale_placas ?? null)
  return !!pt && !!pv && !placasParecidas(pt, pv)
}

/** El ticket es de antes del vale o de más de 3 días después (según la fecha escrita en el vale). */
function fechaNoCuadra(ticket: Captura, vale: Captura): boolean {
  const lt = lecturaEfectiva(ticket), lv = lecturaEfectiva(vale)
  if (!lt.fecha || !lv.vale_fecha) return false
  const d = diasEntre(lv.vale_fecha, lt.fecha)
  return d < 0 || d > 3
}

/**
 * ¿La foto `o`, que ya trae vale, es de la misma carga que el ticket suelto `c`?
 *
 * Con la foto de solo el vale, que el chofer las mande casi juntas ya no basta
 * si ese vale tiene sus tickets (tiene que ser otro tanque de esa carga) o si
 * es de otra gasolinera: un ticket nuevo tomaba el vale de la carga anterior.
 */
function mismaCarga(c: Captura, o: Captura, pendientes: Captura[], series: Series): boolean {
  if (o.lectura.contenido !== 'vale') return mismosTanques(c, o)
  if (!deEsteVale(c, o)) return false
  if (mismoKm(c, o)) return true
  const letras = letrasDeVale(o.vale_folio ?? o.vale_numero) ?? letrasPorLugar(o, series)
  const esperadas = letrasPorLugar(c, series)
  if (letras && esperadas && letras !== esperadas) return false
  const suyos = pendientes.filter((t) => t.id !== c.id && t.lectura.contenido !== 'vale'
    && (t.lectura.litros != null || t.lectura.importe != null)
    && numeroDeVale(t.vale_numero) === numeroDeVale(o.vale_numero))
  return !suyos.length || suyos.some((t) => mismosTanques(c, t))
}

/** Sus fotos aún se están leyendo: se junta al cerrar su tanda, no antes. */
const enTandaAbierta = (c: Captura, abiertas: ReadonlySet<string>) =>
  c.origen === 'whatsapp' && !!c.telefono && abiertas.has(c.telefono)

/**
 * Junta las fotos de ticket sin número de vale con la foto de su misma carga
 * que sí lo trae: otro tanque, o la foto del vale mandada aparte. Solo si
 * todas las candidatas apuntan al MISMO vale: si dos cargas distintas se
 * parecen, no se adivina y alguien escribe el número.
 */
export async function juntarTanques(): Promise<void> {
  await fusionarRepetidas()
  const [todas, abiertas, series] = await Promise.all([
    capturasRepo.findPendientes(), whatsappRepo.telefonosConTandaAbierta(), cargarSeries(),
  ])
  const pendientes = todas.filter((c) => !enTandaAbierta(c, abiertas))
  const sueltas = pendientes.filter((c) => c.vale_id == null && !numeroDeVale(c.vale_numero)
    && (c.lectura.litros != null || c.lectura.importe != null))
  const conVale = pendientes.filter((c) => numeroDeVale(c.vale_numero))
  for (const c of sueltas) {
    const hermanas = conVale.filter((o) => mismaCarga(c, o, pendientes, series))
    const numeros = new Set(hermanas.map((o) => numeroDeVale(o.vale_numero)))
    if (numeros.size !== 1) continue
    // Con la que trae el folio completo o el vale ya ligado, si la hay.
    const h = hermanas.find((o) => o.vale_id != null) ?? hermanas[0]
    const vales = new Set(hermanas.map((o) => o.vale_id))
    const valeId = vales.size === 1 ? h.vale_id : null
    const folio = h.vale_folio ?? h.vale_numero
    const avisos = [...c.lectura.avisos, h.lectura.contenido === 'vale'
      ? `Se juntó con la foto del vale ${folio} (mismo chofer o mismas placas).`
      : `Se juntó con otra foto de la misma carga (otro tanque) que trae el vale ${folio}.`]
    if (h.lectura.contenido === 'vale' && placasNoCuadran(c, h)) {
      avisos.push(`Las placas del ticket (${lecturaEfectiva(c).placas}) no son las del vale `
        + `(${h.lectura.vale_placas}). Vázquez y Servigaso imprimen las de la tarjeta de crédito, `
        + 'no las de la unidad que cargó: revisa la unidad al aprobar.')
    }
    if (h.lectura.contenido === 'vale' && fechaNoCuadra(c, h)) {
      avisos.push(`La fecha escrita en el vale ${folio} (${h.lectura.vale_fecha}) no cuadra con la del ticket `
        + `(${lecturaEfectiva(c).fecha}): puede ser la fecha mal leída o el vale equivocado. Revísalo.`)
    }
    const lectura = { ...c.lectura, avisos }
    await capturasRepo.heredarVale(c.id, h.vale_numero!, valeId, lectura)
  }
  await arrastrarTableros()
}

// ── Dos fotos del mismo ticket ──────────────────────────────────────────────
//
// El chofer manda el ticket solo y luego otra vez junto al vale (o lo manda
// dos veces). Las huellas difieren, así que no se ataja al subirla, y la
// tarjeta salía con "2 tickets" y la alerta roja de repetida. Con evidencia
// absoluta (mismo despacho en la misma gasolinera, mismos litros e importe)
// se deja una sola. Con menos que eso queda la alerta y decide una persona.

const milesimas = (x: number) => Math.round(x * 1000)
const centavos = (x: number) => Math.round(x * 100)

/** ¿Son, sin duda, el mismo ticket? */
function mismoTicket(a: Captura, b: Captura): boolean {
  const la = lecturaEfectiva(a), lb = lecturaEfectiva(b)
  const d = normalizarDespacho(la.despacho)
  if (!d || d !== normalizarDespacho(lb.despacho)) return false
  if (la.gasolinera_id == null || la.gasolinera_id !== lb.gasolinera_id) return false
  if (la.litros == null || lb.litros == null || milesimas(la.litros) !== milesimas(lb.litros)) return false
  if (la.importe == null || lb.importe == null || centavos(la.importe) !== centavos(lb.importe)) return false
  if (la.fecha && lb.fecha && la.fecha !== lb.fecha) return false
  // Ligadas a vales distintos: algo está mal leído; que lo vea una persona.
  const va = numeroDeVale(a.vale_numero), vb = numeroDeVale(b.vale_numero)
  return !va || !vb || va === vb
}

/**
 * Deja una sola captura por ticket. Se queda la que trae el vale en la foto
 * ("ambos": es mejor evidencia) y, si no, la más vieja. El orden no depende de
 * datos que cambien, así que dos instancias a la vez eligen la misma y nunca
 * se descartan las dos. A la que queda se le pasa lo que solo traía la otra
 * (km, vale) y los tableros atados a la otra se mueven a ella.
 */
export async function fusionarRepetidas(): Promise<void> {
  const pendientes = await capturasRepo.findPendientes()
  const tickets = pendientes
    .filter((c) => { const l = lecturaEfectiva(c); return l.litros != null && l.importe != null })
    .sort((a, b) => Number(b.lectura.contenido === 'ambos') - Number(a.lectura.contenido === 'ambos') || a.id - b.id)
  const fuera = new Set<number>()
  for (const queda of tickets) {
    if (fuera.has(queda.id)) continue
    for (const otra of tickets) {
      if (otra === queda || fuera.has(otra.id) || !mismoTicket(queda, otra)) continue
      fuera.add(otra.id)
      await fusionar(queda.id, otra, pendientes)
    }
  }
}

/**
 * Las mismas capturas, con cada ticket descartado por repetido cambiado por el
 * que se quedó en su lugar (`fusionarRepetidas`). Sin esto, al chofer que manda
 * otra foto del mismo ticket se le pedía "la foto del ticket".
 */
export async function vigentes(ids: number[]): Promise<number[]> {
  const capturas = await capturasRepo.findByIds(ids)
  const repetidas = capturas.filter((c) => c.estado === 'descartada')
  if (!repetidas.length) return ids
  const pendientes = await capturasRepo.findPendientes()
  const queda = new Map(repetidas.map((c) => [c.id, pendientes.find((p) => mismoTicket(p, c))?.id ?? c.id]))
  return [...new Set(ids.map((id) => queda.get(id) ?? id))]
}

async function fusionar(quedaId: number, otra: Captura, pendientes: Captura[]): Promise<void> {
  // El tablero de la otra foto es el km de este mismo ticket. Se mueve ANTES
  // de descartarla: `arrastrarTableros` descarta los que se quedan sin ticket.
  for (const t of pendientes) {
    if (t.lectura.contenido === 'tablero' && t.lectura.junto_a === otra.id) {
      await capturasRepo.actualizarLectura(t.id, { ...t.lectura, junto_a: quedaId })
    }
  }
  // Solo quien la descarta completa la fusión: si otra instancia ya lo hizo,
  // no se repiten la corrección ni el aviso.
  if (!await capturasRepo.descartar(otra.id,
    `Otra foto del mismo ticket (captura ${quedaId}): mismo despacho, litros e importe`, 'sistema')) return
  const queda = await capturasRepo.findById(quedaId)
  if (!queda || queda.estado !== 'pendiente') return
  const kmOtra = lecturaEfectiva(otra).kilometraje
  if (lecturaEfectiva(queda).kilometraje == null && kmOtra != null) {
    await capturasRepo.guardarCorreccion(queda.id, { ...(queda.correccion ?? {}), kilometraje: kmOtra })
  }
  const lectura = { ...queda.lectura, avisos: [...queda.lectura.avisos,
    `Llegó otra foto de este mismo ticket (captura ${otra.id}: mismo despacho, litros e importe); se dejó solo esta.`] }
  if (!queda.vale_numero && otra.vale_numero) {
    await capturasRepo.heredarVale(queda.id, otra.vale_numero, otra.vale_id, lectura)
  } else {
    await capturasRepo.actualizarLectura(queda.id, lectura)
  }
}

// ── El tablero con su ticket ────────────────────────────────────────────────
//
// Muchos tickets traen el km en 0 y el chofer manda aparte la foto del tablero
// (o escribe el km), antes o después del ticket. Las dos quedan en la bandeja
// y se juntan aquí, en la base: no en memoria, porque la API corre en varias
// instancias y el ticket puede caer en otra.

/** Qué tan lejos en el tiempo pueden estar el tablero y su ticket. */
export const HORAS_TABLERO = 2

function horas(a: string | Date, b: string | Date): number {
  return Math.abs(new Date(a).getTime() - new Date(b).getTime()) / 3_600_000
}

/**
 * Junta los tableros sueltos de este teléfono con su ticket: el más cercano en
 * el tiempo, dentro de HORAS_TABLERO, QUE NO TRAIGA KM. Esa condición es la que
 * evita que el km le caiga a la carga anterior del chofer, que ya tiene el
 * suyo; si el ticket nuevo todavía no llega, el tablero espera.
 *
 * Al juntarse, el km pasa al ticket como corrección (quien aprueba ve de dónde
 * salió) y el tablero entra al grupo de su vale, con su foto como evidencia.
 * Si el ticket aún no tiene vale, el tablero ya sirvió y se descarta.
 */
export async function juntarTableros(telefono: string): Promise<void> {
  const mias = (await capturasRepo.findPendientes())
    .filter((c) => c.origen === 'whatsapp' && c.telefono === telefono)
  const tableros = mias.filter((c) => c.lectura.contenido === 'tablero'
    && lecturaEfectiva(c).kilometraje != null && c.vale_id == null && !c.vale_numero
    && c.lectura.junto_a == null)
  const sinKm = mias.filter((c) => {
    const l = lecturaEfectiva(c)
    return (l.litros != null || l.importe != null) && l.kilometraje == null
  })
  const usados = new Set<number>()
  for (const t of tableros) {
    // "siguiente km …": solo un ticket que haya llegado después.
    const leToca = (k: Captura) => (!t.lectura.para_siguiente || k.id > t.id)
      && horas(k.creado_en, t.creado_en) <= HORAS_TABLERO
    // El que llegó con varias cargas no se reparte por cercanía: solo va con un
    // ticket que traiga su mismo km.
    const ticket = t.lectura.sin_adivinar ? undefined : sinKm
      .filter((k) => !usados.has(k.id) && leToca(k))
      .sort((a, b) => horas(a.creado_en, t.creado_en) - horas(b.creado_en, t.creado_en))[0]
    if (!ticket) {
      // Ningún ticket le falta km, pero uno reciente del chofer trae el MISMO
      // km: es el tablero de esa carga, mandado otra vez o aparte. Se queda
      // con ella como evidencia en vez de quedarse suelto en la bandeja.
      const km = Math.round(lecturaEfectiva(t).kilometraje!)
      const igual = mias
        .filter((k) => {
          const l = lecturaEfectiva(k)
          return (l.litros != null || l.importe != null) && l.kilometraje != null
            && Math.round(l.kilometraje) === km && leToca(k)
        })
        .sort((a, b) => horas(a.creado_en, t.creado_en) - horas(b.creado_en, t.creado_en))[0]
      if (igual) await atarTablero(t, igual, 'Tablero con el mismo km que este ticket.')
      continue
    }
    usados.add(ticket.id)
    const km = lecturaEfectiva(t).kilometraje!
    // Los otros tanques de la misma carga llevan el mismo km: los del mismo
    // vale, o los que `mismosTanques` reconoce aunque aún no tengan vale.
    const deLaCarga = sinKm.filter((k) => k.id === ticket.id
      || (!!ticket.vale_numero && numeroDeVale(k.vale_numero) === numeroDeVale(ticket.vale_numero))
      || mismosTanques(k, ticket))
    for (const k of deLaCarga) {
      usados.add(k.id)
      await capturasRepo.guardarCorreccion(k.id, { ...(k.correccion ?? {}), kilometraje: km })
    }
    // La foto del tablero se queda con su ticket: entra a su grupo ya, o en
    // cuanto el ticket tenga vale (`arrastrarTableros`).
    await atarTablero(t, ticket, `Km ${km.toLocaleString('es-MX')} puesto al ticket de esta carga.`)
  }

  // Un tanque que llegó DESPUÉS de que el tablero ya se le puso a otro tanque
  // de la misma carga: hereda ese km. Sin esto, el tablero ya atado no se
  // vuelve a revisar y el segundo tanque se queda sin km.
  const atados = mias.filter((c) => c.lectura.contenido === 'tablero' && c.lectura.junto_a != null)
  for (const k of sinKm) {
    if (usados.has(k.id)) continue
    const t = atados.find((a) => {
      const dueno = mias.find((c) => c.id === a.lectura.junto_a)
      return dueno && dueno.id !== k.id && (mismosTanques(k, dueno)
        || (!!dueno.vale_numero && numeroDeVale(dueno.vale_numero) === numeroDeVale(k.vale_numero)))
    })
    const km = t ? lecturaEfectiva(t).kilometraje : null
    if (km != null) {
      usados.add(k.id)
      await capturasRepo.guardarCorreccion(k.id, { ...(k.correccion ?? {}), kilometraje: km })
    }
  }
  await arrastrarTableros()
}

/**
 * Ata un tablero a su ticket: si el ticket ya tiene vale, entra al grupo de
 * ese vale; si no, se anota a qué ticket pertenece y entra en cuanto lo tenga.
 * Así la foto del km se ve junto a los tickets al revisar, como evidencia.
 */
export async function atarTablero(tablero: Captura, ticket: Captura, aviso: string): Promise<void> {
  const lectura = { ...tablero.lectura, junto_a: ticket.id, avisos: [...tablero.lectura.avisos, aviso] }
  if (ticket.vale_numero) {
    await capturasRepo.heredarVale(tablero.id, ticket.vale_numero, ticket.vale_id, lectura)
  } else {
    await capturasRepo.actualizarLectura(tablero.id, lectura)
  }
}

/**
 * Los tableros atados a un ticket que todavía no tenía vale: si su ticket ya
 * lo tiene, entran a su grupo. Si el ticket se resolvió sin ellos (aprobado o
 * descartado aparte), ya no tienen a dónde ir y se descartan.
 */
export async function arrastrarTableros(): Promise<void> {
  const pendientes = await capturasRepo.findPendientes()
  const porId = new Map(pendientes.map((c) => [c.id, c]))
  for (const t of pendientes) {
    const dueno = t.lectura.junto_a
    if (t.lectura.contenido !== 'tablero' || dueno == null || t.vale_numero) continue
    const ticket = porId.get(dueno)
    if (!ticket) {
      await capturasRepo.descartar(t.id, `Su ticket (captura ${dueno}) ya se resolvió`, 'sistema')
    } else if (ticket.vale_numero) {
      await capturasRepo.heredarVale(t.id, ticket.vale_numero, ticket.vale_id, t.lectura)
    }
  }
  await ligarEsperando()
}

/**
 * Las que ya tienen número pero no vale, otra vez contra los vales libres.
 *
 * Heredar el número (otro tanque, la foto del vale, el tablero) copia también
 * el `vale_id` de la otra foto, pero las fotos de una tanda se leen a la vez:
 * si la del vale se guardó y aún no se ligaba, el ticket hereda "0112" sin
 * vale y nada lo volvía a buscar. En la bandeja quedaba partido: el vale solo
 * en "Listas para revisar" y su ticket en "Esperando vale" (diciembre de 2026,
 * TN-0112).
 */
export async function ligarEsperando(): Promise<void> {
  const abiertas = await whatsappRepo.telefonosConTandaAbierta()
  const esperando = (await capturasRepo.findEsperandoVale()).filter((c) => !enTandaAbierta(c, abiertas))
  if (!esperando.length) return
  const pendientes = await capturasRepo.findPendientes()
  const libres = await valesLibres()
  for (const c of esperando) {
    // Primero el vale de sus hermanas: mismo número y mismo chofer, ya
    // ligadas. Así "0112" sin letras no se queda esperando si otra sucursal
    // también tiene un vale 0112.
    const hermanas = new Set(pendientes
      .filter((o) => o.vale_id != null && o.id !== c.id && mismoChofer(c, o)
        && numeroDeVale(o.vale_numero) === numeroDeVale(c.vale_numero))
      .map((o) => o.vale_id!))
    const vale = hermanas.size === 1 ? libres.find((v) => v.id === [...hermanas][0]) : undefined
    if (vale && corresponde(c, vale)) await capturasRepo.ligarVale(c.id, vale.id)
    else await ligarCaptura(c, libres, pendientes)
  }
}

/** Horas que pueden pasar entre la foto del vale y la de su ticket, mandadas aparte. */
const HORAS_VALE_PEDIDO = 48

/**
 * La foto del vale que el bot pidió, mandada después y sola. Puede tardar más
 * que los minutos de `mismoChofer`; se junta si el chofer tiene UNA sola carga
 * sin vale y nada la contradice (gasolinera, fecha). Con dos, no se adivina.
 *
 * También al revés: mandó el vale al recibirlo y el ticket hasta que cargó.
 */
export async function juntarValePedido(telefono: string, ids: number[]): Promise<void> {
  const mias = (await capturasRepo.findPendientes()).filter((c) => c.origen === 'whatsapp' && c.telefono === telefono)
  const deTicket = (c: Captura) => { const l = lecturaEfectiva(c); return l.litros != null || l.importe != null }
  const nuevas = mias.filter((c) => ids.includes(c.id))
  const alReves = nuevas.some(deTicket)
  const vale = alReves
    ? valePrevio(mias, nuevas, deTicket)
    : nuevas.find((c) => c.lectura.contenido === 'vale' && numeroDeVale(c.vale_numero))
  if (!vale) return
  const n = numeroDeVale(vale.vale_numero)
  if (nuevas.some((c) => numeroDeVale(c.vale_numero) && numeroDeVale(c.vale_numero) !== n)) return
  if (mias.some((c) => deTicket(c) && numeroDeVale(c.vale_numero) === n)) return

  const sinVale = mias.filter((c) => deTicket(c) && !c.vale_numero && c.vale_id == null
    && horas(c.creado_en, vale.creado_en) <= HORAS_VALE_PEDIDO)
  if (!sinVale.length || !sinVale.every((c) => c === sinVale[0] || mismosTanques(c, sinVale[0]))) return
  const series = await cargarSeries()
  const letras = letrasDeVale(vale.vale_folio ?? vale.vale_numero) ?? letrasPorLugar(vale, series)
  for (const c of sinVale) {
    const esperadas = letrasPorLugar(c, series)
    if ((letras && esperadas && letras !== esperadas) || fechaNoCuadra(c, vale)) return
    if (alReves && kmNoCuadra(c, vale)) return
  }
  for (const c of sinVale) {
    const folio = vale.vale_folio ?? vale.vale_numero
    const avisos = [...c.lectura.avisos, alReves
      ? `El chofer había mandado antes la foto del vale ${folio}; era su único vale sin ticket.`
      : `El chofer mandó después la foto del vale ${folio}; era su única carga sin vale.`]
    if (placasNoCuadran(c, vale)) {
      avisos.push(`Las placas del ticket (${lecturaEfectiva(c).placas}) no son las del vale `
        + `(${vale.lectura.vale_placas}). Revisa la unidad al aprobar.`)
    }
    await capturasRepo.heredarVale(c.id, vale.vale_numero!, vale.vale_id, { ...c.lectura, avisos })
  }
  await arrastrarTableros()
}

/**
 * El vale que el chofer mandó antes que estos tickets: el único suyo que sigue
 * sin ticket y sin gastar. Null si hay más de uno, o si los tickets ya traen número.
 */
function valePrevio(mias: Captura[], nuevas: Captura[], deTicket: (c: Captura) => boolean): Captura | null {
  if (nuevas.some((c) => numeroDeVale(c.vale_numero))) return null
  const conTicket = new Set(mias.filter(deTicket).map((c) => numeroDeVale(c.vale_numero)))
  const libres = mias.filter((c) => c.lectura.contenido === 'vale' && numeroDeVale(c.vale_numero)
    && !c.vale_usado && !conTicket.has(numeroDeVale(c.vale_numero)))
  const distintos = new Set(libres.map((c) => numeroDeVale(c.vale_numero)))
  const ligados = new Set(libres.map((c) => c.vale_id).filter((v) => v != null))
  if (distintos.size !== 1 || ligados.size > 1) return null
  return libres.find((c) => c.vale_id != null) ?? libres[0]
}

/** El km escrito en el vale y el del ticket se contradicen: son dos cargas. */
function kmNoCuadra(ticket: Captura, vale: Captura): boolean {
  const kt = lecturaEfectiva(ticket).kilometraje, kv = lecturaEfectiva(vale).kilometraje
  return kt != null && kv != null && Math.abs(kt - kv) > KM_TOLERANCIA_VALE
}

// ── La tanda de WhatsApp ────────────────────────────────────────────────────

/**
 * Las fotos que el chofer mandó juntas (una tanda del bot) son la misma
 * carga: es la prueba más fuerte que hay, más que cualquier dato leído. Si la
 * tanda trae UN solo número de vale, sus tickets y tableros sin número lo
 * toman. Placas o fecha que no cuadren solo dejan aviso, como con el mismo
 * chofer en `deEsteVale`.
 *
 * Corre cuando la tanda ya se reclamó: todas sus fotos están guardadas, así
 * que no depende del orden en que terminó de leerse cada una. Con dos números
 * en la tanda (dos cargas mandadas seguidas) no se adivina: quedan las reglas
 * de `juntarTanques`.
 */
export async function juntarTanda(ids: number[]): Promise<void> {
  await fusionarRepetidas()
  const tanda = (await capturasRepo.findByIds(ids)).filter((c) => c.estado === 'pendiente')
  const conNumero = tanda.filter((c) => numeroDeVale(c.vale_numero))
  const numeros = new Set(conNumero.map((c) => numeroDeVale(c.vale_numero)))
  if (numeros.size === 1) {
    // La foto del vale manda: su folio trae las letras.
    const h = conNumero.find((c) => c.vale_id != null)
      ?? conNumero.find((c) => c.lectura.contenido === 'vale') ?? conNumero[0]
    const vales = new Set(conNumero.map((c) => c.vale_id).filter((v) => v != null))
    const valeId = vales.size === 1 ? [...vales][0] : null
    const folio = h.vale_folio ?? h.vale_numero
    const enTanda = new Set(tanda.map((c) => c.id))
    for (const c of tanda) {
      if (c.vale_numero || c.vale_id != null) continue
      const l = lecturaEfectiva(c)
      const esTicket = l.litros != null || l.importe != null
      // Un tablero atado a un ticket de OTRA tanda va con ese ticket.
      const esTablero = c.lectura.contenido === 'tablero'
        && (c.lectura.junto_a == null || enTanda.has(c.lectura.junto_a))
      // Otra foto del vale donde el folio no se ve (tapado, cortado): sin
      // número se quedaba sola en "Esperando vale" aunque su carga se
      // registrara bien. Con el grupo, se aprueba junto con su recarga.
      const esValeSinFolio = c.lectura.contenido === 'vale'
      if (!esTicket && !esTablero && !esValeSinFolio) continue
      const avisos = [...c.lectura.avisos, esValeSinFolio
        ? `Folio no visible en esta foto del vale; llegó por WhatsApp en la misma tanda que el vale ${folio}.`
        : `Llegó por WhatsApp en la misma tanda que el vale ${folio}.`]
      if (esTicket && h.lectura.contenido === 'vale') {
        if (placasNoCuadran(c, h)) {
          avisos.push(`Las placas del ticket (${l.placas}) no son las del vale (${h.lectura.vale_placas}): `
            + 'puede ser la placa mal leída o la de la tarjeta de crédito. Revisa la unidad al aprobar.')
        }
        if (fechaNoCuadra(c, h)) {
          avisos.push(`La fecha escrita en el vale (${h.lectura.vale_fecha}) no cuadra con la del ticket `
            + `(${l.fecha}): puede ser la fecha mal leída o el vale equivocado. Revísalo.`)
        }
      }
      await capturasRepo.heredarVale(c.id, h.vale_numero!, valeId, { ...c.lectura, avisos })
    }
  }
  await arrastrarTableros()
}
