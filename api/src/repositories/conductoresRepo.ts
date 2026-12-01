import * as sql from 'mssql'
import { getPool } from '../shared/db'
import { COLS_ARCHIVADO, filtroArchivado, type CamposArchivado } from './archivadoRepo'

export interface Conductor extends CamposArchivado {
  id:        number
  nombre:    string
  // Base desde donde opera. Etiqueta corta, no un domicilio.
  ubicacion: string | null
  // WhatsApp, en 10 dígitos (migración 085). Con él lo reconoce el bot.
  telefono:  string | null
  // Licencia estatal. Los dos campos son texto porque el número trae letras y
  // la vigencia tampoco siempre se captura como fecha. Null mientras no se
  // capturen.
  licencia_estatal_numero:   string | null
  licencia_estatal_vigencia: string | null
  // Licencia federal (SCT). Mismo par número/vigencia más el número de
  // expediente, que es el folio con el que la trae la dependencia.
  licencia_federal_numero:     string | null
  licencia_federal_expediente: string | null
  licencia_federal_vigencia:   string | null
  // El expediente se renueva por su cuenta, en fecha distinta de la licencia
  // que lo ampara, así que lleva su propia vigencia.
  licencia_federal_expediente_vigencia: string | null
}

// Campos que el alta/edición puede mandar. Los de licencia son opcionales:
// undefined = no tocar, null = limpiar.
export interface ConductorInput {
  nombre?:                    string
  ubicacion?:                 string | null
  telefono?:                  string | null
  licencia_estatal_numero?:   string | null
  licencia_estatal_vigencia?: string | null
  licencia_federal_numero?:     string | null
  licencia_federal_expediente?: string | null
  licencia_federal_vigencia?:   string | null
  licencia_federal_expediente_vigencia?: string | null
}

const COLS = [
  'id', 'nombre', 'ubicacion', 'telefono',
  'licencia_estatal_numero', 'licencia_estatal_vigencia',
  'licencia_federal_numero', 'licencia_federal_expediente', 'licencia_federal_vigencia',
  'licencia_federal_expediente_vigencia',
].join(', ')
// El OUT sale de las columnas propias, antes de sumarle las del archivado: esas
// dos se agregan aparte porque COLS_ARCHIVADO trae un CONVERT con alias y en un
// OUTPUT no se puede repetir tal cual.
const OUT  = COLS.split(', ').map((c) => `INSERTED.${c}`).join(', ') +
             ', INSERTED.archivado_en, INSERTED.archivado_motivo'
const COLS_LEER = `${COLS}, ${COLS_ARCHIVADO}`

// Por defecto solo lo que está en uso; `incluirArchivados` es para la pantalla
// del catálogo, que necesita verlos para poder restaurarlos.
export async function findAll(incluirArchivados = false): Promise<Conductor[]> {
  const pool = await getPool()
  const filtro = filtroArchivado(incluirArchivados)
  const r = await pool.request()
    .query(`SELECT ${COLS_LEER} FROM conductores ${filtro ? `WHERE ${filtro}` : ''} ORDER BY nombre`)
  return r.recordset
}

export async function findById(id: number): Promise<Conductor | null> {
  const pool = await getPool()
  const r = await pool.request()
    .input('id', sql.Int, id)
    .query(`SELECT ${COLS} FROM conductores WHERE id = @id`)
  return r.recordset[0] ?? null
}

export async function create(data: ConductorInput & { nombre: string }): Promise<Conductor> {
  const pool = await getPool()
  const r = await pool.request()
    .input('nombre',    sql.NVarChar(100), data.nombre)
    .input('ubicacion', sql.VarChar(20),   data.ubicacion                 ?? null)
    .input('telefono',  sql.Char(10),      data.telefono                  ?? null)
    .input('licNum',    sql.VarChar(30),   data.licencia_estatal_numero   ?? null)
    .input('licVig',    sql.VarChar(30),   data.licencia_estatal_vigencia ?? null)
    .input('fedNum',    sql.VarChar(30),   data.licencia_federal_numero     ?? null)
    .input('fedExp',    sql.VarChar(30),   data.licencia_federal_expediente ?? null)
    .input('fedVig',    sql.VarChar(30),   data.licencia_federal_vigencia   ?? null)
    .input('expVig',    sql.VarChar(30),   data.licencia_federal_expediente_vigencia ?? null)
    .query(`
      INSERT INTO conductores (
        nombre, ubicacion, telefono,
        licencia_estatal_numero, licencia_estatal_vigencia,
        licencia_federal_numero, licencia_federal_expediente, licencia_federal_vigencia,
        licencia_federal_expediente_vigencia)
      OUTPUT ${OUT}
      VALUES (@nombre, @ubicacion, @telefono, @licNum, @licVig, @fedNum, @fedExp, @fedVig, @expVig)`)
  return r.recordset[0]
}

export async function update(id: number, data: ConductorInput): Promise<Conductor | null> {
  const sets: string[] = []
  const pool = await getPool()
  const req = pool.request().input('id', sql.Int, id)

  if (data.nombre !== undefined) {
    req.input('nombre', sql.NVarChar(100), data.nombre); sets.push('nombre=@nombre')
  }
  if (data.ubicacion !== undefined) {
    req.input('ubicacion', sql.VarChar(20), data.ubicacion); sets.push('ubicacion=@ubicacion')
  }
  if (data.telefono !== undefined) {
    req.input('telefono', sql.Char(10), data.telefono); sets.push('telefono=@telefono')
  }
  if (data.licencia_estatal_numero !== undefined) {
    req.input('licNum', sql.VarChar(30), data.licencia_estatal_numero)
    sets.push('licencia_estatal_numero=@licNum')
  }
  if (data.licencia_estatal_vigencia !== undefined) {
    req.input('licVig', sql.VarChar(30), data.licencia_estatal_vigencia)
    sets.push('licencia_estatal_vigencia=@licVig')
  }
  if (data.licencia_federal_numero !== undefined) {
    req.input('fedNum', sql.VarChar(30), data.licencia_federal_numero)
    sets.push('licencia_federal_numero=@fedNum')
  }
  if (data.licencia_federal_expediente !== undefined) {
    req.input('fedExp', sql.VarChar(30), data.licencia_federal_expediente)
    sets.push('licencia_federal_expediente=@fedExp')
  }
  if (data.licencia_federal_vigencia !== undefined) {
    req.input('fedVig', sql.VarChar(30), data.licencia_federal_vigencia)
    sets.push('licencia_federal_vigencia=@fedVig')
  }
  if (data.licencia_federal_expediente_vigencia !== undefined) {
    req.input('expVig', sql.VarChar(30), data.licencia_federal_expediente_vigencia)
    sets.push('licencia_federal_expediente_vigencia=@expVig')
  }
  if (sets.length === 0) return findById(id)

  const r = await req.query(`
    UPDATE conductores SET ${sets.join(', ')}
    OUTPUT ${OUT}
    WHERE id=@id`)
  return r.recordset[0] ?? null
}

// ¿Ya existe un conductor con este nombre? exceptId excluye el propio al editar.
export async function existsNombre(nombre: string, exceptId?: number): Promise<boolean> {
  const pool = await getPool()
  const r = await pool.request()
    .input('nombre', sql.NVarChar(100), nombre)
    .input('except', sql.Int,           exceptId ?? null)
    .query('SELECT TOP 1 id FROM conductores WHERE nombre = @nombre AND (@except IS NULL OR id <> @except)')
  return r.recordset.length > 0
}


/** El chofer con este teléfono (10 dígitos), aunque esté archivado; null si nadie lo tiene. */
export async function findByTelefono(telefono: string): Promise<Conductor | null> {
  const pool = await getPool()
  const r = await pool.request()
    .input('tel', sql.Char(10), telefono)
    .query(`SELECT ${COLS_LEER} FROM conductores WHERE telefono = @tel`)
  return r.recordset[0] ?? null
}
