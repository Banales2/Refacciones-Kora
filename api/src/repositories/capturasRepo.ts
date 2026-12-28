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
  /**
   * El chofer, si la oficina lo cambió. Se guarda aquí (para ver qué cambió)
   * y en la columna `conductor_id`; al aprobar manda sobre el chofer del vale.
   */
  conductor_id?: number | null
  /**
   * La unidad, si la oficina la cambió mientras esperaba vale. Al aprobar, la
   * recarga va a esta unidad; si el vale es de otra, se le corrige al vale.
   */
  vehiculo_id?: number | null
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
  /** Sin vale y sin letras leídas: el folio que debe ser, por su gasolinera o sucursal. Lo llena `calcularAlertas`. */
  vale_probable?: string | null
  vale_folio:    string | null
  /** La fecha del vale registrado: un ticket no puede ser de antes. */
  vale_fecha:    string | null
  /** El vale ya lo gastó otra recarga (capturada a mano): la captura sobra. */
  vale_usado:    boolean
  vehiculo_id:   number | null
  vehiculo:      string | null
  /** La unidad corregida (`correccion.vehiculo_id`), para enseñarla. */
  vehiculo_corregido: string | null
  tiene_foto:    boolean
  estado:        EstadoCaptura
  recarga_id:    number | null
  /** Días desde que llegó, en hora de México. */
  dias:          number
  /** Lo que conviene mirar antes de aprobar; ver `capturasService.alertas`. */
  alertas:       AlertaCaptura[]
}

/**
 * Por qué una captura merece una segunda mirada. Dos familias:
 *
 * - Evidencia repetida (error humano): la misma carga ya está en la bandeja o
 *   ya es recarga.
 * - Lectura dudosa (error de la IA): el número de vale la ligó a otra unidad,
 *   la fecha no cuadra con el vale, el precio por litro es absurdo.
 */
export interface AlertaCaptura {
  tipo: 'repetida_en_bandeja' | 'ya_registrada' | 'posible_registrada'
      | 'vale_otra_unidad' | 'vale_otra_gasolinera' | 'fecha_vale' | 'precio_raro'
  /** Grave: casi seguro sobra o está mal ligada. Las demás son para mirar. */
  grave: boolean
  mensaje: string
  recarga_id?: number
  captura_id?: number
}

const SELECT_CAPTURA = `
  SELECT cr.id, cr.creado_en, cr.creado_por, cr.origen, cr.telefono,
         COALESCE(vg.conductor_id, cr.conductor_id) AS conductor_id,
         co.nombre AS conductor,
         -- La de una foto de WhatsApp se dedujo de lo leído: manda la del vale.
         CASE WHEN cr.origen = 'whatsapp' THEN COALESCE(vg.sucursal_id, cr.sucursal_id)
              ELSE COALESCE(cr.sucursal_id, vg.sucursal_id) END AS sucursal_id,
         cr.lectura, cr.correccion, cr.corregida_en,
         cr.vale_numero, cr.vale_id, vg.folio AS vale_folio,
         CONVERT(char(10), vg.fecha, 23) AS vale_fecha,
         CAST(CASE WHEN EXISTS (
           SELECT 1 FROM recargas_combustible rc
           WHERE rc.vale_id = cr.vale_id AND rc.archivado_en IS NULL
             AND (cr.recarga_id IS NULL OR rc.id <> cr.recarga_id)
         ) THEN 1 ELSE 0 END AS BIT) AS vale_usado,
         vg.vehiculo_id,
         CASE WHEN v.id IS NOT NULL
              THEN CONCAT(m.marca, ' ', m.nombre, ' · ', COALESCE(NULLIF(v.placas, ''), v.numero_serie))
         END AS vehiculo,
         CASE WHEN vc.id IS NOT NULL
              THEN CONCAT(mc.marca, ' ', mc.nombre, ' · ', COALESCE(NULLIF(vc.placas, ''), vc.numero_serie))
         END AS vehiculo_corregido,
         CAST(CASE WHEN cr.foto IS NULL THEN 0 ELSE 1 END AS BIT) AS tiene_foto,
         cr.estado, cr.recarga_id,
         DATEDIFF(day,
           CAST(cr.creado_en AT TIME ZONE 'UTC' AT TIME ZONE 'Central Standard Time (Mexico)' AS date),
           CAST(SYSDATETIMEOFFSET() AT TIME ZONE 'Central Standard Time (Mexico)' AS date)) AS dias
  FROM capturas_recarga cr
  LEFT JOIN vales_gasolina vg ON vg.id = cr.vale_id
  LEFT JOIN vehiculos v ON v.id = vg.vehiculo_id
  LEFT JOIN modelos   m ON m.id = v.modelo_id
  LEFT JOIN vehiculos vc ON vc.id = TRY_CAST(JSON_VALUE(cr.correccion, '$.vehiculo_id') AS int)
  LEFT JOIN modelos   mc ON mc.id = vc.modelo_id
  LEFT JOIN conductores co ON co.id = COALESCE(vg.conductor_id, cr.conductor_id)
`

function aCaptura(row: Record<string, unknown>): Captura {
  return {
    ...row,
    alertas: [],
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
  foto: Buffer | null; fotoTipo: string | null; fotoHash: string | null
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
    .input('foto_hash',  sql.Char(64),      d.fotoHash)
    .query(`
      INSERT INTO capturas_recarga
        (creado_por, origen, telefono, conductor_id, sucursal_id, lectura, vale_numero, foto, foto_tipo, foto_hash)
      OUTPUT INSERTED.id
      VALUES (@creado_por, @origen, @telefono, @conductor, @sucursal, @lectura, @vale_numero, @foto, @foto_tipo, @foto_hash)`)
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
             sucursal_id  = CASE WHEN cr.origen = 'whatsapp' THEN COALESCE(vg.sucursal_id, cr.sucursal_id)
                                 ELSE COALESCE(cr.sucursal_id, vg.sucursal_id) END,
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

/**
 * Solo la corrección, sin tocar el vale. Para los caminos automáticos (el km
 * del tablero): llevan una copia de la captura que puede ser vieja, y escribir
 * su `vale_numero` borraría el que otra foto le acaba de heredar.
 */
export async function guardarCorreccion(id: number, correccion: CorreccionCaptura): Promise<boolean> {
  const pool = await getPool()
  const r = await pool.request()
    .input('id',         sql.Int, id)
    .input('correccion', sql.NVarChar(sql.MAX), JSON.stringify(correccion))
    .query(`
      UPDATE capturas_recarga SET correccion = @correccion, corregida_en = SYSUTCDATETIME()
      WHERE id = @id AND estado = 'pendiente'`)
  return (r.rowsAffected[0] ?? 0) > 0
}

/** La sucursal de las que no la traen (la foto del vale o del tablero de una carga que sí la tiene). */
export async function asignarSucursal(ids: number[], sucursalId: number): Promise<void> {
  if (!ids.length) return
  const pool = await getPool()
  await pool.request()
    .input('ids', sql.NVarChar(sql.MAX), ids.join(','))
    .input('sucursal', sql.Int, sucursalId)
    .query(`UPDATE capturas_recarga SET sucursal_id = @sucursal
            WHERE id IN (SELECT CAST(value AS INT) FROM STRING_SPLIT(@ids, ','))
              AND estado = 'pendiente' AND sucursal_id IS NULL`)
}

/** El chofer de una captura pendiente (corrección de la oficina). */
export async function cambiarConductor(id: number, conductorId: number): Promise<void> {
  const pool = await getPool()
  await pool.request()
    .input('id', sql.Int, id)
    .input('conductor', sql.Int, conductorId)
    .query(`UPDATE capturas_recarga SET conductor_id = @conductor WHERE id = @id AND estado = 'pendiente'`)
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

/**
 * La captura con esta misma foto (byte por byte), pendiente o aprobada. Las
 * descartadas no cuentan: si se descartó por error, se puede volver a subir.
 */
export async function findPorHuella(hash: string): Promise<{ id: number; estado: EstadoCaptura; recarga_id: number | null } | null> {
  const pool = await getPool()
  const r = await pool.request()
    .input('hash', sql.Char(64), hash)
    .query(`SELECT TOP 1 id, estado, recarga_id FROM capturas_recarga
            WHERE foto_hash = @hash AND estado <> 'descartada'
            ORDER BY CASE estado WHEN 'pendiente' THEN 0 ELSE 1 END, id DESC`)
  return r.recordset[0] ?? null
}

/** Un ticket ya registrado como recarga, para buscar la carga repetida. */
export interface TicketRegistrado {
  recarga_id:    number
  fecha:         string
  vehiculo_id:   number
  vehiculo:      string
  gasolinera_id: number | null
  litros:        number
  costo:         number
  despacho:      string | null
}

/**
 * Los tickets de recargas vigentes entre dos fechas. Es poco: unas decenas por
 * día en toda la flota, así que la comparación fina se hace en el servicio.
 */
export async function ticketsEntre(desde: string, hasta: string): Promise<TicketRegistrado[]> {
  const pool = await getPool()
  const r = await pool.request()
    .input('desde', sql.Date, desde)
    .input('hasta', sql.Date, hasta)
    .query(`
      SELECT rc.id AS recarga_id, CONVERT(char(10), rc.fecha, 23) AS fecha,
             rc.vehiculo_id,
             CONCAT(m.marca, ' ', m.nombre, ' · ', COALESCE(NULLIF(v.placas, ''), v.numero_serie)) AS vehiculo,
             rc.gasolinera_id, t.litros, t.costo, t.despacho
      FROM recargas_combustible_tickets t
      JOIN recargas_combustible rc ON rc.id = t.recarga_id
      JOIN vehiculos v ON v.id = rc.vehiculo_id
      JOIN modelos   m ON m.id = v.modelo_id
      WHERE rc.archivado_en IS NULL
        AND CAST(rc.fecha AS date) BETWEEN @desde AND @hasta`)
  return r.recordset.map((t) => ({ ...t, litros: Number(t.litros), costo: Number(t.costo) }))
}

/** Los tickets vigentes de una gasolinera cuyo despacho contiene estos dígitos. */
export async function ticketsConDespacho(gasolineraId: number, digitos: string): Promise<TicketRegistrado[]> {
  const pool = await getPool()
  const r = await pool.request()
    .input('g', sql.Int, gasolineraId)
    .input('d', sql.NVarChar(30), digitos)
    .query(`
      SELECT rc.id AS recarga_id, CONVERT(char(10), rc.fecha, 23) AS fecha,
             rc.vehiculo_id,
             CONCAT(m.marca, ' ', m.nombre, ' · ', COALESCE(NULLIF(v.placas, ''), v.numero_serie)) AS vehiculo,
             rc.gasolinera_id, t.litros, t.costo, t.despacho
      FROM recargas_combustible_tickets t
      JOIN recargas_combustible rc ON rc.id = t.recarga_id
      JOIN vehiculos v ON v.id = rc.vehiculo_id
      JOIN modelos   m ON m.id = v.modelo_id
      WHERE rc.archivado_en IS NULL AND rc.gasolinera_id = @g
        AND t.despacho LIKE '%' + @d + '%'`)
  return r.recordset.map((t) => ({ ...t, litros: Number(t.litros), costo: Number(t.costo) }))
}

/**
 * Le pone a una captura sin número de vale el de la foto con la que se juntó
 * (otro tanque de la misma carga), y deja dicho en sus avisos por qué. Solo si
 * sigue pendiente y sin número: si alguien ya le escribió uno, manda ese.
 */
export async function heredarVale(
  id: number, valeNumero: string, valeId: number | null, lectura: LecturaTicket,
): Promise<boolean> {
  const pool = await getPool()
  const r = await pool.request()
    .input('id',      sql.Int, id)
    .input('numero',  sql.NVarChar(30), valeNumero)
    .input('vale',    sql.Int, valeId)
    .input('lectura', sql.NVarChar(sql.MAX), JSON.stringify(lectura))
    .query(`
      UPDATE capturas_recarga
      SET vale_numero = @numero, vale_id = @vale, lectura = @lectura
      WHERE id = @id AND estado = 'pendiente' AND vale_numero IS NULL AND vale_id IS NULL`)
  return (r.rowsAffected[0] ?? 0) > 0
}

/**
 * La captura pendiente más reciente que mandó este teléfono por WhatsApp, de
 * las últimas `horas`. Es a la que se refiere el chofer cuando escribe "el km
 * era 205830" después de mandar la foto.
 */
export async function findUltimaDeTelefono(telefono: string, horas = 48): Promise<Captura | null> {
  const pool = await getPool()
  const r = await pool.request()
    .input('tel',   sql.NVarChar(20), telefono)
    .input('horas', sql.Int, horas)
    .query(`${SELECT_CAPTURA}
            WHERE cr.estado = 'pendiente' AND cr.origen = 'whatsapp' AND cr.telefono = @tel
              AND cr.creado_en >= DATEADD(hour, -@horas, SYSUTCDATETIME())
              -- El tablero no es "su foto" para corregir: es un km para otra.
              AND ISNULL(JSON_VALUE(cr.lectura, '$.contenido'), '') <> 'tablero'
            ORDER BY cr.creado_en DESC, cr.id DESC`)
  return r.recordset[0] ? aCaptura(r.recordset[0]) : null
}

/** Reemplaza la lectura de una captura pendiente (la liga de un tablero con su ticket). */
export async function actualizarLectura(id: number, lectura: LecturaTicket): Promise<void> {
  const pool = await getPool()
  await pool.request()
    .input('id',      sql.Int, id)
    .input('lectura', sql.NVarChar(sql.MAX), JSON.stringify(lectura))
    .query(`UPDATE capturas_recarga SET lectura = @lectura WHERE id = @id AND estado = 'pendiente'`)
}
