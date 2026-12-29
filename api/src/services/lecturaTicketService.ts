import Anthropic from '@anthropic-ai/sdk'
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod'
import { z } from 'zod'
import * as gasolinerasRepo from '../repositories/gasolinerasRepo'
import * as conductoresRepo from '../repositories/conductoresRepo'
import * as sucursalesRepo from '../repositories/sucursalesRepo'
import * as vehiculosRepo from '../repositories/vehiculosRepo'
import { AppError, ValidationError } from '../shared/errors'
import { fechaMexico } from '../shared/fechaMexico'
import { KM_MAX } from '../schemas/common'

/**
 * Lee la foto de un ticket de la bomba, de un vale de gasolina de la empresa, o
 * de los dos juntos —los choferes mandan por WhatsApp una foto de cada uno, o
 * una de ambos— y devuelve sus datos para LLENAR un formulario: el de la
 * recarga o el del vale. No guarda nada: quien captura revisa y guarda por el
 * camino de siempre, con todas sus validaciones.
 *
 * Lo que trae el ticket y la factura no: la hora y el número de despacho. El
 * despacho es con lo que el renglón de la factura casa exacto (migración 082).
 *
 * Cada campo puede venir null: lo que no se lee con claridad se deja vacío en
 * vez de adivinarlo. Un número inventado que nadie revisa es peor que un campo
 * en blanco que obliga a mirar el papel. Lo mismo con el catálogo: chofer,
 * unidad, sucursal y gasolinera solo se proponen si coincide UNO.
 */

/**
 * La foto no trae ticket, vale ni tablero. `queEs` es lo que se ve ("una
 * llanta"), para que quien la mandó sepa cuál foto fue; puede ser simplemente
 * una foto que no venía al caso.
 */
export class FotoNoUtil extends ValidationError {
  constructor(public queEs: string | null) {
    super(`La foto${queEs ? ` (${queEs})` : ''} no parece un ticket de combustible, un vale de gasolina ni el tablero.`)
  }
}

// Lo que se le pide al modelo. Los textos vienen como "" cuando no se ven, y
// solo los números como null: las salidas estructuradas admiten a lo más 16
// campos que acepten dos tipos ("string o null"), y con los del vale eran 17
// —el API respondía 400 a cualquier foto—. `texto()` los vuelve null.
const LecturaModelo = z.object({
  contenido: z.enum(['ticket', 'vale', 'ambos', 'tablero', 'otro'])
    .describe('ticket = solo el ticket de la bomba; vale = solo el vale de la empresa; ambos; '
      + 'tablero = solo el tablero u odómetro del vehículo; otro = ninguno'),
  tickets_en_foto: z.number().int()
    .describe('Cuántos tickets de bomba DISTINTOS aparecen en la foto (0 si ninguno)'),
  // ── Del ticket de la bomba ──
  fecha: z.string().describe('Fecha de la carga según el ticket, YYYY-MM-DD'),
  hora: z.string().describe('Hora de la carga, HH:MM en 24 horas'),
  litros: z.number().nullable().describe('Litros despachados según el ticket, con todos los decimales impresos'),
  importe: z.number().nullable().describe('Total pagado en pesos según el ticket, con IVA'),
  precio_litro: z.number().nullable().describe('Precio por litro impreso'),
  producto: z.enum(['Diesel', 'Magna', 'Premium', ''])
    .describe('Del ticket; si no hay ticket, la casilla marcada en el vale'),
  despacho: z.string()
    .describe('Número de la venta: "Secuencia" o "Ticket"/"No. TICKET", tal como está impreso'),
  permiso_cre: z.string()
    .describe('Permiso de la CRE de la estación, p. ej. PL/12345/EXP/ES/2016'),
  estacion: z.string().describe('Nombre comercial o razón social de la estación'),
  kilometraje: z.number().nullable()
    .describe('Kilometraje u odómetro del ticket, o el escrito a mano en el vale; null si no aparece'),
  placas: z.string().describe('Placas impresas en el ticket'),
  // ── Del vale de gasolina de la empresa ──
  vale_folio: z.string()
    .describe('Folio impreso en rojo del vale, p. ej. "SV-0020"; solo el número si las letras están tapadas'),
  vale_fecha: z.string().describe('Fecha escrita en el vale, YYYY-MM-DD'),
  vale_sucursal: z.string().describe('Sucursal impresa en el vale, p. ej. "Vallarta"'),
  vale_chofer: z.string().describe('Nombre del chofer escrito en el vale'),
  vale_placas: z.string().describe('Placas escritas en el vale'),
  vale_serie: z.string().describe('"No. SERIE" escrito en el vale'),
  dudas: z.array(z.string())
    .describe('Datos que aparecen pero no se leen con certeza, con una frase corta cada uno'),
  que_es: z.string()
    .describe('Solo si contenido es "otro": qué se ve en la foto, en pocas palabras (p. ej. "una llanta", '
      + '"una captura de pantalla", "una factura"); "" en los demás casos'),
})

// Ajustadas con fotos reales de noviembre de 2026 (Vázquez, Servigaso,
// Dakota). El despacho es el número que la factura trae en `NoIdentificacion`
// después del permiso, comprobado contra los XML: en Vázquez es la
// "Secuencia" y en Servigaso el "Ticket". En Dakota se toma el "No. TICKET" y
// no el "FOLIO CARGA"; falta confirmarlo contra una factura suya.
const INSTRUCCIONES = `Lees fotos que los choferes de Transportes Kora Express mandan por WhatsApp de sus cargas de combustible. Una foto puede traer el ticket de la bomba de la gasolinera, el vale de gasolina de la empresa (papel azul que dice "VALE DE GASOLINA"), o los dos. A veces vienen chuecas, arrugadas, con un dedo encima o con el tablero del vehículo atrás.

Extrae solo lo que está impreso o escrito. Si un dato no aparece, está cortado o no se distingue con certeza, devuélvelo vacío: "" si es texto, null si es número; no lo deduzcas ni lo calcules (si faltan los litros, no los saques de importe entre precio). Los campos del ticket se llenan solo con el ticket, y los vale_* solo con el vale: no copies uno en otro.

"dudas" es solo para lo que SÍ aparece pero no se lee con certeza (borroso, cortado, tapado), en una frase corta. No anotes lo que la foto simplemente no trae ni expliques de dónde tomaste un dato que se leyó bien.

Del ticket de la bomba:
- despacho: el número de la venta. Se imprime como "Secuencia" (Gasolinera Vázquez) o como "Ticket" / "No. TICKET" (Servigaso, Dakota y otras). No uses "Folio carga", "Bomba", "Autorizado", "Auth", "Referencia", "Cuenta", "Estación", "Turno" ni "Atendido por".
- litros: "Cantidad" o "Volumen", con sus tres decimales. importe: el total cobrado ("Total" o "Importe"), con IVA.
- fecha: como YYYY-MM-DD; viene como 19/11/2026, 24-11-2026 o 27/nov./2026. hora: en 24 horas; "05:47:20 PM" es 17:47. Si no trae AM/PM ya está en 24 horas ("6:20:47" es 06:20).
- producto: "DIESEL 34006" es Diesel (34006 es la clave del producto, no un folio). PREMIUM es Premium; MAGNA o regular es Magna. Si no hay ticket, toma la casilla marcada en el vale (DIESEL, MAGNA o PREMIUM).
- permiso_cre: "Permiso CRE: PL/11284/EXP/ES/2015" o solo "PL/4102/EXP/ES/2015". Algunas estaciones no lo imprimen: null.
- estacion: el nombre de la gasolinera, p. ej. "Gasolinera Vazquez", "Servigaso Flogas Las Juntas", "Gasolinera Dakota de Occidente".
- kilometraje: el del ticket ("Kilometraje: 0000075295" es 75295; "Odometro 205803"). Ignora "Rendimiento" y "Rend". Un kilometraje en 0 o en puros ceros ("0000000000") es que el despachador no lo capturó: cuenta como que el ticket NO lo trae. Si el ticket no lo trae (o no hay ticket) y el vale tiene "KILOMETROS" escrito a mano, usa ese. Si la foto trae ticket o vale, no lo leas del tablero del vehículo que salga atrás.

Foto del tablero: a veces el chofer manda aparte la foto del tablero para dar el kilometraje. Muchas fotos de ticket se toman frente al tablero: si en la foto aparece un ticket de bomba (aunque el tablero se vea atrás y bien), contenido es "ticket" o "ambos", NUNCA "tablero". Solo si la foto es del tablero u odómetro SIN ningún ticket ni vale, contenido es "tablero" y kilometraje es el odómetro TOTAL, nunca el parcial (TRIP, TRIP A/B) ni la velocidad. Deja todo lo demás vacío.

Cómo leer el odómetro del tablero:
- El total es el número con MÁS dígitos. El parcial suele ser corto, con decimal y la palabra "km" (ej. "0.0 km" o "Trip 1,405.4 km"): ese no.
- Copia TODOS los dígitos del total, uno por uno, tal como se ven. Cuéntalos: en camiones y trailers el total suele tener 6 o 7 dígitos ("1245743" son 7). No quites ninguno.
- Muchos odómetros son de 7 SEGMENTOS (pantalla amarilla o verde, dígitos hechos de barritas), y la foto suele venir girada, oscura o movida. Lee cada dígito por sus segmentos, no por su silueta: el 7 tiene la barra de ARRIBA y la vertical derecha; el 1 es SOLO la vertical derecha, sin barra arriba. Si ves cualquier barra horizontal arriba de una vertical, es 7, no 1. El 6 tiene la barra de arriba y la de en medio con la curva abajo cerrada; el 5 no tiene la vertical inferior izquierda. Revisa así cada dígito antes de responder.
- Pon punto decimal solo si el tablero lo muestra ("722,284.7 Km"). Si los dígitos van seguidos sin punto ("1245743"), es un número entero: 1245743, no 124574.3.
- placas: las impresas en el ticket junto a "Placas". Si lo impreso no parece una placa (solo dígitos, como "00016140"), null.

Del vale (escrito a mano, salvo el folio y la sucursal):
- vale_folio: el número impreso en rojo junto a "Nº": "SV Nº 0020" es "SV-0020". Si solo se ve el número, devuelve solo el número, p. ej. "0095".
- vale_fecha: la de "FECHA", p. ej. "24/11/26" es 2026-11-24.
- vale_sucursal: la impresa abajo de "VALE DE GASOLINA", p. ej. "SUCURSAL VALLARTA" es "Vallarta".
- vale_chofer: el nombre en "CHOFER". vale_placas: "PLACAS". vale_serie: "No. SERIE".

tickets_en_foto: un trailer carga cada tanque aparte y la bomba imprime un ticket por tanque; a veces salen dos tickets en la misma foto. Cuéntalos. Si hay más de uno, llena los campos del ticket con el que se lea completo y más claro.

contenido: "otro" si la foto no trae ni ticket de combustible, ni vale, ni tablero; entonces deja todo lo demás vacío y en que_es di qué se ve, en pocas palabras y en minúsculas ("una llanta", "una captura de pantalla").`

/** Lo leído, depurado y con lo que se encontró en el catálogo. */
export interface LecturaTicket {
  /** `tablero`: solo el odómetro del vehículo, mandado aparte para dar el km. */
  contenido:     'ticket' | 'vale' | 'ambos' | 'tablero'
  /** Tickets de bomba distintos en la foto. Solo se lee uno: con más, se avisa. */
  tickets_en_foto: number
  fecha:         string | null
  hora:          string | null
  litros:        number | null
  importe:       number | null
  producto:      'Diesel' | 'Magna' | 'Premium' | null
  despacho:      string | null
  kilometraje:   number | null
  placas:        string | null
  estacion:      string | null
  permiso_cre:   string | null
  /** La gasolinera del catálogo con ese permiso (o, sin él, ese nombre), si es una. */
  gasolinera_id: number | null
  /** Folio del vale si salió en la foto: "SV-0020", o solo "0095" si estaba tapado. */
  vale_folio:    string | null
  vale_fecha:    string | null
  vale_chofer:   string | null
  /** Placas escritas a mano en el vale: juntan la foto del vale con sus tickets. */
  vale_placas:   string | null
  vale_sucursal: string | null
  /** Lo del vale encontrado en el catálogo; null si no hubo uno solo. */
  conductor_id:  number | null
  vehiculo_id:   number | null
  vehiculo_label: string | null
  sucursal_id:   number | null
  /** Lo que conviene revisar contra el papel antes de guardar. */
  avisos:        string[]
  /**
   * Solo en una captura de tablero: la captura del ticket al que se le puso su
   * km. La foto del tablero viaja con ese ticket (`capturasLigado`), para que
   * al revisar se vea junto a él como evidencia del km.
   */
  junto_a?:      number
  /**
   * Solo en una captura de tablero: llegó con otras y no se sabe de cuál carga
   * es. No se le pone a ningún ticket por cercanía; lo acomoda la oficina.
   */
  sin_adivinar?: boolean
  /**
   * Solo en un km escrito: el chofer dijo "siguiente km …". No se le pone a
   * ningún ticket que ya hubiera mandado, aunque le falte el km.
   */
  para_siguiente?: boolean
}

/**
 * Dónde se buscan gasolinera, chofer, unidad y sucursal. La API usa la base;
 * el script de prueba (`scripts/probar-lectura-tickets.js`) corre sin ella.
 */
export interface Catalogo {
  gasolinera(permiso: string | null, estacion: string | null): Promise<number | null>
  conductor(nombre: string | null): Promise<number | null>
  vehiculo(placas: string[], serie: string | null): Promise<{ id: number; label: string } | null>
  sucursal(nombre: string | null): Promise<number | null>
}

export const SIN_CATALOGO: Catalogo = {
  gasolinera: async () => null,
  conductor:  async () => null,
  vehiculo:   async () => null,
  sucursal:   async () => null,
}

export const MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const
export type MediaType = typeof MEDIA_TYPES[number]

/**
 * El modelo que lee. Haiku basta para un ticket y cuesta una fracción; si con
 * algún formato no alcanza, se cambia en la variable de la Static Web App
 * (p. ej. `claude-sonnet-5-5` u `claude-opus-5-5`) sin tocar código.
 */
export function modelo(): string {
  return process.env.TICKET_MODEL?.trim() || 'claude-haiku-5-5'
}

let cliente: Anthropic | null = null
/** El cliente de Anthropic. Lanza 503 si falta la clave. Lo comparte el bot de WhatsApp. */
export function anthropic(): Anthropic {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new AppError(
      'La lectura de fotos no está configurada (falta ANTHROPIC_API_KEY). Captúralo a mano.',
      503, 'LECTURA_NO_CONFIGURADA',
    )
  }
  cliente ??= new Anthropic()
  return cliente
}

export async function leerTicket(
  imagenBase64: string, mediaType: MediaType, catalogo: Catalogo = CATALOGO_DB,
): Promise<LecturaTicket> {
  let respuesta
  try {
    respuesta = await anthropic().messages.parse({
      model: modelo(),
      max_tokens: 16000,
      // Leer un ticket no necesita pensar mucho; lo que importa es que responda
      // rápido mientras la persona espera con el formulario abierto.
      output_config: { effort: 'low', format: zodOutputFormat(LecturaModelo) },
      system: INSTRUCCIONES,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mediaType, data: imagenBase64 } },
          { type: 'text', text: 'Extrae los datos de esta foto.' },
        ],
      }],
    })
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) {
      throw new AppError('El servicio de lectura está saturado. Intenta en un minuto o captúralo a mano.', 503, 'LECTURA_SATURADA')
    }
    if (err instanceof Anthropic.BadRequestError) {
      // El detalle va al log de la función: al usuario no le dice nada útil,
      // pero sin él un esquema o un parámetro rechazado parece "foto mala".
      console.error('[leer-ticket] 400 de Anthropic:', err.message)
      throw new ValidationError('No se pudo procesar la imagen. Intenta con otra foto o captúralo a mano.')
    }
    if (err instanceof Anthropic.APIError) {
      throw new AppError('El servicio de lectura no respondió. Captúralo a mano.', 502, 'LECTURA_FALLO')
    }
    throw err
  }

  if (respuesta.stop_reason === 'refusal' || !respuesta.parsed_output) {
    throw new ValidationError('No se pudo leer la foto. Captúralo a mano.')
  }
  const l = respuesta.parsed_output
  if (l.contenido === 'otro') throw new FotoNoUtil(texto(l.que_es))
  if (l.contenido === 'tablero' && l.litros == null && l.importe == null) {
    const km = await leerOdometro(imagenBase64, mediaType)
    if (km !== undefined) l.kilometraje = km
  }
  return depurar(l, catalogo)
}

// ── El odómetro, con un modelo más fuerte ───────────────────────────────────
//
// Haiku lee bien tickets y vales (texto impreso), pero no los odómetros de 7
// segmentos en fotos giradas y oscuras: con un tablero que marcaba 287636
// (diciembre de 2026) leyó 281635 o 281636 en 10 de 10 intentos, también con
// una guía de segmentos en las instrucciones y pensando más; Sonnet lo leyó
// bien las 10. Solo la foto del tablero se vuelve a leer, así que el costo
// extra es poco.

/** El modelo que relee el odómetro. Se cambia sin tocar código con `TABLERO_MODEL`. */
function modeloTablero(): string {
  return process.env.TABLERO_MODEL?.trim() || 'claude-sonnet-5-5'
}

const OdometroModelo = z.object({
  kilometraje: z.number().nullable().describe('El odómetro TOTAL; null si no se alcanza a leer'),
})

const INSTRUCCIONES_ODOMETRO = `Lees el odómetro en la foto del tablero de un camión o trailer.
- El total es el número con MÁS dígitos (suele decir ODO). Nunca el parcial (TRIP, TRIP A/B, con decimal y pocos dígitos) ni la velocidad.
- Copia TODOS los dígitos, uno por uno. En camiones el total suele tener 6 o 7 dígitos.
- Muchos son de 7 segmentos y la foto viene girada, oscura o movida: lee cada dígito por sus segmentos. El 7 tiene barra arriba y vertical derecha; el 1 es solo la vertical derecha. El 6 tiene la vertical inferior izquierda; el 5 no.
- Pon decimal solo si la pantalla lo muestra ("722,284.7"). Dígitos seguidos sin punto son un entero.`

/** El km del tablero según el modelo fuerte; `undefined` si falló (se queda el de la primera lectura). */
async function leerOdometro(imagenBase64: string, mediaType: MediaType): Promise<number | null | undefined> {
  try {
    const r = await anthropic().messages.parse({
      model: modeloTablero(),
      max_tokens: 4000,
      output_config: { effort: 'low', format: zodOutputFormat(OdometroModelo) },
      system: INSTRUCCIONES_ODOMETRO,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mediaType, data: imagenBase64 } },
          { type: 'text', text: '¿Qué marca el odómetro total?' },
        ],
      }],
    })
    if (r.stop_reason === 'refusal' || !r.parsed_output) return undefined
    return r.parsed_output.kilometraje
  } catch (err) {
    console.error('[leer-ticket] relectura del odómetro', err)
    return undefined
  }
}

/** "" (no se vio) → null; lo demás, sin espacios al borde. */
function texto(s: string | null | undefined): string | null {
  const t = s?.trim()
  return t ? t : null
}

/** YYYY-MM-DD válida y no futura; si no, null con su aviso. */
function fechaValida(f: string | null, que: string, avisos: string[]): string | null {
  if (!f || !/^\d{4}-\d{2}-\d{2}$/.test(f)) return null
  if (f > fechaMexico()) {
    avisos.push(`La fecha ${que} (${f}) es futura; revísala.`)
    return null
  }
  return f
}

/** Placas sin guiones ni espacios, en mayúsculas; null si no parece una placa. */
function normalizarPlacas(p: string | null): string | null {
  const s = p?.toUpperCase().replace(/[^A-Z0-9]/g, '') ?? ''
  return s.length >= 5 && s.length <= 10 && /[A-Z]/.test(s) ? s : null
}

/**
 * Lo leído pasa por las mismas reglas que el formulario: un valor que el alta
 * rechazaría se deja vacío con su aviso, en vez de llenar un campo que luego
 * truena al guardar.
 */
async function depurar(crudo: z.infer<typeof LecturaModelo>, catalogo: Catalogo): Promise<LecturaTicket> {
  // Los textos vacíos vuelven a ser null: de aquí en adelante, null es "no se vio".
  const l = {
    ...crudo,
    fecha: texto(crudo.fecha), hora: texto(crudo.hora),
    producto: (texto(crudo.producto) as LecturaTicket['producto']),
    despacho: texto(crudo.despacho), permiso_cre: texto(crudo.permiso_cre),
    estacion: texto(crudo.estacion), placas: texto(crudo.placas),
    vale_folio: texto(crudo.vale_folio), vale_fecha: texto(crudo.vale_fecha),
    vale_sucursal: texto(crudo.vale_sucursal), vale_chofer: texto(crudo.vale_chofer),
    vale_placas: texto(crudo.vale_placas), vale_serie: texto(crudo.vale_serie),
  }
  const avisos = l.dudas.filter((d) => d.trim())
  // Solo se lee un ticket por foto. Con dos (los dos tanques en una toma), el
  // otro se perdería sin avisar.
  const ticketsEnFoto = Math.max(0, Math.round(l.tickets_en_foto ?? 0))
  if (ticketsEnFoto > 1) {
    avisos.push(`La foto trae ${ticketsEnFoto} tickets y solo se leyó uno. `
      + 'Sube una foto de cada ticket, o captura los demás a mano.')
  }
  // Un "tablero" con litros o importe leídos es un ticket tomado frente al
  // tablero: tratarlo como tablero perdería el ticket entero.
  const contenido = (l.contenido === 'tablero' && (l.litros != null || l.importe != null)
    ? 'ticket' : l.contenido) as LecturaTicket['contenido']

  const fecha = fechaValida(l.fecha, 'del ticket', avisos)
  const valeFecha = fechaValida(l.vale_fecha, 'del vale', avisos)
  const hora = l.hora && /^([01]\d|2[0-3]):[0-5]\d$/.test(l.hora) ? l.hora : null

  const litros = l.litros != null && l.litros > 0 && l.litros < 2000
    ? Math.round(l.litros * 1000) / 1000 : null
  const importe = l.importe != null && l.importe > 0
    ? Math.round(l.importe * 100) / 100 : null
  // Litros por precio debe dar el importe; si no, uno de los tres se leyó mal.
  if (litros && importe && l.precio_litro && l.precio_litro > 0) {
    const calculado = litros * l.precio_litro
    if (Math.abs(calculado - importe) > Math.max(2, importe * 0.02)) {
      avisos.push('Litros × precio no da el importe: revisa los tres contra el ticket.')
    }
  }

  // A veces viene con su etiqueta pegada ("Ticket2051022", "Secuencia: 8469891"):
  // se queda el número del final, con su sufijo de guion si lo trae.
  const despachoLimpio = l.despacho?.replace(/[^A-Za-z0-9-]/g, '') ?? ''
  const despacho = (despachoLimpio.match(/\d[\d-]*$/)?.[0] ?? despachoLimpio).slice(0, 30) || null
  const km = l.kilometraje != null && l.kilometraje > 0 && l.kilometraje <= KM_MAX
    ? Math.round(l.kilometraje * 10) / 10 : null

  const gasolineraId = contenido === 'vale' ? null : await catalogo.gasolinera(l.permiso_cre, l.estacion)
  if (l.permiso_cre && gasolineraId == null) {
    avisos.push(`Ninguna gasolinera del catálogo tiene el permiso ${l.permiso_cre}; elígela a mano.`)
  }

  // Solo letras, números y guion: lo demás ("Nº", espacios) es ruido de la foto.
  const valeFolio = l.vale_folio?.toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 30) || null

  // La unidad, por las placas del vale o del ticket, o por la serie del vale.
  // A veces no coinciden entre sí (el vale con las de otra unidad): entonces no
  // se adivina y se avisa.
  const placasVale = normalizarPlacas(l.vale_placas)
  const placasTicket = normalizarPlacas(l.placas)
  // Si el modelo ya lo anotó en sus dudas, no se repite.
  if (placasVale && placasTicket && placasVale !== placasTicket
      && !avisos.some((a) => /placa/i.test(a) && /coincid/i.test(a))) {
    avisos.push(`Las placas del vale (${l.vale_placas}) y las del ticket (${l.placas}) no coinciden.`)
  }
  const serie = l.vale_serie?.replace(/\D/g, '') ?? ''
  const vehiculo = (placasVale || placasTicket || serie.length >= 3)
    ? await catalogo.vehiculo(
        [placasVale, placasTicket].filter((p): p is string => !!p),
        serie.length >= 3 ? serie : null,
      )
    : null

  return {
    contenido, tickets_en_foto: ticketsEnFoto, fecha, hora, litros, importe, producto: l.producto, despacho,
    kilometraje: km, placas: l.placas, estacion: l.estacion, permiso_cre: l.permiso_cre,
    gasolinera_id: gasolineraId,
    vale_folio: valeFolio, vale_fecha: valeFecha, vale_chofer: l.vale_chofer, vale_sucursal: l.vale_sucursal,
    vale_placas: l.vale_placas,
    conductor_id: await catalogo.conductor(l.vale_chofer),
    vehiculo_id: vehiculo?.id ?? null,
    vehiculo_label: vehiculo?.label ?? null,
    sucursal_id: await catalogo.sucursal(l.vale_sucursal),
    avisos,
  }
}

// ── Catálogo en la base ────────────────────────────────────────────────────

/** Solo letras y números, en mayúsculas: el permiso se imprime con espacios o sin diagonales. */
function normalizarPermiso(p: string): string {
  return p.toUpperCase().replace(/[^A-Z0-9]/g, '')
}

/** Mayúsculas, sin acentos ni signos: "Gasolinera Vázquez" → "GASOLINERA VAZQUEZ". */
function normalizarNombre(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ')
}

function palabras(s: string, quitar: Set<string> = new Set()): string[] {
  return normalizarNombre(s).split(/\s+/).filter((w) => w.length > 2 && !quitar.has(w))
}

// Palabras que no distinguen a una gasolinera de otra.
const GENERICAS = new Set(['GASOLINERA', 'GASOLINERAS', 'ESTACION', 'SERVICIO', 'SERVICIOS', 'GRUPO', 'DEL', 'LAS', 'LOS'])

/** Solo si hay exactamente una; con dos candidatas no se adivina. */
function unica<T>(xs: T[]): T | null {
  return xs.length === 1 ? xs[0] : null
}

const CATALOGO_DB: Catalogo = {
  /**
   * Primero por el permiso de la CRE, que es exacto. Algunas estaciones no lo
   * imprimen (Vázquez): entonces por nombre, si UNA sola gasolinera del
   * catálogo tiene todas sus palabras distintivas en el nombre leído.
   */
  async gasolinera(permiso, estacion) {
    const gasolineras = await gasolinerasRepo.findAll()
    if (permiso) {
      const buscado = normalizarPermiso(permiso)
      const g = buscado.length >= 5
        ? gasolineras.find((x) => x.permiso_cre && normalizarPermiso(x.permiso_cre) === buscado)
        : undefined
      if (g) return g.id
    }
    if (!estacion) return null
    const leido = ` ${normalizarNombre(estacion)} `
    return unica(gasolineras.filter((g) => {
      const ps = palabras(g.nombre, GENERICAS)
      return ps.length > 0 && ps.every((w) => leido.includes(` ${w} `))
    }))?.id ?? null
  },

  /**
   * El nombre del vale va escrito a mano y casi nunca igual que en el
   * catálogo ("Victor Manuel Muñoz Mendez" contra "Víctor Muñoz"). Coincide si
   * todas las palabras del más corto están en el más largo, con al menos dos.
   */
  async conductor(nombre) {
    if (!nombre) return null
    const leidas = palabras(nombre)
    if (leidas.length < 2) return null
    const conductores = await conductoresRepo.findAll()
    return unica(conductores.filter((c) => {
      const delCatalogo = palabras(c.nombre)
      const [corto, largo] = delCatalogo.length <= leidas.length ? [delCatalogo, leidas] : [leidas, delCatalogo]
      return corto.length >= 2 && corto.every((w) => largo.includes(w))
    }))?.id ?? null
  },

  /** Por placas primero; si no hay una sola, por los últimos dígitos de la serie. */
  async vehiculo(placas, serie) {
    for (const p of placas) {
      const { porPlacas } = await vehiculosRepo.buscarPorPlacasOSerie(p, null)
      const v = unica(porPlacas)
      if (v) return { id: v.id, label: `${v.marca} ${v.modelo} · ${v.placas || v.serie}` }
    }
    if (!serie) return null
    const v = unica((await vehiculosRepo.buscarPorPlacasOSerie(null, serie)).porSerie)
    return v ? { id: v.id, label: `${v.marca} ${v.modelo} · ${v.placas || v.serie}` } : null
  },

  /** "Vallarta" contra "Sucursal Vallarta" o "Puerto Vallarta". */
  async sucursal(nombre) {
    if (!nombre) return null
    const leidas = palabras(nombre, new Set(['SUCURSAL']))
    if (!leidas.length) return null
    const sucursales = await sucursalesRepo.findAll()
    return unica(sucursales.filter((s) => {
      const ps = palabras(s.nombre, new Set(['SUCURSAL']))
      return leidas.every((w) => ps.includes(w)) || (ps.length > 0 && ps.every((w) => leidas.includes(w)))
    }))?.id ?? null
  },
}
