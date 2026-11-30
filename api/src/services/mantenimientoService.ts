import * as repo from '../repositories/mantenimientoRepo'
import * as vehiculosRepo from '../repositories/vehiculosRepo'
import * as detalleMttoPiezaRepo from '../repositories/detalleMttoPiezaRepo'
import { NotFoundError, ValidationError } from '../shared/errors'
import { MANTENIMIENTO_BASICO } from '../schemas/common'

export async function getByVehiculo(vehiculoId: number) {
  return repo.findByVehiculo(vehiculoId)
}

export async function getAll() {
  return repo.findAll()
}

/** Los mantenimientos de un taller: su estado de cuentas, no el historial de la flota. */
export async function getByTecnico(tecnicoId: number, page: number, pageSize: number) {
  const r = await repo.findByTecnico(tecnicoId, page, pageSize)
  return { ...r, page, pageSize }
}

// Registrar un mantenimiento es la ocasión en que se lee el odómetro, así que
// el km reportado pasa a ser el kilometraje del vehículo (avanzarKilometraje
// ignora los tipos sin odómetro y no permite retrocesos).
//
// `capturadoPor` es quien teclea, y se guarda por lo mismo que en el lote: si la
// factura del taller descubre que la mano de obra estaba mal capturada, hay que
// poder contestar a quién hay que enseñarle. Ver la migración 046.
export async function create(
  vehiculoId: number,
  data: Omit<repo.MantenimientoCreate, 'vehiculo_id'>,
  capturadoPor: string | null = null,
) {
  const mantenimiento = await repo.create({ ...data, vehiculo_id: vehiculoId }, capturadoPor)
  if (data.km_actual && data.km_actual > 0) {
    await vehiculosRepo.avanzarKilometraje(vehiculoId, data.km_actual)
  }
  return mantenimiento
}

export async function update(id: number, data: repo.MantenimientoUpdate) {
  const actual = await repo.findById(id)
  if (!actual) throw new NotFoundError('Mantenimiento')

  if (data.tipo === MANTENIMIENTO_BASICO && actual.tipo !== MANTENIMIENTO_BASICO) {
    // El básico no consume refacciones: con piezas cargadas dejaría de ser
    // cierto, y quitarlas en silencio movería el inventario sin que nadie lo
    // pidiera.
    if ((await detalleMttoPiezaRepo.findByMantenimientoId(id)).length) {
      throw new ValidationError(
        'Este mantenimiento tiene refacciones. Quítalas desde su detalle antes de volverlo básico.'
      )
    }
  }
  // Dejar de ser básico es volver a pasar por taller: hace falta quién lo hizo.
  if (data.tipo !== undefined && data.tipo !== MANTENIMIENTO_BASICO
      && actual.tecnico_id == null && !data.tecnico_id) {
    throw new ValidationError('Técnico requerido')
  }

  const updated = await repo.update(id, data)
  if (!updated) throw new NotFoundError('Mantenimiento')
  // Corregir el km del servicio mueve el odómetro como lo movió registrarlo:
  // si sube, avanza; si baja y era él quien lo tenía arriba, baja con él.
  if (data.km_actual !== undefined && updated.fecha) {
    // mssql entrega las columnas `date` como Date aunque el tipo diga string.
    const f = updated.fecha as string | Date
    const dia = f instanceof Date ? f.toISOString().slice(0, 10) : f.slice(0, 10)
    await vehiculosRepo.ajustarPorCorreccion(actual.vehiculo_id, dia, actual.km_actual, data.km_actual)
  }
  return updated
}

