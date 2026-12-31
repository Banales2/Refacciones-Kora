import * as repo from '../repositories/valesGasolinaRepo'
import type { ValeGasolina } from '../repositories/valesGasolinaRepo'
import type { ValeGasolinaCreate, ValeGasolinaUpdate } from '../schemas/valeGasolinaSchema'
import { FOLIO_VALE, FOLIO_VALE_MENSAJE } from '../schemas/valeGasolinaSchema'
import { AppError, NotFoundError, ConflictError, ValidationError } from '../shared/errors'
import * as archivadoRepo from '../repositories/archivadoRepo'
import * as recargasRepo from '../repositories/recargasRepo'
import * as vehiculosRepo from '../repositories/vehiculosRepo'
import type { RecargaConGasolinera } from '../repositories/recargasRepo'
import { familiaCombustible } from '../shared/combustible'
import { validarKmPorFecha } from './recargasService'
import { alRegistrarVale } from './capturasLigado'

/**
 * Lo que la corrección del vale le cambia a la recarga que lo gastó.
 *
 * El vale es el papel y la recarga copia de él al chofer y la unidad: si el
 * vale se capturó mal, la recarga quedó mal igual, y corregir solo el vale
 * dejaría la carga a nombre de otro chofer o en el tanque de otra unidad. La
 * fecha no se copia: el vale se entrega un día y se gasta otro.
 *
 * Al cambiar de unidad, lo que se cargó se vuelve a decidir: la de Diesel carga
 * Diesel; en la de gasolina se conserva Magna o Premium si ya se sabía; en
 * cualquier otro caso queda sin saberse. Ver la migración 063.
 */
async function cambiosParaLaRecarga(
  recarga: RecargaConGasolinera, data: ValeGasolinaUpdate,
): Promise<repo.CambiosRecargaDelVale | null> {
  const cambios: repo.CambiosRecargaDelVale = { recarga_id: recarga.id }
  if (data.conductor_id !== undefined && data.conductor_id !== recarga.conductor_id) {
    cambios.conductor_id = data.conductor_id
  }
  if (data.vehiculo_id !== undefined && data.vehiculo_id !== recarga.vehiculo_id) {
    cambios.vehiculo_id = data.vehiculo_id
    const familia = familiaCombustible(await recargasRepo.combustibleDelVehiculo(data.vehiculo_id))
    cambios.producto =
      familia === 'diesel' ? 'Diesel'
      : familia === 'gasolina' && (recarga.producto === 'Magna' || recarga.producto === 'Premium') ? recarga.producto
      : null
  }
  return cambios.conductor_id !== undefined || cambios.vehiculo_id !== undefined ? cambios : null
}

// Chofer y vehículo se validan aquí para devolver un 404 con mensaje claro en
// vez de dejar que reviente la restricción de llave foránea con un 500.
export async function validarReferencias(
  conductorId?: number, vehiculoId?: number, sucursalId?: number
): Promise<void> {
  if (sucursalId !== undefined && !(await repo.sucursalExists(sucursalId))) {
    throw new NotFoundError('Sucursal')
  }
  if (conductorId !== undefined && !(await repo.conductorExists(conductorId))) {
    throw new NotFoundError('Chofer')
  }
  if (vehiculoId !== undefined && !(await repo.vehiculoExists(vehiculoId))) {
    throw new NotFoundError('Vehículo')
  }
}

/** Cuentas a cuyo nombre puede registrar un vale quien captura. */
export async function getCuentas(sucursalUsuario: number | null): Promise<repo.CuentaVale[]> {
  return repo.findCuentas(sucursalUsuario)
}

// A nombre de quién queda el vale. Sin elegir, o eligiéndose a sí mismo, es
// quien tiene la sesión. Si eligió a otra cuenta, tiene que ser una de las que
// se le ofrecen: un texto libre dejaría registrar vales a nombre de cualquiera,
// y el correo se toma tal como está en `usuarios` para que los vales de una
// persona no queden repartidos entre dos grafías del mismo correo.
export async function resolverCreador(
  elegido: string | undefined, usuarioSesion: string, sucursalUsuario: number | null,
): Promise<string> {
  if (!elegido || elegido.toLowerCase() === usuarioSesion.toLowerCase()) return usuarioSesion
  const cuenta = (await repo.findCuentas(sucursalUsuario))
    .find((c) => c.email.trim().toLowerCase() === elegido.toLowerCase())
  if (!cuenta) {
    throw new ValidationError('Esa cuenta no puede registrar vales, o no es de tu sucursal')
  }
  return cuenta.email.trim()
}

// Un vale es de alguien si quedó a su nombre (`creado_por`: entregó el papel)
// o si él lo capturó (`capturado_por`). Espejo de `esValePropio` en el frontend.
export function esValePropio(
  vale: Pick<ValeGasolina, 'creado_por' | 'capturado_por'>, usuario: string,
): boolean {
  const u = usuario.trim().toLowerCase()
  return [vale.creado_por, vale.capturado_por].some((c) => !!c && c.trim().toLowerCase() === u)
}

function exigirValePropio(vale: ValeGasolina, usuario: string): void {
  if (!esValePropio(vale, usuario)) {
    throw new AppError('Solo puedes cancelar los vales que entregaste o capturaste', 403, 'FORBIDDEN')
  }
}

export async function getById(id: number): Promise<ValeGasolina> {
  const vale = await repo.findById(id)
  if (!vale) throw new NotFoundError('Vale')
  return vale
}

export async function getAll(incluirArchivados = false): Promise<ValeGasolina[]> {
  return repo.findAll(incluirArchivados)
}

/**
 * Dar un vale por perdido.
 *
 * No borra ni inventa nada: el vale se queda entero y su folio se sigue
 * resolviendo. Lo que cambia es que deja de contarse entre los que hay que
 * perseguir y deja de ofrecerse al capturar una recarga.
 *
 * Un vale ya usado no se archiva: ese papel no se perdió, se gastó, y
 * archivarlo escondería la recarga que cuelga de él.
 *
 * Uno que todavía está en plazo (`creado`) solo lo archiva un admin: el
 * editor archiva lo que ya se dio por perdido, y adelantarse a los tres días es
 * sacar de la lista un papel que todavía puede cargarse esta tarde.
 *
 * `soloPropiosDe`: el responsable archiva solo sus vales —los que quedaron a su
 * nombre o los que él capturó—, que son los papeles por los que tiene que
 * responder. Con las mismas reglas del editor.
 */
export async function archivar(
  id: number, motivo: string | null, esAdmin: boolean, soloPropiosDe?: string,
): Promise<void> {
  const vale = await repo.findById(id)
  if (!vale) throw new NotFoundError('Vale')
  if (soloPropiosDe !== undefined) exigirValePropio(vale, soloPropiosDe)
  if (vale.estado === 'creado' && !esAdmin) {
    throw new AppError(
      `El vale ${vale.folio} todavía está en plazo. Solo un admin puede cancelar ` +
      'un vale sin usar antes de tiempo.',
      403, 'FORBIDDEN',
    )
  }
  if (vale.estado === 'usado') {
    throw new ConflictError(
      `El vale ${vale.folio} ya se usó en una recarga, así que no se puede cancelar. ` +
      'Los vales que se cancelan son los que nadie va a poder cargar.'
    )
  }
  if (!(await archivadoRepo.archivar('vales_gasolina', id, motivo))) {
    throw new ConflictError(`El vale ${vale.folio} ya estaba cancelado`)
  }
}

/** Apareció. Vuelve a la lista y se puede volver a gastar. */
export async function restaurar(id: number, soloPropiosDe?: string): Promise<void> {
  const vale = await repo.findById(id)
  if (!vale) throw new NotFoundError('Vale')
  if (soloPropiosDe !== undefined) exigirValePropio(vale, soloPropiosDe)
  if (!(await archivadoRepo.restaurar('vales_gasolina', id))) {
    throw new ConflictError(`El vale ${vale.folio} no estaba cancelado`)
  }
  // Las fotos que lo esperaban en la bandeja se ligan solas, como al registrarlo.
  await alRegistrarVale(vale)
}

/**
 * `sucursalUsuario`: la sucursal a la que está acotado quien captura. Si tiene
 * una, el vale se entrega ahí y no la elige —lo que mande el cliente se
 * ignora—; si no la tiene (ve todas), tiene que decir cuál.
 */
export async function create(
  data: ValeGasolinaCreate, usuarioSesion: string, sucursalUsuario: number | null
): Promise<ValeGasolina> {
  const sucursalId = sucursalUsuario ?? data.sucursal_id
  if (sucursalId === undefined) throw new ValidationError('Sucursal requerida')
  const creadoPor = await resolverCreador(data.creado_por, usuarioSesion, sucursalUsuario)
  await validarReferencias(data.conductor_id, data.vehiculo_id, sucursalId)
  // El folio también lo protege un índice único; se revisa aquí para contestar
  // con un mensaje que diga qué pasó en vez de un error de base de datos.
  if (await repo.existsFolio(data.folio)) {
    throw new ConflictError(`Ya existe un vale con el folio ${data.folio}`)
  }
  const vale = await repo.create(data, creadoPor, usuarioSesion, sucursalId)
  // Las fotos que llegaron antes que el vale (bandeja de capturas) se ligan solas.
  await alRegistrarVale(vale)
  return vale
}

export async function update(
  id: number, data: ValeGasolinaUpdate, sucursalUsuario: number | null
): Promise<ValeGasolina> {
  // Quien está acotado a una sucursal no puede mandar un vale a otra.
  if (sucursalUsuario != null && data.sucursal_id !== undefined && data.sucursal_id !== sucursalUsuario) {
    throw new ValidationError('Solo puedes asignar vales a tu sucursal')
  }
  await validarReferencias(data.conductor_id, data.vehiculo_id, data.sucursal_id)
  if (data.folio !== undefined && await repo.existsFolio(data.folio, id)) {
    throw new ConflictError(`Ya existe un vale con el folio ${data.folio}`)
  }

  const vale = await repo.findById(id)
  if (!vale) throw new NotFoundError('Vale')
  // Un vale de antes de la regla conserva su folio; uno nuevo, o un folio que
  // se corrige, ya va con el formato del talonario.
  if (data.folio !== undefined && data.folio !== vale.folio && !FOLIO_VALE.test(data.folio)) {
    throw new ValidationError(`Folio: ${FOLIO_VALE_MENSAJE}`)
  }
  const recarga = vale.recarga_id != null ? await recargasRepo.findById(vale.recarga_id) : null
  const cambios = recarga ? await cambiosParaLaRecarga(recarga, data) : null
  // La lectura pasa a la otra unidad: tiene que caber entre sus recargas, igual
  // que al registrarla. Si no, entraría un kilometraje fuera de orden.
  if (cambios?.vehiculo_id !== undefined && recarga!.kilometraje != null && recarga!.kilometraje > 0) {
    const f = recarga!.fecha as string | Date
    const dia = f instanceof Date ? f.toISOString().slice(0, 10) : String(f).slice(0, 10)
    await validarKmPorFecha(cambios.vehiculo_id, dia, recarga!.kilometraje, recarga!.id)
  }

  const result = await repo.update(id, data, cambios)
  if (!result) throw new NotFoundError('Vale')

  // La lectura del odómetro era de la unidad correcta, no de la que se capturó
  // por error: se le aplica, igual que al registrar la recarga. La que la
  // recibió por error se queda como está —el odómetro solo sube y no se sabe
  // qué marcaba antes—; si quedó alta, se corrige en su ficha.
  if (cambios?.vehiculo_id !== undefined && recarga!.kilometraje != null && recarga!.kilometraje > 0) {
    await vehiculosRepo.avanzarKilometraje(cambios.vehiculo_id, recarga!.kilometraje)
  }
  // Un folio corregido puede ser justo el que esperaba una captura.
  if (data.folio !== undefined) await alRegistrarVale(result)
  return result
}

