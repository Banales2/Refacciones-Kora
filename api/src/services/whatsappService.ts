import { createHash, createHmac, timingSafeEqual } from 'crypto'
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod'
import { z } from 'zod'
import * as capturasService from './capturasService'
import * as capturasRepo from '../repositories/capturasRepo'
import * as whatsappRepo from '../repositories/whatsappRepo'
import { letrasDeVale, numeroDeVale } from '../shared/vales'
import {
  atarTablero, fusionarRepetidas, juntarTableros, juntarTanda, juntarTanques, juntarValePedido, porQueSinVale, vigentes, KM_TOLERANCIA_VALE,
} from './capturasLigado'
import { cargaDe, esTicket, fotoDelVale, repartir } from './capturasCarga'
import type { ValeSinLigar } from './capturasLigado'
import type { Captura, CorreccionCaptura } from '../repositories/capturasRepo'
import * as conductoresService from './conductoresService'
import { anthropic, modelo, MEDIA_TYPES, type MediaType } from './lecturaTicketService'
import { lecturaEfectiva } from './capturasAlertas'
import { telefonoMx } from '../shared/telefono'
import { ConflictError, ValidationError, AppError } from '../shared/errors'
import { FotoDeTablero } from './capturasService'
import { FotoNoUtil } from './lecturaTicketService'
import { fechaMexico } from '../shared/fechaMexico'
import { KM_MAX } from '../schemas/common'

/**
 * Bot de WhatsApp de choferes (WhatsApp Business Platform de Meta).
 *
 * Meta manda cada mensaje al webhook (`functions/whatsapp-webhook.ts`). Aquí:
 *
 * - FOTO: se baja de Meta, se lee y entra a la bandeja de capturas a nombre del
 *   chofer del teléfono —la misma bandeja de la oficina, con la misma revisión—.
 *   Se le contesta lo leído para que lo confirme de un vistazo.
 * - TEXTO: es una corrección de la última foto ("el km es 205830"), que se
 *   guarda aparte de lo leído (`capturasService.corregir`). Corregir es
 *   opcional: si no escribe nada, se aprueba lo leído.
 *
 * Solo atiende teléfonos de choferes dados de alta (migración 085): un
 * desconocido no puede meter fotos a la bandeja.
 *
 * Variables de la Static Web App:
 *   WHATSAPP_TOKEN            token del usuario del sistema (o el temporal, para probar)
 *   WHATSAPP_PHONE_NUMBER_ID  el "Phone Number ID" del número del bot
 *   WHATSAPP_APP_SECRET       la clave secreta de la app: valida que el mensaje venga de Meta
 *   WHATSAPP_VERIFY_TOKEN     palabra que tú inventas; Meta la repite al dar de alta el webhook
 *   WHATSAPP_GRAPH_VERSION    opcional; la versión de la Graph API que muestra la app (ej. v23.0)
 */

const env = (k: string) => process.env[k]?.trim() || ''
const graph = () => `https://graph.facebook.com/${env('WHATSAPP_GRAPH_VERSION') || 'v23.0'}`

// ── Bitácora para diagnosticar ──────────────────────────────────────────────
//
// Lo que pasó con los últimos avisos, para la página de diagnóstico del admin.
// Sin esto, un bot que no contesta no dice por qué: Meta no avisa si la firma
// no coincide, ni el chofer ve el error de un token vencido. En memoria y
// corta a propósito: es para revisar la configuración, no un historial.
export interface EventoWa { fecha: string; tipo: string; detalle: string }
const bitacora: EventoWa[] = []
export function anotar(tipo: string, detalle: string): void {
  bitacora.unshift({ fecha: new Date().toISOString(), tipo, detalle: detalle.slice(0, 500) })
  if (bitacora.length > 40) bitacora.length = 40
  // También a la base: la memoria es de una sola instancia, y el diagnóstico
  // casi nunca cae en la que atendió el mensaje.
  void whatsappRepo.anotarEvento(tipo, detalle)
}
export function eventos(): EventoWa[] {
  return [...bitacora]
}

/** Las últimas 4 cifras de un teléfono: lo justo para reconocerlo en la bitácora. */
const finDe = (tel: string) => `…${tel.slice(-4)}`

// ── Webhook: verificación y firma ───────────────────────────────────────────

/** El alta del webhook en Meta: contesta el reto si la palabra coincide. */
export function verificarSuscripcion(modo: string | null, token: string | null, reto: string | null): string | null {
  const esperado = env('WHATSAPP_VERIFY_TOKEN')
  if (!esperado || modo !== 'subscribe' || token !== esperado || !reto) return null
  return reto
}

/**
 * ¿El cuerpo lo firmó Meta? `X-Hub-Signature-256: sha256=<HMAC del cuerpo
 * crudo con la clave secreta de la app>`. Sin clave configurada no se acepta
 * nada: el webhook no pide sesión y esta firma es lo único que lo protege.
 */
export function firmaValida(cuerpo: string, firma: string | null): boolean {
  const secreto = env('WHATSAPP_APP_SECRET')
  if (!secreto || !firma?.startsWith('sha256=')) return false
  const esperada = createHmac('sha256', secreto).update(cuerpo, 'utf8').digest('hex')
  const a = Buffer.from(firma.slice(7), 'hex')
  const b = Buffer.from(esperada, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

// ── Hablar con Meta ─────────────────────────────────────────────────────────

async function graphFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const token = env('WHATSAPP_TOKEN')
  if (!token) throw new AppError('Falta WHATSAPP_TOKEN', 503, 'WHATSAPP_NO_CONFIGURADO')
  return fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } })
}

/** Intentos de mandar una respuesta, y cuánto se espera a Meta en cada uno. */
const INTENTOS_ENVIO = 2
const ESPERA_ENVIO_MS = 6000

/**
 * Manda un texto. En México, WhatsApp entrega el número como "521…" pero
 * contestarle a ese falla: se le contesta a "52" + los 10 dígitos.
 *
 * No lanza. Si Meta falla de su lado (red, 429 o 5xx) se intenta otra vez: la
 * tanda ya se dio por contestada y nadie más le va a responder al chofer. Un
 * 4xx (token vencido, número mal) daría lo mismo y no se repite.
 */
export async function enviarTexto(telefono10: string, texto: string): Promise<void> {
  for (let intento = 1; intento <= INTENTOS_ENVIO; intento++) {
    let error: string
    let reintentable = true
    try {
      const r = await graphFetch(`${graph()}/${env('WHATSAPP_PHONE_NUMBER_ID')}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp', to: `52${telefono10}`,
          type: 'text', text: { body: texto.slice(0, 4000) },
        }),
        signal: AbortSignal.timeout(ESPERA_ENVIO_MS),
      })
      if (r.ok) {
        anotar('respuesta', `Contestado a ${finDe(telefono10)}`)
        return
      }
      error = `HTTP ${r.status} ${await r.text().catch(() => '')}`
      reintentable = r.status === 429 || r.status >= 500
    } catch (err) {
      error = (err as Error)?.message ?? String(err)
      reintentable = !(err instanceof AppError)
    }
    console.error('[whatsapp] no se pudo enviar', error)
    anotar('envio_fallido', `A ${finDe(telefono10)} (intento ${intento}): ${error}`)
    if (!reintentable) return
    if (intento < INTENTOS_ENVIO) await new Promise((res) => setTimeout(res, 1500))
  }
}

/** Baja una foto de Meta: primero su URL (vive unos minutos), luego los bytes. */
async function bajarMedio(mediaId: string): Promise<{ base64: string; tipo: string }> {
  const info = await graphFetch(`${graph()}/${mediaId}`)
  if (!info.ok) throw new Error(`media ${mediaId}: ${info.status}`)
  const { url, mime_type } = await info.json() as { url: string; mime_type: string }
  const archivo = await graphFetch(url)
  if (!archivo.ok) throw new Error(`descarga ${mediaId}: ${archivo.status}`)
  return { base64: Buffer.from(await archivo.arrayBuffer()).toString('base64'), tipo: mime_type.split(';')[0] }
}

// ── Mensajes ────────────────────────────────────────────────────────────────

interface MensajeWa {
  id: string
  from: string
  type: string
  /** Cuándo lo mandó el chofer, en segundos. */
  timestamp?: string
  text?: { body: string }
  image?: { id: string; mime_type?: string; caption?: string }
  document?: { id: string; mime_type?: string; caption?: string }
  /** El chofer editó un mensaje: el texto nuevo, completo. */
  edit?: { message?: { text?: { body?: string }; image?: { caption?: string }; document?: { caption?: string } } }
  /** En los `unsupported`: qué tipo de mensaje era, si Meta lo dice. */
  unsupported?: { type?: string }
  /** En los `unsupported`: por qué Meta no lo dejó pasar. */
  errors?: { code?: number; title?: string; message?: string; error_data?: { details?: string } }[]
}

// Los que ya se atendieron, para no ir a la base por un reintento. Se anotan al
// TERMINAR: el que falló o quedó a medias tiene que poder volver a entrar. Quien
// decide de verdad es la base (`whatsappRepo.anotarLlegada`).
const atendidos = new Set<string>()
function marcarAtendido(id: string): void {
  atendidos.add(id)
  if (atendidos.size > 2000) atendidos.delete(atendidos.values().next().value as string)
}

/**
 * El mensaje todavía no está a salvo (la base falló, o la foto sigue a medias):
 * hay que pedirle a Meta que lo mande otra vez. Cualquier otro error no se
 * reintenta: el mensaje ya quedó anotado y repetirlo daría lo mismo.
 */
class NoAsegurado extends Error {}

async function asegurar<T>(que: string, paso: () => Promise<T>): Promise<T> {
  try {
    return await paso()
  } catch (err) {
    throw new NoAsegurado(`${que}: ${(err as Error)?.message ?? err}`)
  }
}

/**
 * Horas en que se retoma una foto a medias. Meta reintenta por días; una que
 * siempre tumba la función no debe leerse (y pagarse) una y otra vez.
 */
const HORAS_REINTENTO = 24

/**
 * Todo lo que trae un aviso del webhook. No lanza. Devuelve false si algún
 * mensaje no quedó asegurado y Meta debe reintentar el aviso; los que sí
 * quedaron se reconocen y no se atienden dos veces.
 */
export async function procesarAviso(cuerpo: unknown): Promise<boolean> {
  let asegurado = true
  const entradas = (cuerpo as { entry?: { changes?: { value?: { messages?: MensajeWa[] } }[] }[] })?.entry ?? []
  for (const e of entradas) {
    for (const c of e.changes ?? []) {
      // Los avisos de "entregado" o "leído" no traen `messages`: se ignoran.
      // Los "no soportados" al final: si vienen junto con las fotos de un
      // álbum, las fotos ya quedaron anotadas cuando se revisa el aviso.
      const mensajes = [...(c.value?.messages ?? [])]
        .sort((a, b) => Number(a.type === 'unsupported') - Number(b.type === 'unsupported'))
      // A la vez y no una tras otra: cada foto espera su tanda (unos segundos)
      // antes de contestar, y en fila se sumarían las esperas.
      await Promise.all(mensajes.filter((m) => !atendidos.has(m.id)).map(async (m) => {
        anotar('mensaje', `De ${finDe(m.from)}: ${m.type}`)
        try {
          await atenderMensaje(m)
          marcarAtendido(m.id)
        } catch (err) {
          if (err instanceof NoAsegurado) asegurado = false
          else marcarAtendido(m.id)
          console.error('[whatsapp] error al atender', m.id, err)
          anotar('error', `Al atender ${m.type} de ${finDe(m.from)}: ${(err as Error)?.message ?? err}`)
        }
      }))
    }
  }
  return asegurado
}

// ── Kilometraje que llega aparte ────────────────────────────────────────────
//
// Muchos tickets traen el km en 0 (el despachador no lo tecleó) y el chofer lo
// manda aparte: la foto del tablero o un texto, antes o después del ticket.
// Los dos quedan en la BASE como captura de tablero y se juntan con su ticket
// (`capturasLigado.juntarTableros`): el km va al ticket de ese chofer que no lo
// traiga, llegue antes o después. Antes vivía en memoria y se perdía: la API
// corre en varias instancias y se reinicia.

/**
 * Un km escrito cuando la carga ya tenía el suyo: hasta estas horas después de
 * la última foto es una corrección. Más tarde puede ser ya el de la siguiente
 * carga, salvo que diga que corrige.
 */
const HORAS_KM_CORRIGE = 6
const DICE_CORREGIR = /\b(corrig|correg|correc|era\b|eran\b|estaba|equivoc|mal\b|cambi|no es\b|no son\b)/i
/** "siguiente km 99111": es de la carga que todavía no manda. */
const DICE_SIGUIENTE = /\b(siguiente|pr[oó]xim)/i

/** La carga de la que habla el chofer cuando escribe: su última foto y las que van con ella. */
interface CargaChofer { ultima: Captura; fotos: Captura[] }

async function cargaDelChofer(tel: string): Promise<CargaChofer | null> {
  const ultima = await capturasRepo.findUltimaDeTelefono(tel)
  return ultima && cargaAlrededor(tel, ultima)
}

async function cargaAlrededor(tel: string, ultima: Captura): Promise<CargaChofer> {
  const [pendientes, tanda] = await Promise.all([
    capturasRepo.findPendientes(), whatsappRepo.capturasDeSuTanda(tel, ultima.id),
  ])
  return { ultima, fotos: cargaDe(ultima, pendientes, new Set(tanda)) }
}

const sinKm = (c: Captura) => lecturaEfectiva(c).kilometraje == null

/** Guarda un km suelto y lo junta con su ticket. Devuelve la respuesta. */
async function aplicarKmSuelto(tel: string, km: number, paraSiguiente = false): Promise<string> {
  const c = await capturasService.crearKmSuelto(tel, null, km, paraSiguiente)
  const ahora = await capturasRepo.findById(c.id)
  const esperando = ahora?.estado === 'pendiente' && !ahora.vale_numero && ahora.lectura.junto_a == null
  return esperando
    ? `Anotado ✏️ km ${nKm(km)}. Se lo pongo al ticket que me mandes.`
    : `Anotado ✏️ km ${nKm(km)} para tu ticket.`
}

/**
 * Un km del chofer, para la carga de su última foto o para un ticket que
 * todavía no llega:
 *   - Si a algún ticket de la carga le falta, es la respuesta al "Falta: el
 *     km". Va a todos sus tickets, aunque sea al día siguiente.
 *   - Si ya lo tenían, `corrige` dice si es una corrección. Si no, es el km del
 *     siguiente ticket: se guarda suelto y se le dice cómo corregir el otro.
 *   - Sin ticket en la carga, suelto.
 */
async function aplicarKm(tel: string, km: number, carga: CargaChofer | null, corrige: boolean): Promise<string> {
  const tickets = carga?.fotos.filter(esTicket) ?? []
  if (!carga || !tickets.length) return aplicarKmSuelto(tel, km)
  if (!corrige && !tickets.some(sinKm)) {
    return `${await aplicarKmSuelto(tel, km)}\n`
      + `Si era para corregir tu carga${describir(carga)}, contéstame "corregir km ${km}".`
  }
  return corregirCarga(tel, carga, { kilometraje: Math.round(km * 10) / 10 })
}

/** " del 2026-12-22 (vale SV-0020)": para que sepa de qué carga se habla. */
function describir({ fotos }: CargaChofer): string {
  const fecha = fotos.filter(esTicket).map((c) => lecturaEfectiva(c).fecha).find(Boolean)
  const vale = fotos.find((c) => c.vale_folio)?.vale_folio ?? fotos.find((c) => c.vale_numero)?.vale_numero
  return (fecha ? ` del ${fecha}` : '') + (vale ? ` (vale ${vale})` : '')
}

/**
 * Corrige la carga completa, cada dato en la foto que le toca (`repartir`), y
 * devuelve la respuesta: solo dice "Anotado" de lo que sí se guardó.
 */
async function corregirCarga(
  tel: string, carga: CargaChofer, cambios: CorreccionCaptura, ticket = 0,
): Promise<string> {
  const r = repartir(carga.fotos, carga.ultima, cambios, ticket)
  for (const [id, k] of r.porCaptura) {
    try {
      await capturasService.corregir(id, k, { sucursalId: null })
    } catch (err) {
      // Al ligar una foto, otra igual pudo descartarse por repetida: lo demás
      // sigue. Si la oficina ya resolvió la carga, se le dice.
      if (!(err instanceof ConflictError)) throw err
      if (!(await capturasRepo.findByIds([...r.porCaptura.keys()])).some((c) => c.estado === 'pendiente')) {
        return 'Esa carga ya la revisó la oficina: avísales a ellos del cambio.'
      }
    }
  }
  // El mismo km pudo haberse guardado antes como suelto: ya no debe caerle al
  // ticket que sigue.
  if (r.aplicados.kilometraje != null) await quitarKmSuelto(tel, r.aplicados.kilometraje)

  const lineas: string[] = []
  const { nota, ...datos } = r.aplicados
  const dichos = Object.entries(datos).map(([campo, v]) =>
    campo === 'vale_folio' ? `vale: ${v}` : campo === 'kilometraje' ? `km ${nKm(v as number)}` : `${campo}: ${v}`)
  if (dichos.length || nota) {
    lineas.push(`Anotado ✏️ ${dichos.join(', ') || 'tu nota'} para tu carga${describir(carga)}. `
      + 'La oficina lo verá al revisar.')
  }
  if (cambios.vale_folio) {
    const ligada = (await capturasRepo.findByIds(carga.fotos.map((c) => c.id))).find((c) => c.vale_folio)
    if (ligada) lineas.push(`Vale ${ligada.vale_folio} ligado.`)
  }
  if (r.kmSuelto != null) lineas.push(await aplicarKmSuelto(tel, r.kmSuelto))
  if (r.pendiente === 'sin_ticket') {
    lineas.push('Todavía no tengo la foto del ticket de esa carga: mándamela y ahí corregimos sus datos.')
  }
  if (r.pendiente === 'cual_ticket') {
    const dato = cambios.litros != null ? `litros ${cambios.litros}`
      : cambios.importe != null ? `importe ${cambios.importe}`
      : cambios.despacho != null ? `despacho ${cambios.despacho}` : `hora ${cambios.hora}`
    const suyos = carga.fotos.filter(esTicket)
    lineas.push(suyos.length > 1 ? 'Tu carga trae varios tickets. ¿De cuál es?' : 'De tu última carga solo tengo un ticket:',
      ...renglonesDeTickets(suyos), suyos.length > 1
        ? `Contéstame, por ejemplo: "ticket 2 ${dato}".`
        : `Si es de ese, contéstame "${dato}". Si es de otro, mándame su foto.`)
  }
  return lineas.join('\n')
}

/** Descarta el km escrito que esperaba ticket, si resultó ser una corrección. */
async function quitarKmSuelto(tel: string, km: number): Promise<void> {
  for (const c of await capturasRepo.findPendientes()) {
    if (c.origen === 'whatsapp' && c.telefono === tel && c.lectura.contenido === 'tablero' && !c.tiene_foto
      && !c.vale_numero && c.lectura.junto_a == null && lecturaEfectiva(c).kilometraje === km) {
      await capturasRepo.descartar(c.id, 'El km era una corrección de otra carga', 'sistema')
    }
  }
}

// ── Lo que le falta a la foto ───────────────────────────────────────────────
//
// Un número solo ("38968") se toma como el dato que falta, pero SOLO si falta
// uno: si faltan varios, no se adivina cuál es y se le pide que lo diga.

type Faltante = 'km' | 'vale' | 'litros' | 'importe'
const NOMBRE_FALTANTE: Record<Faltante, string> = {
  km: 'el kilometraje', vale: 'el número de vale', litros: 'los litros', importe: 'el importe',
}
const EJEMPLO_FALTANTE: Record<Faltante, string> = {
  km: '"km 38968"', vale: '"vale 0106"', litros: '"litros 38.76"', importe: '"importe 929.85"',
}

/**
 * Lo que el bot le pidió (o le pediría) a esta carga; lo mismo que su "Falta:".
 * Sin ticket no se cuenta nada: un número solo podría ser cualquier dato.
 */
function faltantes(fotos: Captura[]): Faltante[] {
  const tickets = fotos.filter(esTicket)
  if (!tickets.length) return []
  const f: Faltante[] = []
  if (tickets.some((c) => lecturaEfectiva(c).litros == null)) f.push('litros')
  if (tickets.some((c) => lecturaEfectiva(c).importe == null)) f.push('importe')
  // El de un tablero ya está en su ticket; si no lo está, es que hay duda.
  if (fotos.every((c) => c.lectura.contenido === 'tablero' || sinKm(c))) f.push('km')
  if (!fotos.some((c) => c.vale_folio || c.vale_numero)) f.push('vale')
  return f
}

// La única pregunta que el bot hace SIN una foto de ticket detrás: el km de un
// tablero que no se pudo leer. Mientras esté en pie, un número solo es ese km.
// Vive en la base (`whatsappRepo.anotarPreguntaKm`): en memoria, la respuesta
// caía en otra instancia, que no sabía de la pregunta.
const MINUTOS_PREGUNTA = 30

/** "38968", "38,968", "38 968": el número, o null si el texto trae algo más. */
function numeroSolo(texto: string): number | null {
  const t = texto.trim()
  if (!/^\d[\d,.\s]*$/.test(t)) return null
  // Coma y espacio son separadores de miles. Un punto con 3 cifras detrás
  // también ("38.968" es 38968 km); con 1 o 2, es decimal.
  let limpio = t.replace(/[\s,]/g, '')
  if (/^\d+\.\d{3}$/.test(limpio)) limpio = limpio.replace('.', '')
  const v = Number(limpio)
  return Number.isFinite(v) && v > 0 ? v : null
}

/** Litros de un ticket: el mismo tope con el que se lee la foto. */
const LITROS_MAX = 2000

/** Un dato imposible (un punto o un cero de más): qué contestarle, o null si está bien. */
function fueraDeRango(k: CorreccionCaptura): string | null {
  if (k.litros != null && k.litros >= LITROS_MAX) {
    return `${n(k.litros)} litros es demasiado para un ticket. Revísalo y escríbelo así: "litros 116.3".`
  }
  if (k.kilometraje != null && k.kilometraje > KM_MAX) {
    return `${n(k.kilometraje)} es demasiado para un kilometraje. Revísalo y escríbelo así: "km 205830".`
  }
  return null
}

/**
 * Un número solo, como litros. El ticket los imprime con tres decimales:
 * "116.300" son 116.3 litros, no 116300 como si fuera un km. Con coma
 * ("116,300") también, si leída como miles no cabe en un ticket.
 */
function comoLitros(texto: string, valor: number): number {
  const t = texto.trim()
  if (/^\d+\.\d{3}$/.test(t)) return Number(t)
  if (/^\d+,\d{3}$/.test(t) && valor >= LITROS_MAX) return Number(t.replace(',', '.'))
  return valor
}

/**
 * Un número solo: a qué dato de su última carga pendiente (48 h) va, o qué
 * preguntarle. Un "38968" al día siguiente, cuando solo faltaba el km, es ese
 * km. Devuelve la respuesta para el chofer.
 */
async function atenderNumeroSolo(
  tel: string, valor: number, carga: CargaChofer | null, texto: string,
): Promise<string> {
  // Tal como lo escribió: "0020", no 20.
  const dicho = texto.trim()
  const f = carga ? faltantes(carga.fotos) : []
  const aplicarSoloKm = async (corrige: boolean) =>
    fueraDeRango({ kilometraje: valor }) ?? aplicarKm(tel, valor, carga, corrige)

  // Un folio de vale, aunque esté en pie la pregunta del km: con ceros a la
  // izquierda no puede ser otra cosa. Antes "0020" se anotaba como km 20.
  if (carga && f.includes('vale') && /^0\d+$/.test(dicho)) {
    return corregirCarga(tel, carga, { vale_folio: dicho.slice(0, 30) })
  }
  // Corto y sin ceros ("20"), si falta el vale, puede ser cualquiera de los dos.
  const quizaVale = /^0/.test(dicho) || (f.includes('vale') && valor < 10_000)
  if (!quizaVale && await whatsappRepo.tomarPreguntaKm(tel, MINUTOS_PREGUNTA)) {
    return aplicarSoloKm(false)
  }
  if (!carga) {
    return `¿Qué dato es ${dicho}? Escríbelo así: "km ${dicho}". ${AYUDA}`
  }
  if (f.length > 1) {
    return `Me faltan varios datos de tu última carga (${f.map((x) => NOMBRE_FALTANTE[x]).join(', ')}). `
      + `Dime cuál es ${dicho}, por ejemplo: ${f.map((x) => EJEMPLO_FALTANTE[x]).join(' o ')}.`
  }
  if (f.length === 0) {
    return `¿Qué dato es ${dicho}? Escríbelo con su nombre, por ejemplo: "km ${dicho}" o "litros ${dicho}".`
  }
  const campo = f[0]
  if (campo === 'km') return aplicarSoloKm(true)
  const cambios: CorreccionCaptura =
    campo === 'vale'     ? { vale_folio: texto.replace(/\D/g, '').slice(0, 30) }
    : campo === 'litros' ? { litros: Math.round(comoLitros(texto, valor) * 1000) / 1000 }
    : { importe: Math.round(valor * 100) / 100 }
  return fueraDeRango(cambios) ?? corregirCarga(tel, carga, cambios)
}

const AYUDA =
  'Mándame la foto del ticket de la bomba y la del vale completo, sin nada encima. '
  + 'Si un dato que te leí está mal, contéstame con el correcto, por ejemplo: "corregir km 205830".'

// ── No contestar de más ─────────────────────────────────────────────────────
//
// Tras mandar su carga, muchos choferes escriben "Todo bien", "Gracias",
// "Buena noche": cada uno recibía la ayuda completa, tres veces seguidas
// (diciembre de 2026). La cortesía no se contesta, y la ayuda sale a lo más
// una vez cada MINUTOS_AYUDA (contado en la base, entre instancias).
const MINUTOS_AYUDA = 30
const MINUTOS_NO_TEXTO = 2

/** Manda la ayuda (u otro texto genérico) si no se le mandó en los últimos `minutos`. */
async function mandarAyuda(tel: string, texto = AYUDA, minutos = MINUTOS_AYUDA): Promise<void> {
  if (await whatsappRepo.tomarTurnoAyuda(tel, minutos)) {
    await enviarTexto(tel, texto)
  } else {
    anotar('silencio', `Ayuda a ${finDe(tel)}: ya se le mandó hace menos de ${minutos} min`)
  }
}

/**
 * Gracias, saludo, despedida, "ok", un emoji o un sticker. Si tiene fotos en la
 * bandeja ya sabe usar el bot: no se contesta. Si no, puede ser su primer
 * "hola": se le manda la ayuda (una vez).
 */
async function atenderCortesia(tel: string, ultima: Captura | null): Promise<void> {
  if (ultima) {
    anotar('silencio', `Cortesía de ${finDe(tel)}: no se contesta`)
    return
  }
  await mandarAyuda(tel)
}

const PALABRAS_CORTESIA = new Set((
  'gracias gracia grax grs muchas mil muchisimas ok okay oki okey va vale sale listo perfecto excelente '
  + 'bien todo esta muy buenas buena buenos buen noche noches tarde tardes dia dias igualmente enterado '
  + 'de acuerdo si hola que tal saludos jefe jefa lic bendiciones feliz descanse descansa hasta luego '
  + 'manana bye adios orale simon chido gusto un el la a y le les por su igual'
).split(' '))

/**
 * ¿Es solo cortesía? Sin pasar por el modelo: palabras de una lista corta
 * ("todo bien", "gracias", "buena noche"), o solo emojis y signos. Lo que traiga
 * cualquier otra palabra o un número va al modelo.
 */
export function esCortesia(texto: string): boolean {
  const palabras = texto.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean)
  if (!palabras.length) return true
  return palabras.length <= 8 && palabras.every((p) =>
    PALABRAS_CORTESIA.has(p) || PALABRAS_CORTESIA.has(p.replace(/(.)\1+/g, '$1')) || /^(j[aeij])+j?$/.test(p))
}

async function atenderMensaje(m: MensajeWa): Promise<void> {
  const tel = telefonoMx(m.from)
  if (!tel) {
    // Solo choferes de México. El botón "Probar" de Meta manda desde un
    // número de EE. UU. (+1 631 555 1181): cae aquí.
    anotar('ignorado', `${finDe(m.from)} no es un número de México de 10 dígitos`)
    return
  }
  const chofer = await asegurar('buscar al chofer', () => conductoresService.porTelefono(tel))
  if (!chofer) {
    anotar('desconocido', `${finDe(tel)} no es el teléfono de ningún chofer activo`)
    // Una vez al día: contestarle siempre a un número con contestador
    // automático era un ciclo sin fin.
    await mandarAyuda(tel, 'Este número no está registrado como chofer de Transportes Kora. '
      + 'Pide en la oficina que lo den de alta en el catálogo de choferes.', 24 * 60)
    return
  }

  const medio = m.image ?? (m.document?.mime_type?.startsWith('image/') ? m.document : undefined)
  // Anotado en la base al llegar: coordina la tanda entre instancias y ataja
  // los reintentos de Meta aunque caigan en otra instancia.
  const { id: idMensaje, estado } = await asegurar('anotar el mensaje',
    () => whatsappRepo.anotarLlegada(m.id, tel, medio ? 'foto' : m.type))
  if (estado === 'atendido') return
  if (estado !== 'nuevo' && m.timestamp
    && Date.now() - Number(m.timestamp) * 1000 > HORAS_REINTENTO * 3_600_000) {
    anotar('abandonada', `Foto de ${finDe(tel)} (mensaje ${idMensaje}): sigue a medias tras ${HORAS_REINTENTO} h`)
    return
  }
  // Otra llamada la está leyendo. Si termina, el siguiente reintento la verá
  // terminada; si se cortó, la retoma.
  if (estado === 'en_proceso') throw new NoAsegurado(`mensaje ${idMensaje} aún en proceso`)
  // Lo que escribió al pie de la foto se atiende al cerrar la tanda.
  const pie = medio?.caption?.trim()
  if (pie) await asegurar('guardar el pie de foto', () => whatsappRepo.anotarPie(m.id, tel, pie))
  if (estado === 'sin_contestar') return contestarTanda(tel, idMensaje)
  if (medio) return atenderFoto(tel, chofer.id, medio.id, idMensaje, estado === 'retomar')
  // Editar un mensaje es corregirlo. Borrarlo no deshace lo ya anotado.
  if (m.type === 'revoke') return
  const editado = m.edit?.message
  const texto = m.type === 'text' ? m.text?.body
    : m.type === 'edit' ? editado?.text?.body ?? editado?.image?.caption ?? editado?.document?.caption : undefined
  if (m.type === 'edit' && !texto) return
  if (texto) {
    try {
      return await atenderTexto(tel, texto, m.type === 'edit')
    } catch (err) {
      // Un texto no se retoma: sin este aviso, el chofer creía que su
      // corrección había quedado.
      await enviarTexto(tel, 'Tuve un problema y no pude atender tu mensaje. Mándamelo otra vez en unos minutos.')
      throw err
    }
  }
  if (m.type === 'unsupported') {
    const porQue = (m.errors ?? [])
      .map((e) => [e.code, e.title, e.message, e.error_data?.details].filter(Boolean).join(' · '))
      .join(' | ')
    anotar('no_soportado', `De ${finDe(tel)}: ${porQue || 'Meta no dijo por qué'}`)
    if (m.unsupported?.type === 'edit') {
      await enviarTexto(tel, 'No alcanzo a ver los mensajes editados: escríbeme el dato otra vez en un mensaje nuevo.')
      return
    }
    // Varias fotos mandadas juntas llegan como un álbum: cada foto por
    // separado, más un aviso del álbum que Meta marca como no soportado. Si en
    // unos segundos llegan fotos de este chofer, era eso y no se dice nada.
    // Si no llega ninguna, la foto de verdad no pasó (las de "ver una vez",
    // por ejemplo) y se le pide reenviarla.
    //
    // Con mala señal, las fotos del álbum llegan a Meta mucho después que su
    // aviso: con 8 s fijos se le dijo "esa foto no me llegó" y luego llegaron
    // las 3 bien (diciembre de 2026). Se espera hasta SEGUNDOS_ALBUM, revisando
    // cada 5 s para no tardar de más, y cuentan también las que llegaron antes.
    const desde = new Date(Date.now() - SEGUNDOS_ALBUM * 1000)
    const hasta = Date.now() + SEGUNDOS_ALBUM * 1000
    while (Date.now() < hasta) {
      await new Promise((r) => setTimeout(r, 5000))
      if (await whatsappRepo.llegoFotoDesde(tel, desde)) return
    }
    await enviarTexto(tel, 'Esa foto no me llegó: WhatsApp no me deja ver algunas fotos (por ejemplo las de '
      + '"ver una vez"). Mándala otra vez como foto normal.')
    return
  }
  // Una reacción (👍 a la respuesta del bot) no se contesta nunca; un sticker
  // es cortesía.
  if (m.type === 'reaction') return
  if (m.type === 'sticker') return atenderCortesia(tel, await capturasRepo.findUltimaDeTelefono(tel))
  // Aparte de la ayuda general: si ya la recibió y ahora manda un audio con el
  // dato, tiene que saber que no se escuchó.
  await mandarAyuda(tel, `Solo puedo recibir fotos y texto. ${AYUDA}`, MINUTOS_NO_TEXTO)
}

// ── Una sola respuesta por tanda, coordinada en la base ─────────────────────
//
// El chofer manda el vale, los tickets de cada tanque y el tablero en fotos
// seguidas. Cada foto llega en su propia llamada al webhook, y Azure las
// reparte entre varias instancias: coordinarlas en memoria daba un mensaje por
// foto. Ahora cada foto se anota en `whatsapp_mensajes` (migración 086) al
// llegar y al terminar, y contesta la que termina última: espera QUIETO_MS y
// reclama la tanda con un UPDATE atómico, que solo prospera si ya no hay fotos
// de ese chofer en proceso ni recién terminadas.
const QUIETO_MS = 2500
/**
 * Cuánto se espera a las fotos de un álbum antes de decir que no llegó. Debajo
 * del límite de ~45 s de las funciones de la Static Web App: el webhook espera
 * a terminar antes de contestarle a Meta.
 */
const SEGUNDOS_ALBUM = 30

/** Lo que dejó una foto: su captura, o una nota para la respuesta. */
type ResultadoFoto = { captura?: number; nota?: string }

/**
 * En las notas, el lugar de "cuál foto". Se sabe hasta contestar, cuando la
 * tanda está completa: ahí se cambia por "La segunda foto" (o "La foto", si
 * mandó una sola), para que sepa cuál falló y que las demás están bien.
 */
const FOTO = '{foto}'
const ORDINALES = ['primera', 'segunda', 'tercera', 'cuarta', 'quinta', 'sexta', 'séptima', 'octava', 'novena', 'décima']
function cualFoto(i: number, total: number): string {
  if (total === 1) return 'La foto'
  return ORDINALES[i] ? `La ${ORDINALES[i]} foto` : `La foto ${i + 1}`
}

async function atenderFoto(
  tel: string, conductorId: number, mediaId: string, idMensaje: number, retomada: boolean,
): Promise<void> {
  if (retomada) anotar('retomada', `Foto de ${finDe(tel)} (mensaje ${idMensaje}): se había quedado a medias`)
  const r = await procesarFoto(tel, conductorId, mediaId, retomada)
  await asegurar('cerrar la foto', () => whatsappRepo.anotarFin(idMensaje, r.captura ?? null, r.nota ?? null))
  // Una retomada pudo tardar horas en volver: sus hermanas siguen sin respuesta.
  await contestarTanda(tel, idMensaje, retomada ? HORAS_REINTENTO * 60 : undefined)
}

/** Contesta por toda la tanda, si a esta foto le toca. */
async function contestarTanda(tel: string, idMensaje: number, minutosAtras?: number): Promise<void> {
  await new Promise((res) => setTimeout(res, QUIETO_MS + 300))
  const tanda = await asegurar('reclamar la tanda', () => whatsappRepo.reclamarTanda(tel, QUIETO_MS, idMensaje, minutosAtras))
  // Vacío: otra foto de la tanda sigue en proceso o terminó después; ella contesta.
  if (!tanda.length) {
    anotar('tanda', `Foto de ${finDe(tel)} (mensaje ${idMensaje}): no le toca contestar`)
    return
  }
  anotar('tanda', `Foto de ${finDe(tel)} (mensaje ${idMensaje}): contesta por ${tanda.length} foto(s)`)
  const recibidas = tanda.map((t) => t.captura_id).filter((id): id is number => id != null)
  let capturas = recibidas
  const notas = tanda.flatMap((t, i) => t.nota ? [t.nota.replace(FOTO, cualFoto(i, tanda.length))] : [])
  // Si alguna no entró pero otras sí, que sepa que lo demás llegó bien.
  const conProblema = tanda.filter((t) => t.captura_id == null && t.nota?.includes(FOTO)).length
  if (conProblema && recibidas.length) notas.push('Las demás fotos sí las recibí bien.')
  try {
    // Otra foto de un ticket que ya tenía: se sigue con el que quedó.
    await fusionarRepetidas()
    capturas = await vigentes(recibidas)
    // Con varios vales, primero cada ticket con el suyo (por gasolinera, km o
    // unidad): así su tablero también sabe a dónde ir.
    if (await sonVarias(capturas)) await juntarTanques()
    // Las fotos de la tanda son una carga: se juntan aquí, con todas ya
    // guardadas, y no al leer cada una (se leen a la vez y se pisaban).
    // Primero el tablero con su ticket (y la nota si los km no cuadran);
    // luego el vale a todos, y se vuelven a ligar las que lo esperaban.
    await cerrarTablerosDeTanda(tel, capturas, notas)
    await juntarTanda(capturas)
    // Lo que cruza de tanda: otro tanque o el vale mandados aparte.
    await juntarTanques()
    await juntarValePedido(tel, capturas)
    // El km que cruza de tanda: un tablero mandado solo, antes o después de
    // su ticket. Hasta aquí, cuando los tickets de esta tanda ya están.
    await juntarTableros(tel)
    capturas = await vigentes(capturas)
    if (capturas.some((id) => !recibidas.includes(id))) {
      notas.push('Ese ticket ya me lo habías mandado: lo dejé una sola vez.')
    }
    // El responsable ve la carga completa, no solo el ticket.
    if (!await sonVarias(capturas)) {
      const fotos = await capturasRepo.findByIds(capturas)
      const sucursales = new Set(fotos.map((c) => c.sucursal_id).filter((id): id is number => id != null))
      if (sucursales.size === 1) {
        await capturasRepo.asignarSucursal(
          fotos.filter((c) => c.sucursal_id == null).map((c) => c.id), [...sucursales][0])
      }
    }
    notas.push(...await atenderPies(tel, capturas, await whatsappRepo.tomarPies(tel, idMensaje, minutosAtras)))
  } catch (err) {
    // Lo que no se juntó lo resuelve la oficina; la respuesta sale igual.
    console.error('[whatsapp] juntar tanda', err)
    anotar('error', `Juntar tanda de ${finDe(tel)}: ${(err as Error)?.message ?? err}`)
  }
  await enviarTexto(tel, await resumenDeTanda(tel, capturas, notas, recibidas.length))
}

/** ¿Estas fotos traen más de un número de vale? */
async function sonVarias(ids: number[]): Promise<boolean> {
  const numeros = (await capturasRepo.findByIds(ids)).map((c) => numeroDeVale(c.vale_numero)).filter(Boolean)
  return new Set(numeros).size > 1
}

/**
 * Lo que el chofer escribió al pie de sus fotos ("km 205830 vale 0020"): son
 * datos de esa misma carga, así que se aplican sin preguntar. Antes se
 * ignoraban y se le pedía lo que ya había escrito. Devuelve qué decirle.
 */
async function atenderPies(tel: string, ids: number[], pies: string[]): Promise<string[]> {
  const utiles = pies.filter((p) => !esCortesia(p) && !esPregunta(p))
  if (!utiles.length) return []
  const varias = await sonVarias(ids)
  const notas: string[] = []
  for (const pie of utiles) {
    const citado = `"${pie.slice(0, 80)}"`
    try {
      const pendientes = (await capturasRepo.findByIds(ids)).filter((c) => c.estado === 'pendiente')
      const ultima = pendientes.filter((c) => c.lectura.contenido !== 'tablero').pop()
      const carga = ultima && !varias ? await cargaAlrededor(tel, ultima) : null
      const valor = numeroSolo(pie)
      if (!ultima && !varias) {
        const nota = await atenderPieDeTablero(tel, pie, valor, pendientes.pop())
        if (nota !== undefined) {
          if (nota) notas.push(nota)
          continue
        }
      }
      if (valor != null && carga) {
        notas.push(await atenderNumeroSolo(tel, valor, carga, pie))
        continue
      }
      // Un solo intento y corto: la respuesta de toda la tanda espera a esto.
      const k = valor != null ? null : await interpretar(pie, carga, { timeout: 8_000, maxRetries: 0 })
      if (valor == null && (k?.intencion !== 'correccion' || !Object.keys(k.cambios).length)) continue
      if (!carga || !k) {
        notas.push(varias
          ? `No apliqué lo que escribiste en la foto (${citado}) porque mandaste varias cargas: díselo a la oficina.`
          : `No pude guardar lo que escribiste en la foto (${citado}): mándamelo otra vez después de la foto del ticket.`)
        continue
      }
      notas.push(fueraDeRango(k.cambios) ?? await corregirCarga(tel, carga, k.cambios, k.ticket))
    } catch (err) {
      console.error('[whatsapp] pie de foto', err)
      anotar('error', `Pie de foto de ${finDe(tel)}: ${(err as Error)?.message ?? err}`)
      notas.push(`No pude leer lo que escribiste en la foto (${citado}): mándamelo otra vez en un mensaje.`)
    }
  }
  return notas
}

/**
 * El pie de una foto del tablero mandada sin ticket: el km que escribió manda
 * sobre el leído, y vale también si la foto salió ilegible (entonces no hay
 * `tablero`: no se guardó). Antes se le pedía otra vez lo que ya había escrito.
 * Un número solo es el km. Devuelve qué decirle ("" si nada), o undefined si el
 * pie no es de un tablero.
 */
async function atenderPieDeTablero(
  tel: string, pie: string, valor: number | null, tablero: Captura | undefined,
): Promise<string | undefined> {
  // Sin tablero guardado, solo es de uno si el bot se quedó sin leer su km.
  if (valor != null && !tablero && !await whatsappRepo.tomarPreguntaKm(tel, MINUTOS_PREGUNTA)) return undefined
  const k = valor != null ? null : await interpretar(pie, null, { timeout: 8_000, maxRetries: 0 })
  if (valor == null && k?.intencion !== 'correccion') return ''
  const cambios: CorreccionCaptura = valor != null ? { kilometraje: valor } : k!.cambios
  const km = cambios.kilometraje
  if (km == null) return undefined
  const raro = fueraDeRango(cambios)
  if (raro) return raro
  // Ya contestó la pregunta del km: que otro número solo no se tome por eso.
  if (valor == null && !tablero) await whatsappRepo.tomarPreguntaKm(tel, MINUTOS_PREGUNTA)

  // El tablero ya se juntó con un ticket de antes: se corrige esa carga.
  const ticket = tablero?.lectura.junto_a != null ? await capturasRepo.findById(tablero.lectura.junto_a) : null
  const leido = tablero ? lecturaEfectiva(tablero).kilometraje : null
  const soloKm = Object.keys(cambios).every((c) => c === 'kilometraje' || c === 'nota')
  const igual = leido != null && Math.round(leido) === Math.round(km)
  if (ticket?.estado === 'pendiente') {
    return igual && soloKm ? '' : corregirCarga(tel, await cargaAlrededor(tel, ticket), cambios, k?.ticket)
  }
  const lineas: string[] = []
  if (!tablero) {
    lineas.push(await aplicarKmSuelto(tel, km))
  } else if (!igual) {
    await capturasRepo.guardarCorreccion(tablero.id, { ...(tablero.correccion ?? {}), kilometraje: km })
    await juntarTableros(tel)
    lineas.push(`En el tablero leí ${nKm(leido!)}; dejé el que escribiste: km ${nKm(km)}.`)
  }
  if (!soloKm) lineas.push('Lo demás que escribiste en la foto mándamelo otra vez después de la foto del ticket.')
  return lineas.join('\n')
}

/**
 * Un tablero y un ticket de la misma tanda son la misma carga. Si el ticket ya
 * traía km, `juntarTableros` no le toca nada (solo junta con tickets sin km);
 * aquí se cierra ese tablero para que no se quede suelto en la bandeja, y si
 * los dos km no coinciden se le dice al chofer cuál quedó.
 */
async function cerrarTablerosDeTanda(tel: string, ids: number[], notas: string[]): Promise<void> {
  const capturas = await capturasRepo.findByIds(ids)
  const tickets = capturas.filter((c) => {
    const l = lecturaEfectiva(c)
    return c.estado === 'pendiente' && (l.litros != null || l.importe != null)
  })
  const tableros = capturas.filter((t) => t.estado === 'pendiente' && t.lectura.contenido === 'tablero'
    && !t.vale_numero && t.lectura.junto_a == null && lecturaEfectiva(t).kilometraje != null)
  if (!tickets.length || !tableros.length) return
  if (new Set(capturas.map((c) => numeroDeVale(c.vale_numero)).filter(Boolean)).size > 1) {
    return cerrarTablerosDeVarias(capturas, tickets, tableros, notas)
  }
  // Contra el km del ticket que sí lo trae; si ninguno, el tablero se lo da.
  const ticket = tickets.find((c) => lecturaEfectiva(c).kilometraje != null) ?? tickets[0]
  const kmTicket = lecturaEfectiva(ticket).kilometraje
  // Dos tableros que no dicen lo mismo y ningún ticket con km: no se escoge.
  const leidos = [...new Set(tableros.map((t) => Math.round(lecturaEfectiva(t).kilometraje!)))]
  if (kmTicket == null && leidos.length > 1) {
    for (const t of tableros) await dejarSinAdivinar(t)
    notas.push(`Leí km distintos en tus fotos del tablero (${leidos.map((k) => nKm(k)).join(' y ')}). `
      + `Contéstame el correcto, por ejemplo: "km ${leidos[0]}".`)
    return
  }
  for (const t of tableros) {
    const kmTablero = lecturaEfectiva(t).kilometraje
    // Los tanques de la tanda sin km llevan el del tablero (o el del ticket
    // que lo trae, si no cuadran: es el que se le dice al chofer que quedó).
    const km = kmTicket ?? kmTablero
    if (km != null) {
      for (const k of tickets) {
        if (lecturaEfectiva(k).kilometraje != null) continue
        await capturasRepo.guardarCorreccion(k.id, { ...(k.correccion ?? {}), kilometraje: km })
      }
    }
    if (kmTicket != null && kmTablero != null && Math.round(kmTicket) !== Math.round(kmTablero)) {
      // Diez veces más o menos es un dígito de más o de menos al leer, no
      // otro km: se dice así para que nadie lo tome por un dato distinto.
      const razon = Math.max(kmTicket, kmTablero) / Math.min(kmTicket, kmTablero)
      notas.push(razon > 8 && razon < 12
        ? `El tablero se leyó con un dígito de ${kmTablero < kmTicket ? 'menos' : 'más'} `
          + `(${nKm(kmTablero)} contra ${nKm(kmTicket)} del ticket); dejé el del ticket.`
        : `El ticket dice km ${nKm(kmTicket)} y el tablero ${nKm(kmTablero)}; dejé el del ticket. `
          + `Si es el del tablero, contéstame "corregir km ${kmTablero}".`)
    }
    await atarTablero(t, ticket, 'Tablero de la misma carga que este ticket.')
  }
}

/** Un tablero que no se sabe de cuál carga es: queda suelto para la oficina. */
async function dejarSinAdivinar(t: Captura): Promise<void> {
  await capturasRepo.actualizarLectura(t.id, { ...t.lectura, sin_adivinar: true,
    avisos: [...t.lectura.avisos, 'Llegó junto con otros tableros o cargas: revisa a cuál ticket le toca este km.'] })
}

/**
 * Los tableros de una tanda con VARIOS vales (dos cargas mandadas juntas,
 * quizá de dos unidades). Antes todos iban al mismo ticket y el último km se
 * les ponía a todas las cargas. Cada tablero va solo con la carga que se sabe
 * que es la suya:
 *   - la que trae ese mismo km en el ticket, o casi el mismo escrito en el vale;
 *   - si queda un solo tablero y una sola carga sin km, esa.
 * Los demás no se adivinan: los acomoda la oficina.
 */
async function cerrarTablerosDeVarias(
  capturas: Captura[], tickets: Captura[], tableros: Captura[], notas: string[],
): Promise<void> {
  // Un ticket sin vale cuenta aparte: no se sabe con cuál va.
  const cargas = new Map<string, Captura[]>()
  for (const k of tickets) {
    const clave = numeroDeVale(k.vale_numero) || `ticket ${k.id}`
    cargas.set(clave, [...(cargas.get(clave) ?? []), k])
  }
  const conKm = new Set([...cargas].filter(([, ks]) => !ks.every(sinKm)).map(([clave]) => clave))
  const esSuya = (clave: string, km: number) =>
    cargas.get(clave)!.some((k) => {
      const kt = lecturaEfectiva(k).kilometraje
      return kt != null && Math.round(kt) === Math.round(km)
    })
    || (!conKm.has(clave) && capturas.some((v) => {
      const kv = lecturaEfectiva(v).kilometraje
      return v.lectura.contenido === 'vale' && numeroDeVale(v.vale_numero) === clave
        && kv != null && Math.abs(kv - km) <= KM_TOLERANCIA_VALE
    }))
  const poner = async (t: Captura, clave: string) => {
    const ks = cargas.get(clave)!
    const km = lecturaEfectiva(t).kilometraje!
    for (const k of ks.filter(sinKm)) {
      await capturasRepo.guardarCorreccion(k.id, { ...(k.correccion ?? {}), kilometraje: km })
    }
    await atarTablero(t, ks[0], 'Tablero de la misma carga que este ticket.')
  }

  const sueltos: Captura[] = []
  const resueltas = new Set(conKm)
  for (const t of tableros) {
    const suyas = [...cargas.keys()].filter((clave) => esSuya(clave, lecturaEfectiva(t).kilometraje!))
    if (suyas.length !== 1) { sueltos.push(t); continue }
    await poner(t, suyas[0])
    resueltas.add(suyas[0])
  }
  const faltan = [...cargas.keys()].filter((clave) => !resueltas.has(clave))
  if (sueltos.length === 1 && faltan.length === 1) return poner(sueltos[0], faltan[0])
  if (!sueltos.length) return
  for (const t of sueltos) await dejarSinAdivinar(t)
  const kms = sueltos.map((t) => nKm(lecturaEfectiva(t).kilometraje!)).join(' y ')
  notas.push(`No supe de cuál carga es el km ${kms} del tablero: la oficina lo acomoda.`)
}

async function procesarFoto(
  tel: string, conductorId: number, mediaId: string, retomada: boolean,
): Promise<ResultadoFoto> {
  try {
    const { base64, tipo } = await bajarMedio(mediaId)
    if (retomada) {
      // El corte pudo ser después de guardarla: es esa misma captura, no una
      // foto repetida, y va con su tanda.
      const huella = createHash('sha256').update(Buffer.from(base64, 'base64')).digest('hex')
      const previa = await capturasRepo.findPorHuella(huella)
      const captura = previa && await capturasRepo.findById(previa.id)
      if (captura?.telefono === tel) return { captura: captura.id }
    }
    if (!(MEDIA_TYPES as readonly string[]).includes(tipo)) {
      return { nota: `${FOTO} no era una imagen que pueda leer: mándala como foto.` }
    }
    // El tablero también es captura: se junta con su ticket en la base.
    const captura = await capturasService.crearDesdeFoto(base64, tipo as MediaType, {
      creadoPor: `whatsapp:${tel}`, sucursalId: null, origen: 'whatsapp', telefono: tel, conductorId, enTanda: true,
    })
    return { captura: captura.id }
  } catch (err) {
    if (err instanceof FotoDeTablero) {
      if (err.km == null) {
        // Si no se puede anotar, el chofer todavía puede escribir "km 38968".
        await whatsappRepo.anotarPreguntaKm(tel).catch((e) =>
          anotar('error', `Pregunta de km a ${finDe(tel)}: ${(e as Error)?.message ?? e}`))
        return { nota: `${FOTO} es del tablero, pero salió movida o con reflejo y no leí el km.` }
      }
      return { nota: await aplicarKmSuelto(tel, err.km) }
    }
    if (err instanceof ConflictError) return { nota: `${FOTO} ya la tenía: ${err.message}` }
    if (err instanceof FotoNoUtil) {
      // Puede ser solo una foto que no venía al caso: no se le exige nada.
      return { nota: `${FOTO}${err.queEs ? ` (${err.queEs})` : ''} no parece ticket, vale ni tablero, `
        + 'así que no la tomé en cuenta. Si era uno de esos, mándala otra vez derecha y con buena luz; '
        + 'si no venía al caso, no pasa nada.' }
    }
    if (err instanceof ValidationError) {
      return { nota: `${FOTO} no la pude leer. Mándala otra vez, derecha y con buena luz.` }
    }
    console.error('[whatsapp] foto', err)
    anotar('error', `Foto de ${finDe(tel)}: ${(err as Error)?.message ?? err}`)
    return {
      nota: `${FOTO} no la pude procesar. Inténtalo en unos minutos; si sigue fallando, entrégala en la oficina.` }
  }
}

/**
 * Cómo se corrige, con ejemplos: un chofer que nunca lo ha hecho no sabe que
 * basta con el nombre del dato y el número.
 */
const COMO_CORREGIR = 'Si algo está mal, contéstame con el nombre del dato y el número correcto. Por ejemplo:\n'
  + 'corregir km 205830\nlitros 116.3\nimporte 2450.50\ncorregir vale 0020'

const n = (x: number, dec = 0) => x.toLocaleString('es-MX', { minimumFractionDigits: dec, maximumFractionDigits: dec })

/** El km como lo marca el tablero: con su decimal si lo trae (722,284.7). */
const nKm = (x: number) => n(x, Number.isInteger(x) ? 0 : 1)

/** Los tickets, un renglón cada uno. Numerados si hay varios: "ticket 2 litros 116.3". */
function renglonesDeTickets(tickets: Captura[]): string[] {
  return tickets.map((c, i) => {
    const l = lecturaEfectiva(c)
    return `Ticket${tickets.length > 1 ? ` ${i + 1}` : ''}: ${l.litros != null ? `${n(l.litros, 3)} L` : '¿litros?'} · `
      + `${l.importe != null ? `$${n(l.importe, 2)}` : '¿importe?'}`
      + (l.despacho ? ` · desp. ${l.despacho}` : '')
      + (l.fecha ? ` · ${l.fecha}${l.hora ? ` ${l.hora}` : ''}` : '')
  })
}

/** Qué pedirle si no se tiene la foto del vale completo; null si ya está. */
function pedirFotoVale(fotos: Captura[]): string | null {
  switch (fotoDelVale(fotos)) {
    case 'completo':   return null
    case 'incompleto': return 'una foto del vale completo (en la que mandaste sale tapado o cortado)'
    default:           return 'la foto del vale completo (con escribir el número no basta)'
  }
}

/**
 * El chofer escribió el número de vale: se le anota, pero se le pide la foto.
 * Solo cuando el número cambió, para no repetírselo en cada corrección.
 */
async function conFotoDelVale(carga: CargaChofer | null, respuesta: string): Promise<string> {
  if (!carga) return respuesta
  const ahora = (await capturasRepo.findByIds(carga.fotos.map((c) => c.id))).filter((c) => c.estado === 'pendiente')
  const vale = valeDe(ahora)
  if (!vale || numeroDeVale(vale) === numeroDeVale(valeDe(carga.fotos))) return respuesta
  const falta = pedirFotoVale(ahora)
  return falta ? `${respuesta}\n📷 Mándame también ${falta}.` : respuesta
}

/** El vale leído que no se pudo ligar, con la razón. */
function renglonSinVale(leido: string, { estado, folio }: ValeSinLigar): string {
  switch (estado) {
    case 'usado':
      return `Vale: ${folio} ⚠️ ese vale ya se usó en otra carga. Si el número está mal, contéstame "corregir vale 0020" con el correcto.`
    case 'archivado':
      return `Vale: ${folio} ⚠️ ese vale está cancelado en la oficina. Revisa el número o avísales.`
    case 'varios':
      return `Vale: ${leido}. Hay varios con ese número: contéstame también las letras, por ejemplo "vale TN-${leido.replace(/\D/g, '')}".`
    default:
      return folio && folio !== leido
        ? `Vale: ${leido}, debe ser ${folio} (aún no registrado; se liga cuando lo den de alta)`
        : `Vale: ${leido} (aún no registrado; se liga cuando lo den de alta)`
  }
}

/**
 * El cierre cuando mandó varias cargas juntas. No se le invita a corregir por
 * aquí: lo que escriba se le aplica solo a la última.
 */
const VARIAS_CARGAS = 'Me mandaste varias cargas juntas. Si algo falta o está mal, avísale a la oficina. '
  + 'La próxima vez manda las fotos de una carga, espera mi respuesta y luego manda la otra.'

/** Varias cargas en una tanda: cada ticket con su propio km y su vale. */
function renglonesDeVarias(carga: Captura[], tickets: Captura[]): string[] {
  const lineas = tickets.map((c) => {
    const num = numeroDeVale(c.vale_numero)
    const km = [c, ...carga.filter((o) => num && o.lectura.contenido !== 'tablero' && numeroDeVale(o.vale_numero) === num)]
      .map((o) => lecturaEfectiva(o).kilometraje).find((k) => k != null)
    return `${renglonesDeTickets([c])[0]} · ${km != null ? `km ${nKm(km)}` : '¿km?'}`
      + ` · ${num ? `vale ${c.vale_folio ?? c.vale_numero}` : '¿vale?'}`
  })
  // Las cargas que solo traen el número de su vale, no la foto.
  for (const num of new Set(tickets.map((c) => numeroDeVale(c.vale_numero)).filter(Boolean))) {
    const suyas = carga.filter((c) => numeroDeVale(c.vale_numero) === num)
    const falta = pedirFotoVale(suyas)
    if (falta) lineas.push(`Vale ${valeDe(suyas)}: mándame ${falta}.`)
  }
  // Un vale sin su ticket, si no hay tickets sueltos que pudieran ser el suyo.
  if (tickets.every((c) => numeroDeVale(c.vale_numero))) {
    const conTicket = new Set(tickets.map((c) => numeroDeVale(c.vale_numero)))
    for (const c of carga) {
      const num = numeroDeVale(c.vale_numero)
      if (!num || conTicket.has(num)) continue
      conTicket.add(num)
      lineas.push(`Vale ${c.vale_folio ?? c.vale_numero}: falta la foto de su ticket.`)
    }
  }
  if (carga.some((c) => c.lectura.tickets_en_foto > 1)) {
    lineas.push('⚠️ Una foto trae varios tickets y solo leí uno: manda una foto de cada uno.')
  }
  return lineas
}

/**
 * Un solo mensaje para la tanda: un renglón por ticket, el km, el vale y, en
 * UN renglón, lo que falta. Se calcula sobre la CARGA completa, no solo sobre
 * las fotos de esta tanda: si los tickets llegaron antes y ahora el vale, ya
 * no falta nada. Se lee de la base al contestar: el km del tablero y el vale
 * pudieron juntarse después de leer cada foto.
 */
async function resumenDeTanda(tel: string, ids: number[], notas: string[], fotos: number): Promise<string> {
  const tanda = await capturasRepo.findByIds(ids)
  const lineas: string[] = []
  // La carga trae todo (ticket, km y vale): el cierre lleva el ejemplo de cómo
  // corregir. Si falta algo, el renglón "Falta:" ya trae el formato.
  let completa = false
  if (tanda.length) {
    // La carga: las de la tanda, más las pendientes del chofer con el mismo vale.
    const vales = new Set(tanda.map((c) => numeroDeVale(c.vale_numero)).filter(Boolean))
    const otras = (await capturasRepo.findPendientes()).filter((c) => c.origen === 'whatsapp'
      && c.telefono === tel && !ids.includes(c.id) && vales.has(numeroDeVale(c.vale_numero)))
    const carga = [...tanda, ...otras]
    // Por id, como en `cargaDe`: "ticket 2" es el mismo aquí y al corregir.
    const tickets = carga.filter((c) => c.estado === 'pendiente' && esTicket(c)).sort((a, b) => a.id - b.id)

    lineas.push(`Recibido ✅${fotos > 1 ? ` (${fotos} fotos)` : ''}`)
    if (vales.size > 1) return [...lineas, ...renglonesDeVarias(carga, tickets), ...notas, VARIAS_CARGAS].join('\n')
    lineas.push(...renglonesDeTickets(tickets))

    // El km: el de los tickets (o el que les puso el tablero); si no, el que
    // trae escrito el vale.
    const kmTicket = tickets.map((c) => lecturaEfectiva(c).kilometraje).find((k) => k != null)
    const kmVale = carga.find((c) => c.lectura.contenido === 'vale' && lecturaEfectiva(c).kilometraje != null)
    const km = kmTicket ?? (kmVale ? lecturaEfectiva(kmVale).kilometraje : null)
    if (km != null) lineas.push(`Km: ${nKm(km)}${kmTicket == null ? ' (escrito en el vale)' : ''}`)
    // Un tablero sin ticket todavía: su km espera al ticket.
    const kmSuelto = tanda.find((c) => c.lectura.contenido === 'tablero' && c.estado === 'pendiente'
      && !c.vale_numero && c.lectura.junto_a == null)
    if (!tickets.length && kmSuelto) {
      lineas.push(`Km ${nKm(lecturaEfectiva(kmSuelto).kilometraje!)} anotado: se lo pongo al ticket que me mandes.`)
    }
    // Un tablero que ya se le puso a un ticket de antes (que aún no tiene vale).
    const kmAtado = tanda.find((c) => c.lectura.contenido === 'tablero' && c.lectura.junto_a != null)
    if (!tickets.length && kmAtado) {
      lineas.push(`Km ${nKm(lecturaEfectiva(kmAtado).kilometraje!)} puesto a tu ticket anterior.`)
    }

    const conVale = carga.find((c) => c.vale_folio) ?? carga.find((c) => c.vale_numero)
    if (conVale?.vale_folio) lineas.push(`Vale: ${conVale.vale_folio}`)
    else if (conVale?.vale_numero) lineas.push(renglonSinVale(conVale.vale_numero, await porQueSinVale(carga)))
    if (tanda.some((c) => c.lectura.tickets_en_foto > 1)) {
      lineas.push('⚠️ Una foto trae varios tickets y solo leí uno: manda una foto de cada uno.')
    }

    const falta: string[] = []
    if (!tickets.length) {
      if (!kmSuelto && !kmAtado) falta.push('la foto del ticket de la bomba')
    } else {
      // Con varios tickets hay que decir de cuál, igual que al corregir.
      for (const campo of ['litros', 'importe'] as const) {
        tickets.forEach((c, i) => {
          if (lecturaEfectiva(c)[campo] != null) return
          const ejemplo = campo === 'litros' ? 'litros 116.3' : 'importe 2450.50'
          falta.push(tickets.length > 1
            ? `${NOMBRE_FALTANTE[campo]} del ticket ${i + 1} ("ticket ${i + 1} ${ejemplo}")`
            : `${NOMBRE_FALTANTE[campo]} ("${ejemplo}")`)
        })
      }
      if (km == null) falta.push('el km ("km 205830" o foto del tablero)')
    }
    if (tickets.length || (!kmSuelto && !kmAtado)) {
      const vale = pedirFotoVale(carga)
      if (vale) falta.push(vale)
      else if (!conVale) falta.push('el número de vale, que no alcancé a leer ("vale 0020")')
    }
    if (falta.length) {
      lineas.push(`Falta: ${[falta.slice(0, -1).join(', '), falta[falta.length - 1]].filter(Boolean).join(' y ')}.`)
    }
    completa = !falta.length && tickets.length > 0
  }
  for (const nota of notas) lineas.push(nota)
  if (completa) lineas.push(COMO_CORREGIR)
  else if (tanda.length) lineas.push('Si algo está mal, contéstame con el dato correcto.')
  return lineas.filter(Boolean).join('\n')
}

// ── Correcciones por texto ──────────────────────────────────────────────────

// Textos como "" y números como null cuando no se mencionan: así el esquema
// queda bajo el límite de campos con dos tipos de las salidas estructuradas.
const CorreccionModelo = z.object({
  intencion: z.enum(['correccion', 'cortesia', 'estado', 'otro']).describe(
    'correccion: corrige o agrega algún dato de la carga. '
    + 'cortesia: agradece, saluda, se despide, confirma que todo está bien o no dice nada que pida respuesta. '
    + 'estado: pregunta si su foto o carga ya quedó o llegó. '
    + 'otro: pregunta cómo usar el bot o algo distinto.'),
  litros: z.number().nullable(),
  importe: z.number().nullable().describe('Total en pesos'),
  kilometraje: z.number().nullable(),
  despacho: z.string().describe('Número de despacho o ticket; "" si no lo menciona'),
  fecha: z.string().describe('YYYY-MM-DD; "" si no la menciona'),
  hora: z.string().describe('HH:MM 24 h; "" si no la menciona'),
  producto: z.enum(['Diesel', 'Magna', 'Premium', '']),
  vale_folio: z.string().describe('Número de vale, ej. "SV-0020" o "0020"; "" si no lo menciona'),
  ticket: z.number().int().describe('Si dice de cuál de los tickets de la lista habla ("ticket 2", "el segundo"): 1, 2 o 3. '
    + '0 si no lo dice. Un número largo es un despacho, no esto'),
  nota: z.string().describe('Si además de los datos cuenta un hecho que no cabe en los campos (una falla de la bomba, por qué cargó de más), '
    + 'ese hecho en una frase, aunque también corrija datos. Nunca repitas ni expliques la corrección misma: '
    + 'si solo corrige datos, ""'),
})

/** Lo que dijo el chofer, ya limpio. */
interface Interpretado { intencion: 'correccion' | 'cortesia' | 'estado' | 'otro'; cambios: CorreccionCaptura; ticket: number }

/** Interpreta un texto con el modelo. Null si no quiso contestar. */
async function interpretar(
  texto: string, carga: CargaChofer | null, opciones: { timeout: number; maxRetries: number },
): Promise<Interpretado | null> {
  // Con lo leído y lo que falta a la vista, "es 38968" o "el kilometraje
  // 38968" se entienden aunque no digan "km".
  let contexto = 'No hay una foto reciente de este chofer.'
  if (carga) {
    const tickets = carga.fotos.filter(esTicket)
    const f = faltantes(carga.fotos)
    const km = [...tickets, ...carga.fotos.filter((c) => c.lectura.contenido !== 'tablero')]
      .map((c) => lecturaEfectiva(c).kilometraje).find((x) => x != null)
    contexto = `Lo leído de su última carga: ${renglonesDeTickets(tickets).join('; ') || 'aún sin ticket'}; `
      + `km ${km ?? 'no leído'}; vale ${valeDe(carga.fotos) ?? 'no leído'}. `
      + (f.length ? `Le falta: ${f.map((x) => NOMBRE_FALTANTE[x]).join(', ')}. ` : 'No le falta nada. ')
      + (f.length > 1 ? 'Como falta más de un dato, un número sin decir qué es NO es corrección. ' : '')
  }
  const r = await anthropic().messages.parse({
    model: modelo(),
    max_tokens: 4000,
    output_config: { effort: 'low', format: zodOutputFormat(CorreccionModelo) },
    system: `Un chofer de Transportes Kora mandó la foto de un ticket de combustible y ahora escribe por WhatsApp. `
      + `Si corrige o agrega datos de esa carga, extráelos; deja vacío (o null) lo que no mencione. `
      + `"km", "kilometraje" u "odómetro" es el kilometraje. Hoy es ${fechaMexico()}. ${contexto} `
      + `Si solo saluda, agradece, se despide o dice que todo está bien, es cortesia y no corrección.`,
    messages: [{ role: 'user', content: texto.slice(0, 1000) }],
  }, opciones)
  const k = r.parsed_output
  if (r.stop_reason === 'refusal' || !k) return null

  const cambios: CorreccionCaptura = {}
  if (k.litros != null && k.litros > 0) cambios.litros = Math.round(k.litros * 1000) / 1000
  if (k.importe != null && k.importe > 0) cambios.importe = Math.round(k.importe * 100) / 100
  if (k.kilometraje != null && k.kilometraje > 0) cambios.kilometraje = Math.round(k.kilometraje * 10) / 10
  const desp = k.despacho.replace(/[^A-Za-z0-9-]/g, '')
  if (desp) cambios.despacho = desp.slice(0, 30)
  if (/^\d{4}-\d{2}-\d{2}$/.test(k.fecha) && k.fecha <= fechaMexico()) cambios.fecha = k.fecha
  if (/^([01]\d|2[0-3]):[0-5]\d$/.test(k.hora)) cambios.hora = k.hora
  if (k.producto) cambios.producto = k.producto
  const vale = k.vale_folio.toUpperCase().replace(/[^A-Z0-9-]/g, '')
  if (vale) cambios.vale_folio = vale.slice(0, 30)
  if (k.nota.trim()) cambios.nota = k.nota.trim().slice(0, 300)
  return { intencion: k.intencion, cambios, ticket: k.ticket }
}

/** El vale de estas fotos: el registrado o, si no, el que se leyó. */
const valeDe = (fotos: Captura[]): string | null =>
  fotos.find((c) => c.vale_folio)?.vale_folio ?? fotos.find((c) => c.vale_numero)?.vale_numero ?? null

/** "?", "¿¿??": quiere saber si llegó su carga. */
const esPregunta = (texto: string) => texto.includes('?') && !/[\p{L}\p{N}]/u.test(texto)

/** Cuánto se espera a las fotos que aún se están leyendo, antes de atender un texto. */
const ESPERA_FOTOS_MS = 14_000

/**
 * Espera a que se cierre la tanda del chofer. Un "km 99111" escrito mientras se
 * lee la foto de la carga nueva se le ponía a la carga anterior, que era la
 * única a la vista. False si las fotos siguen leyéndose.
 */
async function esperarFotos(tel: string): Promise<boolean> {
  const hasta = Date.now() + ESPERA_FOTOS_MS
  let espero = false
  while ((await whatsappRepo.telefonosConTandaAbierta()).has(tel)) {
    if (Date.now() >= hasta) return false
    espero = true
    await new Promise((r) => setTimeout(r, 1000))
  }
  // Recién reclamada: falta que se junten sus fotos.
  if (espero) await new Promise((r) => setTimeout(r, 1500))
  return true
}

/**
 * El km o el vale que dijo, si su última carga ya tiene OTRO. Puede ser una
 * corrección o puede ser de la carga que sigue, que todavía no manda.
 */
function yaTieneOtro({ fotos }: CargaChofer, cambios: CorreccionCaptura): string[] {
  const otros: string[] = []
  const km = cambios.kilometraje
  if (km != null) {
    const suyo = fotos.filter(esTicket).map((c) => lecturaEfectiva(c).kilometraje)
      .find((k) => k != null && Math.round(k) !== Math.round(km))
    if (suyo != null) otros.push(`km ${nKm(suyo)}`)
  }
  const vale = valeDe(fotos)
  if (cambios.vale_folio && vale) {
    const la = letrasDeVale(cambios.vale_folio), lb = letrasDeVale(vale)
    if (numeroDeVale(cambios.vale_folio) !== numeroDeVale(vale) || (la && lb && la !== lb)) otros.push(`vale ${vale}`)
  }
  return otros
}

async function contestarEstado(tel: string): Promise<void> {
  // Sin el límite de 48 h: una carga puede esperar más a su vale.
  const pendiente = await capturasRepo.findUltimaDeTelefono(tel, 60 * 24)
  const falta = pendiente && pedirFotoVale((await cargaAlrededor(tel, pendiente)).fotos)
  await enviarTexto(tel, pendiente
    ? `Sí, tu carga ya está en la oficina para revisarla. ${falta ? `Pero falta ${falta}: mándamela.` : COMO_CORREGIR}`
    : 'No tengo fotos tuyas pendientes de revisar: lo que mandaste antes ya lo revisó la oficina. '
      + 'Si mandaste una hace poco y no te contesté, mándala otra vez.')
}

async function atenderTexto(tel: string, texto: string, editado = false): Promise<void> {
  if (esPregunta(texto)) return contestarEstado(tel)
  // "Gracias", "Todo bien", "Buena noche": ni modelo ni respuesta.
  if (esCortesia(texto) && !/[👎❌]/u.test(texto)) {
    return atenderCortesia(tel, await capturasRepo.findUltimaDeTelefono(tel))
  }
  if (!await esperarFotos(tel)) {
    await enviarTexto(tel, 'Todavía estoy leyendo tus fotos. Cuando te conteste, mándame el dato otra vez.')
    return
  }
  const carga = await cargaDelChofer(tel)
  const captura = carga?.ultima ?? null
  if (esCortesia(texto)) {
    await enviarTexto(tel, carga ? COMO_CORREGIR : AYUDA)
    return
  }

  // Un número solo: va al dato que falta, si falta uno. No pasa por el modelo.
  const valor = numeroSolo(texto)
  if (valor != null) {
    await enviarTexto(tel, await conFotoDelVale(carga, await atenderNumeroSolo(tel, valor, carga, texto)))
    return
  }

  // Lejos del límite de ~45 s de la función: tiene que alcanzar para avisar.
  const k = await interpretar(texto, carga, { timeout: 10_000, maxRetries: 1 })
  if (k?.intencion === 'cortesia') return atenderCortesia(tel, captura)
  if (k?.intencion === 'estado') return contestarEstado(tel)
  if (k?.intencion !== 'correccion') return mandarAyuda(tel)

  const { cambios } = k
  if (!Object.keys(cambios).length) {
    await enviarTexto(tel, 'No entendí qué dato corregir. Escríbelo así: "km 205830" o "litros 116.3".')
    return
  }
  const raro = fueraDeRango(cambios)
  if (raro) {
    await enviarTexto(tel, raro)
    return
  }
  const corrige = editado || DICE_CORREGIR.test(texto)
  const soloKm = cambios.kilometraje != null
    && Object.keys(cambios).every((c) => c === 'kilometraje' || c === 'nota')
  if (soloKm && !corrige && DICE_SIGUIENTE.test(texto)) {
    await enviarTexto(tel, await aplicarKmSuelto(tel, cambios.kilometraje!, true))
    return
  }
  // Solo el km, y su última carga ya es vieja: es el de la siguiente.
  const horas = captura ? (Date.now() - new Date(captura.creado_en).getTime()) / 3_600_000 : Infinity
  if (soloKm && (corrige || horas > HORAS_KM_CORRIGE)) {
    await enviarTexto(tel, await aplicarKm(tel, cambios.kilometraje!, carga, corrige))
    return
  }
  // Ya tiene otro km u otro vale y no dijo que corrige: antes se cambiaba sin
  // preguntar, y si era de la carga siguiente se echaba a perder la anterior.
  const otros = carga && !corrige ? yaTieneOtro(carga, cambios) : []
  if (carga && otros.length) {
    const dicho = texto.trim().replace(/\s+/g, ' ').slice(0, 120)
    await enviarTexto(tel, `Tu última carga${describir(carga)} ya tiene ${otros.join(' y ')}, y no le he cambiado nada.\n`
      + `- Si la quieres corregir, contéstame "corregir ${dicho}".\n`
      + (soloKm
        ? `- Si es de la carga que sigue, contéstame "siguiente km ${cambios.kilometraje}".`
        : '- Si es de la carga que sigue, mándame primero sus fotos y luego escríbeme el dato.'))
    return
  }
  if (soloKm) {
    await enviarTexto(tel, await aplicarKm(tel, cambios.kilometraje!, carga, true))
    return
  }
  if (!carga) {
    await enviarTexto(tel, `No tengo fotos tuyas pendientes de revisar. ${AYUDA}`)
    return
  }
  // La corrección del chofer se guarda tal cual; quien aprueba ve qué cambió.
  await enviarTexto(tel, await conFotoDelVale(carga, await corregirCarga(tel, carga, cambios, k.ticket)))
}

// ── Diagnóstico ─────────────────────────────────────────────────────────────

/**
 * Revisa la configuración: qué variables faltan, y si el token y el número
 * sirven (pregunta a Meta por el número). No muestra ningún secreto.
 */
export async function diagnostico(probarEnvio = false) {
  // Prueba en vivo que la bitácora se pueda escribir, con el error si no.
  let bitacoraEnBase = 'ok'
  try {
    await whatsappRepo.anotarEvento('prueba', 'Prueba de escritura desde el diagnóstico', true)
  } catch (err) {
    bitacoraEnBase = `FALLA: ${(err as Error).message}`
  }
  // Y, si se pide, un mensaje de verdad al último que le escribió al bot.
  let envio: unknown = 'no se probó (agrega ?probar_envio=1)'
  if (probarEnvio) {
    const tel = await whatsappRepo.ultimoTelefono()
    if (!tel) {
      envio = 'nadie le ha escrito al bot todavía'
    } else {
      const r = await graphFetch(`${graph()}/${env('WHATSAPP_PHONE_NUMBER_ID')}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: `52${tel}`, type: 'text',
          text: { body: 'Prueba del diagnóstico del bot ✅' } }),
      })
      envio = { a: finDe(tel), http: r.status, respuesta_de_meta: await r.json().catch(() => null) }
    }
  }
  const variables = Object.fromEntries(
    ['WHATSAPP_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN',
     'WHATSAPP_GRAPH_VERSION', 'ANTHROPIC_API_KEY']
      .map((k) => [k, env(k) ? 'configurada' : 'FALTA']),
  )
  let numero: unknown = 'sin revisar'
  if (env('WHATSAPP_TOKEN') && env('WHATSAPP_PHONE_NUMBER_ID')) {
    try {
      const r = await graphFetch(`${graph()}/${env('WHATSAPP_PHONE_NUMBER_ID')}?fields=display_phone_number,verified_name`)
      numero = r.ok ? await r.json() : `Meta respondió HTTP ${r.status}: ${await r.text()}`
    } catch (err) {
      numero = `No se pudo preguntar a Meta: ${(err as Error).message}`
    }
  }
  return {
    variables,
    version_graph: graph(),
    bitacora_en_base: bitacoraEnBase,
    prueba_de_envio: envio,
    numero_del_bot: numero,
    // De la base: lo que pasó en cualquier instancia.
    mensajes: await whatsappRepo.ultimos(40).catch((err) => `No se pudo leer whatsapp_mensajes: ${(err as Error).message}`),
    eventos_de_esta_instancia: eventos(),
    nota: 'Los eventos viven en memoria: se borran si la API se reinicia. '
      + 'Si no aparece ningún "mensaje" después de escribirle al bot, Meta no está llegando '
      + '(campo messages sin suscribir) o la firma no coincide (WHATSAPP_APP_SECRET).',
  }
}
