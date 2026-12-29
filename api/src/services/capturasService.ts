import * as repo from '../repositories/capturasRepo'
import type { Captura, CorreccionCaptura } from '../repositories/capturasRepo'
import * as recargasService from './recargasService'
import * as conductoresRepo from '../repositories/conductoresRepo'
import * as vehiculosRepo from '../repositories/vehiculosRepo'
import { juntarTableros, juntarTanques, ligarCaptura } from './capturasLigado'
import { calcularAlertas } from './capturasAlertas'
import { cargarSeries } from './seriesVales'
import { letrasDeVale } from '../shared/vales'
import { createHash } from 'crypto'
import { leerTicket, type LecturaTicket, type MediaType } from './lecturaTicketService'
import type { RecargaCreate } from '../schemas/recargaSchema'
import { ConflictError, NotFoundError, ValidationError } from '../shared/errors'
import { type Alcance, soloDeSucursal } from '../shared/alcance'

/**
 * Bandeja de capturas de recarga (migración 083).
 *
 * La foto del ticket o del vale entra aquí ANTES de ser recarga: el vale puede
 * no estar registrado todavía (el encargado tarda un día, rara vez dos), y lo
 * leído no debe perderse mientras tanto. Se liga sola al vale por su número
 * (`capturasLigado`), y una persona —editor, responsable o admin— la revisa y
 * la aprueba: ahí se crea la recarga por el camino de siempre, con todas sus
 * validaciones. La bandeja no se salta nada; solo guarda lo leído.
 */

/**
 * La foto era solo del tablero: el chofer la manda aparte para dar el km
 * (el ticket lo traía en 0, o no lo traía). No es una captura: es un dato para
 * otra. El bot de WhatsApp la atrapa y se la pone a la foto de su ticket; en
 * la oficina, el km se captura al revisar la recarga.
 */
export class FotoDeTablero extends ValidationError {
  constructor(public km: number | null) {
    super(km != null
      ? `Es la foto del tablero (${km.toLocaleString('es-MX')} km). El km se captura al revisar la recarga de ese ticket.`
      : 'Es la foto del tablero, pero no se alcanzó a leer el odómetro.')
  }
}

/** Lee la foto y la deja en la bandeja; intenta ligarla a su vale de una vez. */
export async function crearDesdeFoto(
  imagenBase64: string, mediaType: MediaType,
  quien: {
    creadoPor: string; sucursalId: number | null; origen?: 'app' | 'whatsapp'; telefono?: string | null; conductorId?: number | null
    /** El bot junta el km al cerrar la tanda, con todas sus fotos ya guardadas. */
    enTanda?: boolean
  },
): Promise<Captura> {
  const foto = Buffer.from(imagenBase64, 'base64')
  // La misma foto otra vez (reenviada, o subida por dos personas): se ataja
  // por su huella ANTES de leerla, así que tampoco se paga la lectura.
  const huella = createHash('sha256').update(foto).digest('hex')
  const previa = await repo.findPorHuella(huella)
  if (previa) {
    throw new ConflictError(previa.estado === 'pendiente'
      ? 'Esta foto ya está en la bandeja.'
      : `Esta foto ya se registró en la recarga ${previa.recarga_id}.`)
  }
  const lectura = await leerTicket(imagenBase64, mediaType)
  // El tablero se guarda solo si llegó por WhatsApp y se leyó el km: ahí se
  // sabe de qué chofer es y se junta con su ticket (`juntarTableros`). En la
  // oficina no se sabe de quién es; el km se captura al revisar.
  const esWhatsapp = quien.origen === 'whatsapp' && !!quien.telefono
  if (lectura.contenido === 'tablero' && (!esWhatsapp || lectura.kilometraje == null)) {
    throw new FotoDeTablero(lectura.kilometraje)
  }
  // La sucursal de una foto de WhatsApp, por las letras del vale o por la
  // gasolinera: así la ve su responsable aunque el vale no esté registrado.
  let sucursalId = quien.sucursalId ?? lectura.sucursal_id
  if (sucursalId == null && esWhatsapp) {
    const series = await cargarSeries()
    sucursalId = series.sucursalDeLetras(
      letrasDeVale(lectura.vale_folio) ?? series.letrasDeGasolinera(lectura.gasolinera_id))
  }
  const id = await repo.create({
    creadoPor:   quien.creadoPor,
    origen:      quien.origen ?? 'app',
    telefono:    quien.telefono ?? null,
    // El chofer: el del teléfono (WhatsApp) o el que se reconoció en el vale.
    // Al ligarse, manda el del vale registrado.
    conductorId: quien.conductorId ?? lectura.conductor_id,
    sucursalId,
    lectura,
    valeNumero:  lectura.vale_folio,
    foto,
    fotoTipo:    mediaType,
    fotoHash:    huella,
  })
  // En una tanda del bot no se junta ni se liga nada todavía: las demás fotos
  // aún se están leyendo, y lo único a la vista es la carga ANTERIOR del chofer
  // (su ticket tomaba ese vale si se leía antes que el suyo). Se hace al
  // cerrar la tanda (`whatsappService.contestarTanda`).
  if (quien.enTanda) return (await repo.findById(id))!
  await ligarCaptura((await repo.findById(id))!)
  // Otro tanque de la misma carga: la foto sin vale se junta con la que lo
  // trae, sea esta la que llegó primero o la segunda.
  await juntarTanques()
  // El km del tablero con el ticket del mismo chofer, llegue antes o después.
  if (esWhatsapp) await juntarTableros(quien.telefono!)
  return (await repo.findById(id))!
}

/**
 * Un km que el chofer escribió antes de mandar el ticket. Se guarda como una
 * captura de tablero sin foto, en la base y no en memoria: la API corre en
 * varias instancias y se reinicia, y el ticket puede caer en otra. Se junta
 * con su ticket como la foto del tablero (`juntarTableros`).
 */
export async function crearKmSuelto(
  telefono: string, conductorId: number | null, km: number, paraSiguiente = false,
): Promise<Captura> {
  const lectura: LecturaTicket = {
    contenido: 'tablero', tickets_en_foto: 0, fecha: null, hora: null, litros: null, importe: null,
    producto: null, despacho: null, kilometraje: km, placas: null, estacion: null, permiso_cre: null,
    gasolinera_id: null, vale_folio: null, vale_fecha: null, vale_chofer: null, vale_sucursal: null, vale_placas: null,
    conductor_id: null, vehiculo_id: null, vehiculo_label: null, sucursal_id: null,
    avisos: ['Km que el chofer escribió por WhatsApp (sin foto del tablero).'],
    ...(paraSiguiente ? { para_siguiente: true } : {}),
  }
  const id = await repo.create({
    creadoPor: `whatsapp:${telefono}`, origen: 'whatsapp', telefono, conductorId, sucursalId: null,
    lectura, valeNumero: null, foto: null, fotoTipo: null, fotoHash: null,
  })
  await juntarTableros(telefono)
  return (await repo.findById(id))!
}

/** Las pendientes que le tocan a quien pregunta. */
export async function pendientes(alcance: Alcance): Promise<Captura[]> {
  // Las alertas se calculan con TODAS las pendientes, no solo las visibles: una
  // foto repetida subida desde otra sucursal sigue siendo repetida.
  const todas = await repo.findPendientes()
  await calcularAlertas(todas)
  return soloDeSucursal(todas, alcance)
}

async function exigir(id: number, alcance: Alcance): Promise<Captura> {
  const c = await repo.findById(id)
  // Fuera de su sucursal, como si no existiera: igual que con los vehículos.
  if (!c || soloDeSucursal([c], alcance).length === 0) throw new NotFoundError('Captura')
  return c
}

export async function foto(id: number, alcance: Alcance) {
  await exigir(id, alcance)
  const f = await repo.foto(id)
  if (!f) throw new NotFoundError('Foto')
  return f
}

/**
 * Corrige lo leído. Es como el chofer avisa "el km era 205830" (por WhatsApp,
 * más adelante) y como la oficina arregla un número de vale mal leído. Se
 * guarda aparte de la lectura para que quien aprueba vea qué cambió.
 *
 * Cambiar el número de vale la suelta del vale que tenía y la vuelve a buscar.
 */
export async function corregir(id: number, cambios: CorreccionCaptura, alcance: Alcance): Promise<Captura> {
  const c = await exigir(id, alcance)
  if (c.estado !== 'pendiente') throw new ConflictError('La captura ya se resolvió')
  if (cambios.conductor_id != null && !await conductoresRepo.findById(cambios.conductor_id)) {
    throw new ValidationError('El chofer no existe')
  }
  if (cambios.vehiculo_id != null && !await vehiculosRepo.findById(cambios.vehiculo_id)) {
    throw new ValidationError('La unidad no existe')
  }
  const correccion: CorreccionCaptura = { ...(c.correccion ?? {}), ...cambios }
  const cambiaVale = cambios.vale_folio !== undefined
    && (cambios.vale_folio ?? null) !== (c.vale_numero ?? null)
  const valeNumero = cambiaVale ? (cambios.vale_folio ?? null) : c.vale_numero
  if (!await repo.corregir(id, correccion, valeNumero, cambiaVale)) {
    throw new ConflictError('La captura ya se resolvió')
  }
  if (cambios.conductor_id != null) await repo.cambiarConductor(id, cambios.conductor_id)
  if (cambiaVale) {
    await ligarCaptura((await repo.findById(id))!)
    // Con número, sus otros tanques ya tienen con quién juntarse.
    await juntarTanques()
  }
  return (await repo.findById(id))!
}

export async function descartar(id: number, motivo: string | null, quien: string, alcance: Alcance): Promise<void> {
  await exigir(id, alcance)
  if (!await repo.descartar(id, motivo, quien)) throw new ConflictError('La captura ya se resolvió')
}

/**
 * Aprueba las capturas de un vale como UNA recarga. La recarga se crea por
 * `recargasService.create`, con sus validaciones (km por fecha, vale libre,
 * producto); la bandeja solo aporta lo leído, ya revisado en la pantalla.
 *
 * Si dos personas aprueban a la vez, el índice de un vale por recarga
 * (migración 079) detiene la segunda antes de que haya dos recargas.
 *
 * `corregidas` es la `corregida_en` de cada captura cuando se abrió la pantalla.
 * Si el chofer corrigió después (el bot ya le dijo "Anotado") o llegó otra foto
 * de la carga, no se aprueba con lo viejo: se pide revisar otra vez. Opcional:
 * una pantalla sin actualizar no la manda.
 */
export async function aprobar(
  ids: number[], vehiculoId: number, recarga: RecargaCreate, quien: string, alcance: Alcance,
  corregidas?: Record<string, string | null>,
) {
  const unicos = [...new Set(ids)]
  const capturas = await Promise.all(unicos.map((id) => exigir(id, alcance)))
  for (const c of capturas) {
    if (c.estado !== 'pendiente') throw new ConflictError('Una de las capturas ya se resolvió')
    if (c.vale_id == null) throw new ValidationError('Una de las capturas todavía no tiene vale')
    if (c.vale_id !== recarga.vale_id) {
      throw new ValidationError('Las capturas son de otro vale que el de la recarga')
    }
  }
  if (corregidas) {
    const cuando = (f: string | Date | null | undefined) => (f ? new Date(f).getTime() : null)
    if (capturas.some((c) => cuando(c.corregida_en) !== cuando(corregidas[c.id]))) {
      throw new ConflictError('El chofer o la oficina corrigió esta carga mientras la revisabas. Actualízala y revisa los datos.')
    }
    const delVale = (await repo.findPendientes()).filter((c) => c.vale_id === recarga.vale_id && !unicos.includes(c.id))
    if (soloDeSucursal(delVale, alcance).length) {
      throw new ConflictError('Llegó otra foto de esta carga mientras la revisabas. Actualízala y revisa los datos.')
    }
  }
  const creada = await recargasService.create(vehiculoId, recarga, quien)
  await repo.aprobar(unicos, creada.id, quien)
  return creada
}
