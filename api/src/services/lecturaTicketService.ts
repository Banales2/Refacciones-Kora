import Anthropic from '@anthropic-ai/sdk'
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod'
import { z } from 'zod'
import * as gasolinerasRepo from '../repositories/gasolinerasRepo'
import { AppError, ValidationError } from '../shared/errors'
import { fechaMexico } from '../shared/fechaMexico'
import { KM_MAX } from '../schemas/common'

/**
 * Lee la foto del ticket de la bomba y devuelve sus datos para LLENAR el
 * formulario de la recarga. No guarda nada: quien captura revisa, completa
 * chofer y vale, y guarda por el camino de siempre, con todas sus validaciones.
 *
 * Lo que trae el ticket y la factura no: la hora y el número de despacho. El
 * despacho es con lo que el renglón de la factura casa exacto (migración 082).
 *
 * Cada campo puede venir null: lo que no se lee con claridad se deja vacío en
 * vez de adivinarlo. Un número inventado que nadie revisa es peor que un campo
 * en blanco que obliga a mirar el papel.
 */

// Lo que se le pide al modelo. Todo nullable: es la forma de decir "no se ve".
const LecturaModelo = z.object({
  es_ticket_combustible: z.boolean()
    .describe('true si la imagen es un ticket o comprobante de una carga de combustible en bomba'),
  fecha: z.string().nullable().describe('Fecha de la carga, YYYY-MM-DD'),
  hora: z.string().nullable().describe('Hora de la carga, HH:MM en 24 horas'),
  litros: z.number().nullable().describe('Litros despachados, con todos los decimales impresos'),
  importe: z.number().nullable().describe('Total pagado en pesos, con IVA'),
  precio_litro: z.number().nullable().describe('Precio por litro impreso'),
  producto: z.enum(['Diesel', 'Magna', 'Premium']).nullable()
    .describe('Diesel; Magna = gasolina regular/verde; Premium = roja'),
  despacho: z.string().nullable()
    .describe('Número de la venta: "Secuencia" o "Ticket"/"No. TICKET", tal como está impreso'),
  permiso_cre: z.string().nullable()
    .describe('Permiso de la CRE de la estación, p. ej. PL/12345/EXP/ES/2016'),
  estacion: z.string().nullable().describe('Nombre comercial o razón social de la estación'),
  kilometraje: z.number().nullable()
    .describe('Kilometraje u odómetro del ticket, o el escrito a mano en el vale de la empresa; null si no aparece'),
  placas: z.string().nullable().describe('Placas si el ticket las trae impresas'),
  vale_folio: z.string().nullable()
    .describe('Folio impreso del vale de gasolina de Transportes Kora Express si aparece en la foto, p. ej. "SV-0020"'),
  dudas: z.array(z.string())
    .describe('Campos que se leyeron con duda (borrosos, cortados, tapados), con una frase corta cada uno'),
})

// Ajustadas con tickets reales de noviembre de 2026 (Vázquez, Servigaso,
// Dakota). El despacho es el número que la factura trae en `NoIdentificacion`
// después del permiso, comprobado contra los XML: en Vázquez es la
// "Secuencia" y en Servigaso el "Ticket". En Dakota se toma el "No. TICKET" y
// no el "FOLIO CARGA"; falta confirmarlo contra una factura suya.
const INSTRUCCIONES = `Lees fotos de tickets de bombas de gasolineras mexicanas para capturar cargas de combustible de la flotilla de Transportes Kora Express. Las fotos llegan por WhatsApp: a veces chuecas, arrugadas o con el vale de la empresa y el tablero del vehículo en la misma toma.

Extrae solo lo que está impreso o escrito. Si un dato no aparece, está cortado o no se distingue con certeza, devuélvelo como null; no lo deduzcas ni lo calcules (si faltan los litros, no los saques de importe entre precio).

"dudas" es solo para lo que SÍ aparece pero no se lee con certeza (borroso, cortado, tapado por un dedo), en una frase corta. No anotes lo que el ticket simplemente no trae (muchos no traen km, placas ni vale) ni expliques de dónde tomaste un dato que se leyó bien.

- despacho: el número de la venta. Se imprime como "Secuencia" (Gasolinera Vázquez) o como "Ticket" / "No. TICKET" (Servigaso, Dakota y otras). No uses "Folio carga", "Bomba", "Autorizado", "Auth", "Referencia", "Cuenta", "Estación", "Turno" ni "Atendido por".
- litros: "Cantidad" o "Volumen", con sus tres decimales.
- importe: el total cobrado ("Total" o "Importe"), con IVA.
- fecha: devuélvela como YYYY-MM-DD; viene como 19/11/2026, 24-11-2026 o 27/nov./2026. hora: en 24 horas; "05:47:20 PM" es 17:47. Si no trae AM/PM ya está en 24 horas ("6:20:47" es 06:20, "16:20:08" es 16:20).
- producto: "DIESEL 34006" o "Diesel 34006" es Diesel (34006 es la clave del producto, no un folio). PREMIUM es Premium; MAGNA o regular es Magna.
- permiso_cre: aparece como "Permiso CRE: PL/11284/EXP/ES/2015" o solo "PL/4102/EXP/ES/2015". Algunas estaciones no lo imprimen: déjalo null.
- estacion: el nombre de la gasolinera, p. ej. "Gasolinera Vazquez", "Servigaso Flogas Las Juntas", "Gasolinera Dakota de Occidente".
- kilometraje: el del ticket ("Kilometraje: 0000075295" es 75295; "Odometro 205803"). Ignora "Rendimiento" y "Rend". Si el ticket no lo trae pero el vale de la empresa tiene "KILOMETROS" escrito a mano, usa ese y anótalo en dudas. No lo leas del tablero del vehículo.
- placas: las impresas en el ticket junto a "Placas". Si lo impreso no parece una placa (solo dígitos, como "00016140"), null.
- vale_folio: si aparece el vale de gasolina de Transportes Kora Express (papel azul con "VALE DE GASOLINA"), su folio impreso en rojo junto a "Nº": "SV Nº 0020" es "SV-0020". Si solo se ve el número (el vale está tapado), devuelve solo el número, p. ej. "0095".

Si la imagen no es un ticket de combustible, marca es_ticket_combustible en false y deja todo lo demás en null.`

export interface LecturaTicket {
  fecha:         string | null
  hora:          string | null
  litros:        number | null
  importe:       number | null
  producto:      'Diesel' | 'Magna' | 'Premium' | null
  despacho:      string | null
  kilometraje:   number | null
  placas:        string | null
  /** Folio del vale si salió en la foto: "SV-0020", o solo "0095" si estaba tapado. */
  vale_folio:    string | null
  estacion:      string | null
  permiso_cre:   string | null
  /** La gasolinera del catálogo con ese permiso, si la hay. */
  gasolinera_id: number | null
  /** Lo que conviene revisar contra el papel antes de guardar. */
  avisos:        string[]
}

export const MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const
export type MediaType = typeof MEDIA_TYPES[number]

/**
 * El modelo que lee. Haiku basta para un ticket y cuesta una fracción; si con
 * algún formato no alcanza, se cambia en la variable de la Static Web App
 * (p. ej. `claude-sonnet-5-5` u `claude-opus-5-5`) sin tocar código.
 */
function modelo(): string {
  return process.env.TICKET_MODEL?.trim() || 'claude-haiku-5-5'
}

let cliente: Anthropic | null = null
function anthropic(): Anthropic {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new AppError(
      'La lectura de tickets no está configurada (falta ANTHROPIC_API_KEY). Captura el ticket a mano.',
      503, 'LECTURA_NO_CONFIGURADA',
    )
  }
  cliente ??= new Anthropic()
  return cliente
}

/**
 * `buscarGasolinera` es para el script de prueba (`scripts/probar-lectura-tickets.js`),
 * que corre sin base de datos; la API usa el catálogo.
 */
export async function leerTicket(
  imagenBase64: string, mediaType: MediaType,
  buscarGasolinera: (permiso: string | null, estacion: string | null) => Promise<number | null> = gasolineraDe,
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
          { type: 'text', text: 'Extrae los datos de este ticket.' },
        ],
      }],
    })
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) {
      throw new AppError('El servicio de lectura está saturado. Intenta en un minuto o captúralo a mano.', 503, 'LECTURA_SATURADA')
    }
    if (err instanceof Anthropic.BadRequestError) {
      throw new ValidationError('No se pudo procesar la imagen. Intenta con otra foto o captúralo a mano.')
    }
    if (err instanceof Anthropic.APIError) {
      throw new AppError('El servicio de lectura no respondió. Captura el ticket a mano.', 502, 'LECTURA_FALLO')
    }
    throw err
  }

  if (respuesta.stop_reason === 'refusal' || !respuesta.parsed_output) {
    throw new ValidationError('No se pudo leer el ticket. Captúralo a mano.')
  }
  const l = respuesta.parsed_output
  if (!l.es_ticket_combustible) {
    throw new ValidationError('La foto no parece un ticket de combustible.')
  }

  return depurar(l, await buscarGasolinera(l.permiso_cre, l.estacion))
}

/**
 * Lo leído pasa por las mismas reglas que el formulario: un valor que el alta
 * rechazaría se deja vacío con su aviso, en vez de llenar un campo que luego
 * truena al guardar.
 */
function depurar(l: z.infer<typeof LecturaModelo>, gasolineraId: number | null): LecturaTicket {
  const avisos = [...l.dudas]

  let fecha = l.fecha && /^\d{4}-\d{2}-\d{2}$/.test(l.fecha) ? l.fecha : null
  if (fecha && fecha > fechaMexico()) {
    avisos.push(`La fecha leída (${fecha}) es futura; revísala.`)
    fecha = null
  }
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

  const despacho = l.despacho?.replace(/[^A-Za-z0-9-]/g, '').slice(0, 30) || null
  const km = l.kilometraje != null && l.kilometraje > 0 && l.kilometraje <= KM_MAX
    ? Math.round(l.kilometraje * 10) / 10 : null

  if (l.permiso_cre && gasolineraId == null) {
    avisos.push(`Ninguna gasolinera del catálogo tiene el permiso ${l.permiso_cre}; elígela a mano.`)
  }
  // Solo letras, números y guion: lo demás ("Nº", espacios) es ruido de la foto.
  const valeFolio = l.vale_folio?.toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 30) || null

  return {
    fecha, hora, litros, importe, producto: l.producto, despacho,
    kilometraje: km, placas: l.placas, vale_folio: valeFolio, estacion: l.estacion, permiso_cre: l.permiso_cre,
    gasolinera_id: gasolineraId, avisos,
  }
}

/** Solo letras y números, en mayúsculas: el permiso se imprime con espacios o sin diagonales. */
function normalizarPermiso(p: string): string {
  return p.toUpperCase().replace(/[^A-Z0-9]/g, '')
}

/** Mayúsculas, sin acentos ni signos: "Gasolinera Vázquez" → "GASOLINERA VAZQUEZ". */
function normalizarNombre(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ')
}

// Palabras que no distinguen a una gasolinera de otra.
const GENERICAS = new Set(['GASOLINERA', 'GASOLINERAS', 'ESTACION', 'SERVICIO', 'SERVICIOS', 'GRUPO', 'DE', 'DEL', 'LA', 'LAS', 'LOS', 'EL', 'SA', 'CV'])

/**
 * La gasolinera del catálogo. Primero por el permiso de la CRE, que es exacto.
 * Algunas estaciones no lo imprimen (Vázquez): entonces por nombre, solo si UNA
 * sola gasolinera del catálogo tiene todas sus palabras distintivas en el
 * nombre leído. Con dos candidatas (dos Servigaso) no se adivina.
 */
async function gasolineraDe(permiso: string | null, estacion: string | null): Promise<number | null> {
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
  const candidatas = gasolineras.filter((g) => {
    const palabras = normalizarNombre(g.nombre).split(/\s+/).filter((w) => w.length > 2 && !GENERICAS.has(w))
    return palabras.length > 0 && palabras.every((w) => leido.includes(` ${w} `))
  })
  return candidatas.length === 1 ? candidatas[0].id : null
}
