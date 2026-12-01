import * as sql from 'mssql'
import { getPool } from '../shared/db'
import type { LecturaTicket } from '../services/lecturaTicketService'

// Bandeja de capturas de recarga (migración 083). Cada foto es una captura;
// las de un mismo vale se aprueban juntas como una recarga.

export type EstadoCaptura = 'pendiente' | 'aprobada' | 'descartada'

/**
 * Lo que el chofer (o la oficina) corrigió de lo leído. Solo los campos que
 * cambió; lo demás sale de la lectura.
 */
export interface CorreccionCaptura {
  litros?:      number | null
  importe?:     number | null
  kilometraje?: number | null
  despacho?:    string | null
  fecha?:       string | null
  hora?:        string | null
  producto?:    'Diesel' | 'Magna' | 'Premium' | null
  vale_folio?:  string | null
  /** Lo que el chofer quiso decir con sus palabras, si lo dijo. */
  nota?:        string | null
}

export interface Captura {
  id:            number
  creado_en:     string
  creado_por:    string
  origen:        'app' | 'whatsapp'
  telefono:      string | null
  conductor_id:  number | null
  conductor:     string | null
  sucursal_id:   number | null
  lectura:       LecturaTicket
  correccion:    CorreccionCaptura | null
  corregida_en:  string | null
  vale_numero:   string | null
  vale_id:       number | null
  vale_folio:    string | null
  /** El vale ya lo gastó otra recarga (capturada a mano): la captura sobra. */
  vale_usado:    boolean
  vehiculo_id:   number | null
  vehiculo:      string | null
  tiene_foto:    boolean
  estado:        EstadoCaptura
  recarga_id:    number | null
  /** Días desde que llegó, en hora de México. */
  dias:          number
}

const SELECT_CAPTURA = `
  SELECT cr.id, cr.creado_en, cr.creado_por, cr.origen, cr.telefono,
         COALESCE(vg.conductor_id, cr.conductor_id) AS conductor_id,
         co.nombre AS conductor,
         COALESCE(cr.sucursal_id, vg.sucursal_id) AS sucursal_id,
         cr.lectura, cr.correccion, cr.corregida_en,
         cr.vale_numero, cr.vale_id, vg.folio AS vale_folio,
         CAST(CASE WHEN EXISTS (
           SELECT 1 FROM recargas_combustible rc
           WHERE rc.vale_id = cr.vale_id AND rc.archivado_en IS NULL
             AND (cr.recarga_id IS NULL OR rc.id <> cr.recarga_id)
         ) THEN 1 ELSE 0 END AS BIT) AS vale_usado,
         vg.vehiculo_id,
         CASE WHEN v.id IS NOT NULL
              THEN CONCAT(m.marca, ' ', m.nombre, ' · ', COALESCE(NULLIF(v.placas, ''), v.numero_serie))
         END AS vehiculo,
         CAST(CASE WHEN cr.foto IS NULL THEN 0 ELSE 1 END AS BIT) AS tiene_foto,
         cr.estado, cr.recarga_id,
         DATEDIFF(day,
           CAST(cr.creado_en AT TIME ZONE 'UTC' AT TIME ZONE 'Central Standard Time (Mexico)' AS date),
           CAST(SYSDATETIMEOFFSET() AT TIME ZONE 'Central Standard Time (Mexico)' AS date)) AS dias
  FROM capturas_recarga cr
  LEFT JOIN vales_gasolina vg ON vg.id = cr.vale_id
  LEFT JOIN vehiculos v ON v.id = vg.vehiculo_id
  LEFT JOIN modelos   m ON m.id = v.modelo_id
  LEFT JOIN conductores co ON co.id = COALESCE(vg.conductor_id, cr.conductor_id)
`

function aCaptura(row: Record<string, unknown>): Captura {
  return {
    ...row,
    lectura: JSON.parse(row.lectura as string),
    correccion: row.correccion ? JSON.parse(row.correccion as string) : null,
  } as Captura
}

/** Las pendientes, de la más vieja a la más nueva. */
export async function findPendientes(): Promise<Captura[]> {
  const pool = await getPool()
  const r = await pool.request()
    .query(`${SELECT_CAPTURA} WHERE cr.estado = 'pendiente' ORDER BY cr.creado_en, cr.id`)
  return r.recordset.map(aCaptura)
}

export async function findById(id: number): Promise<Captura | null> {
  const pool = await getPool()
  const r = await pool.request()
    .input('id', sql.Int, id)
    .query(`${SELECT_CAPTURA} WHERE cr.id = @id`)
  return r.recordset[0] ? aCaptura(r.recordset[0]) : null
}

export async function findByIds(ids: number[]): Promise<Captura[]> {
  if (!ids.length) return []
  const pool = await getPool()
  const r = await pool.request()
    .input('ids', sql.NVarChar(sql.MAX), ids.join(','))
    .query(`${SELECT_CAPTURA}
            WHERE cr.id IN (SELECT CAST(value AS INT) FROM STRING_SPLIT(@ids, ','))
            ORDER BY cr.creado_en, cr.id`)
  return r.recordset.map(aCaptura)
}

/** Las pendientes que todavía no tienen vale: las que pueden ligarse a uno nuevo. */
export async function findEsperandoVale(): Promise<Captura[]> {
  const pool = await getPool()
  const r = await pool.request()
    .query(`${SELECT_CAPTURA} WHERE cr.estado = 'pendiente' AND cr.vale_id IS NULL AND cr.vale_numero IS NOT NULL`)
  return r.recordset.map(aCaptura)
}

export async function foto(id: number): Promise<{ foto: Buffer; tipo: string } | null> {
  const pool = await getPool()
  const r = await pool.request()
    .input('id', sql.Int, id)
    .query('SELECT foto, foto_tipo FROM capturas_recarga WHERE id = @id AND foto IS NOT NULL')
  const f = r.recordset[0]
  return f ? { foto: f.foto as Buffer, tipo: (f.foto_tipo as string) || 'image/jpeg' } : null
}

export async function create(d: {
  creadoPor: string; origen: 'app' | 'whatsapp'; telefono: string | null
  conductorId: number | null; sucursalId: number | null
  lectura: LecturaTicket; valeNumero: string | null
  foto: Buffer | null; fotoTipo: string | null
}): Promise<number> {
  const pool = await getPool()
  const r = await pool.request()
    .input('creado_por', sql.NVarChar(120), d.creadoPor)
    .input('origen',     sql.NVarChar(10),  d.origen)
    .input('telefono',   sql.NVarChar(20),  d.telefono)
    .input('conductor',  sql.Int,           d.conductorId)
    .input('sucursal',   sql.Int,           d.sucursalId)
    .input('lectura',    sql.NVarChar(sql.MAX), JSON.stringify(d.lectura))
    .input('vale_numero', sql.NVarChar(30), d.valeNumero)
    .input('foto',       sql.VarBinary(sql.MAX), d.foto)
    .input('foto_tipo',  sql.NVarChar(20),  d.fotoTipo)
    .query(`
      INSERT INTO capturas_recarga
        (creado_por, origen, telefono, conductor_id, sucursal_id, lectura, vale_numero, foto, foto_tipo)
      OUTPUT INSERTED.id
      VALUES (@creado_por, @origen, @telefono, @conductor, @sucursal, @lectura, @vale_numero, @foto, @foto_tipo)`)
  return r.recordset[0].id as number
}

/**
 * Liga la captura a un vale. Solo si sigue pendiente y sin vale: si dos
 * caminos la ligan a la vez (el alta del vale y una corrección), gana el
 * primero. Hereda del vale la sucursal y el chofer si no los traía.
 */
export async function ligarVale(id: number, valeId: number): Promise<boolean> {
  const pool = await getPool()
  const r = await pool.request()
    .input('id',   sql.Int, id)
    .input('vale', sql.Int, valeId)
    .query(`
      UPDATE cr SET vale_id = vg.id,
             sucursal_id  = COALESCE(cr.sucursal_id, vg.sucursal_id),
             conductor_id = COALESCE(cr.conductor_id, vg.conductor_id)
      FROM capturas_recarga cr JOIN vales_gasolina vg ON vg.id = @vale
      WHERE cr.id = @id AND cr.estado = 'pendiente' AND cr.vale_id IS NULL`)
  return (r.rowsAffected[0] ?? 0) > 0
}

/** Guarda la corrección (ya mezclada con la anterior) y, si cambió el número de vale, la suelta de su vale. */
export async function corregir(
  id: number, correccion: CorreccionCaptura, valeNumero: string | null, soltarVale: boolean,
): Promise<boolean> {
  const pool = await getPool()
  const r = await pool.request()
    .input('id',          sql.Int, id)
    .input('correccion',  sql.NVarChar(sql.MAX), JSON.stringify(correccion))
    .input('vale_numero', sql.NVarChar(30), valeNumero)
    .input('soltar',      sql.Bit, soltarVale)
    .query(`
      UPDATE capturas_recarga
      SET correccion = @correccion, corregida_en = SYSUTCDATETIME(),
          vale_numero = @vale_numero,
          vale_id = CASE WHEN @soltar = 1 THEN NULL ELSE vale_id END
      WHERE id = @id AND estado = 'pendiente'`)
  return (r.rowsAffected[0] ?? 0) > 0
}

/** Las marca aprobadas con su recarga, y borra sus fotos. Devuelve cuántas cambió. */
export async function aprobar(ids: number[], recargaId: number, quien: string): Promise<number> {
  const pool = await getPool()
  const r = await pool.request()
    .input('ids',     sql.NVarChar(sql.MAX), ids.join(','))
    .input('recarga', sql.Int, recargaId)
    .input('quien',   sql.NVarChar(120), quien)
    .query(`
      UPDATE capturas_recarga
      SET estado = 'aprobada', recarga_id = @recarga, foto = NULL,
          resuelta_en = SYSUTCDATETIME(), resuelta_por = @quien
      WHERE id IN (SELECT CAST(value AS INT) FROM STRING_SPLIT(@ids, ','))
        AND estado = 'pendiente'`)
  return r.rowsAffected[0] ?? 0
}

export async function descartar(id: number, motivo: string | null, quien: string): Promise<boolean> {
  const pool = await getPool()
  const r = await pool.request()
    .input('id',     sql.Int, id)
    .input('motivo', sql.NVarChar(200), motivo)
    .input('quien',  sql.NVarChar(120), quien)
    .query(`
      UPDATE capturas_recarga
      SET estado = 'descartada', foto = NULL, motivo_descarte = @motivo,
          resuelta_en = SYSUTCDATETIME(), resuelta_por = @quien
      WHERE id = @id AND estado = 'pendiente'`)
  return (r.rowsAffected[0] ?? 0) > 0
}
