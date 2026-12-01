import * as repo from '../repositories/conductoresRepo'
import type { Conductor } from '../repositories/conductoresRepo'
import type { ConductorCreate, ConductorUpdate } from '../schemas/conductorSchema'
import { NotFoundError, ConflictError } from '../shared/errors'

export async function getAll(incluirArchivados = false): Promise<Conductor[]> {
  return repo.findAll(incluirArchivados)
}

/**
 * Un teléfono es de un solo chofer: el bot de WhatsApp reconoce por él de
 * quién es la foto. El índice único lo detendría de todos modos (migración
 * 085), pero sin decir con quién choca.
 */
async function validarTelefono(telefono: string | null | undefined, exceptId?: number) {
  if (!telefono) return
  const dueno = await repo.findByTelefono(telefono)
  if (dueno && dueno.id !== exceptId) {
    throw new ConflictError(
      `El teléfono ${telefono} ya es de ${dueno.nombre}${dueno.archivado_en ? ' (archivado)' : ''}.`)
  }
}

export async function create(data: ConductorCreate): Promise<Conductor> {
  if (await repo.existsNombre(data.nombre)) {
    throw new ConflictError(`Ya existe un conductor con el nombre ${data.nombre}`)
  }
  await validarTelefono(data.telefono)
  return repo.create(data)
}

export async function update(id: number, data: ConductorUpdate): Promise<Conductor> {
  if (data.nombre !== undefined && await repo.existsNombre(data.nombre, id)) {
    throw new ConflictError(`Ya existe un conductor con el nombre ${data.nombre}`)
  }
  await validarTelefono(data.telefono, id)
  const result = await repo.update(id, data)
  if (!result) throw new NotFoundError('Conductor')
  return result
}

/**
 * El chofer de un teléfono, para el bot de WhatsApp. Los archivados no
 * cuentan: un chofer dado de baja ya no reporta cargas.
 */
export async function porTelefono(telefono: string): Promise<Conductor | null> {
  const c = await repo.findByTelefono(telefono)
  return c && !c.archivado_en ? c : null
}
