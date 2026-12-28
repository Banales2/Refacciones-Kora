import * as sql from 'mssql'
import { getPool } from '../shared/db'
import { ValeGasolinaCreate, ValeGasolinaUpdate } from '../schemas/valeGasolinaSchema'
import { estadoDelVale, type EstadoVale } from '../shared/vales'

export interface ValeGasolina {
  id:           number
  folio:        string
  creado_por:   string
  /**
   * Quién lo capturó, que no siempre es `creado_por` (a nombre de quién quedó).
   * Decide si el practicante lo puede corregir. Null si no se sabe (migración 062).
   */
  capturado_por: string | null
  conductor_id: number
  vehiculo_id:  number
  /**
   * Dónde se entregó. `null` en los vales anteriores a la migración 057, que
   * la pantalla muestra como ANTIGUO.
   */
  sucursal_id:  number | null
  sucursal:     string | null
  fecha:        string
  conductor:    string
  marca:        string
  modelo:       string
  serie:        string
  placas:       string | null
  /**
   * Qué le pasó al papel. Derivado salvo el archivado; ver `shared/vales.ts`.
   */
  estado:       EstadoVale
  archivado_en:     string | null
  archivado_motivo: string | null
  /** La recarga que lo gastó. `null` mientras nadie lo use. */
  recarga_id:         number | null
  recarga_fecha:      string | null
  recarga_litros:     number | null
  recarga_gasolinera: string | null
  /** Días que lleva sin gastarse. `null` en cuanto se usó. */
  dias_sin_usar: number | null
  /**
   * La factura de gasolinera desde la que se registró porque el encargado no lo
   * había capturado (migración 069), y su folio. Null en los registrados a tiempo.
   */
  desde_factura_id:    number | null
  desde_factura_folio: string | null
}

const SELECT_VALE = `
  SELECT vg.id, vg.folio, vg.creado_por, vg.capturado_por, vg.conductor_id, vg.vehiculo_id,
         vg.sucursal_id, s.nombre AS sucursal,
         CONVERT(char(10), vg.fecha, 23) AS fecha,
         c.nombre AS conductor,
         m.marca, m.nombre AS modelo, v.numero_serie AS serie, v.placas,
         ${estadoDelVale('vg')} AS estado,
         CONVERT(char(10), vg.archivado_en, 23) AS archivado_en,
         vg.archivado_motivo,
         -- La recarga que lo gastó, si alguna. Es lo que convierte el "usado"
         -- en algo que se puede ir a ver, en vez de una etiqueta de color.
         rc.id AS recarga_id,
         CONVERT(char(10), rc.fecha, 23) AS recarga_fecha,
         rc.litros AS recarga_litros,
         g.nombre AS recarga_gasolinera,
         -- Cuántos días lleva el papel sin gastarse. Null en cuanto se usó: ahí
         -- la espera terminó y el número dejaría de significar nada.
         CASE WHEN rc.id IS NULL
              THEN DATEDIFF(day, vg.fecha,
                     CAST(SYSDATETIMEOFFSET() AT TIME ZONE 'Central Standard Time (Mexico)' AS date))
         END AS dias_sin_usar,
         vg.desde_factura_id, fd.folio AS desde_factura_folio
  FROM vales_gasolina vg
  JOIN conductores c ON c.id = vg.conductor_id
  JOIN vehiculos   v ON v.id = vg.vehiculo_id
  JOIN modelos     m ON m.id = v.modelo_id
  LEFT JOIN sucursales s ON s.id = vg.sucursal_id
  -- LEFT y no EXISTS porque además de saber si se usó hay que poder decir
  -- dónde. El índice único UQ_recargas_vale garantiza que hay a lo sumo una
  -- sin archivar, así que este JOIN no puede multiplicar renglones. La
  -- archivada ya no gasta el vale (migración 081).
  LEFT JOIN recargas_combustible rc ON rc.vale_id = vg.id AND rc.archivado_en IS NULL
  LEFT JOIN gasolineras g ON g.id = rc.gasolinera_id
  LEFT JOIN facturas_gasolina fd ON fd.id = vg.desde_factura_id
`

// mssql devuelve DECIMAL como string; los litros de la recarga se normalizan
// en la frontera para no dejar al cliente comparando "40.000" con 40.
function aVale(row: Record<string, unknown>): ValeGasolina {
  return {
    ...row,
    recarga_litros: row.recarga_litros == null ? null : Number(row.recarga_litros),
  } as ValeGasolina
}

/**
 * Los vales. Por omisión sin los archivados: un vale que se dio por perdido ya
 * no es trabajo de nadie, y dejarlo en la lista de todos los días hace que la
 * lista deje de mirarse.
 */
export async function findAll(incluirArchivados = false): Promise<ValeGasolina[]> {
  const pool = await getPool()
  const filtro = incluirArchivados ? '' : 'WHERE vg.archivado_en IS NULL'
  const r = await pool.request()
    .query(`${SELECT_VALE} ${filtro} ORDER BY vg.fecha DESC, vg.id DESC`)
  return r.recordset.map(aVale)
}

/** Cuántos vales de una serie ("TN") hay de cada sucursal y gastados en cada gasolinera. */
export interface SerieUsada {
  letras:        string
  sucursal_id:   number | null
  gasolinera_id: number | null
  n:             number
}

/** Del último año, para que siga a una sucursal que cambió de gasolinera. */
export async function seriesUsadas(): Promise<SerieUsada[]> {
  const pool = await getPool()
  const r = await pool.request().query(`
    SELECT UPPER(LEFT(vg.folio, 2)) AS letras, vg.sucursal_id, rc.gasolinera_id, COUNT(*) AS n
    FROM vales_gasolina vg
    LEFT JOIN recargas_combustible rc ON rc.vale_id = vg.id AND rc.archivado_en IS NULL
    WHERE vg.folio LIKE '[A-Za-z][A-Za-z]-%' AND vg.fecha >= DATEADD(year, -1, SYSUTCDATETIME())
    GROUP BY UPPER(LEFT(vg.folio, 2)), vg.sucursal_id, rc.gasolinera_id`)
  return r.recordset
}

/** ¿Este vale se dio por perdido? Lo pregunta la recarga antes de aceptarlo. */
export async function estaArchivado(id: number): Promise<boolean> {
  const pool = await getPool()
  const r = await pool.request()
    .input('id', sql.Int, id)
    .query('SELECT TOP 1 1 AS si FROM vales_gasolina WHERE id = @id AND archivado_en IS NOT NULL')
  return r.recordset.length > 0
}

export async function findById(id: number): Promise<ValeGasolina | null> {
  const pool = await getPool()
  const r = await pool.request()
    .input('id', sql.Int, id)
    .query(`${SELECT_VALE} WHERE vg.id = @id`)
  return r.recordset[0] ?? null
}

// `sucursalId` llega ya resuelta: la del usuario si está acotado, la elegida si no.
export async function create(
  data: ValeGasolinaCreate, creadoPor: string, capturadoPor: string, sucursalId: number
): Promise<ValeGasolina> {
  const pool = await getPool()
  const r = await pool.request()
    .input('folio',        sql.NVarChar(30),  data.folio)
    .input('creado_por',   sql.NVarChar(120), creadoPor)
    .input('capturado_por', sql.NVarChar(120), capturadoPor)
    .input('conductor_id', sql.Int,  data.conductor_id)
    .input('vehiculo_id',  sql.Int,  data.vehiculo_id)
    .input('sucursal_id',  sql.Int,  sucursalId)
    .input('fecha',        sql.Date, data.fecha)
    .query(`
      INSERT INTO vales_gasolina (folio, creado_por, capturado_por, conductor_id, vehiculo_id, sucursal_id, fecha)
      OUTPUT INSERTED.id
      VALUES (@folio, @creado_por, @capturado_por, @conductor_id, @vehiculo_id, @sucursal_id, @fecha)
    `)
  return findById(r.recordset[0].id) as Promise<ValeGasolina>
}

// Ni `creado_por` ni `capturado_por` se editan: registran quién dio de alta el vale.
/**
 * Lo que hay que corregir en la recarga que gastó el vale, ya resuelto por el
 * servicio. Solo trae lo que de verdad cambia.
 */
export interface CambiosRecargaDelVale {
  recarga_id:    number
  conductor_id?: number
  vehiculo_id?:  number
  /** Va junto con `vehiculo_id`: lo que se cargó depende de la unidad. */
  producto?:     string | null
}

/**
 * Corrige el vale y, si ya se gastó, la recarga que cuelga de él, en una sola
 * transacción: el vale y su recarga no pueden quedar diciendo cosas distintas
 * ni un momento.
 */
export async function update(
  id: number, data: ValeGasolinaUpdate, recarga: CambiosRecargaDelVale | null = null,
): Promise<ValeGasolina | null> {
  const pool = await getPool()
  const tx = pool.transaction()
  await tx.begin()
  try {
    const ok = await actualizarVale(tx, id, data)
    if (ok && recarga) await actualizarRecarga(tx, recarga)
    await tx.commit()
    if (!ok) return null
  } catch (err) {
    await tx.rollback()
    throw err
  }
  return findById(id)
}

async function actualizarRecarga(tx: sql.Transaction, c: CambiosRecargaDelVale): Promise<void> {
  const sets: string[] = []
  const req = tx.request().input('rid', sql.Int, c.recarga_id)
  if (c.conductor_id !== undefined) {
    req.input('conductor_id', sql.Int, c.conductor_id)
    sets.push('conductor_id = @conductor_id')
  }
  if (c.vehiculo_id !== undefined) {
    req.input('vehiculo_id', sql.Int, c.vehiculo_id)
    sets.push('vehiculo_id = @vehiculo_id')
  }
  if (c.producto !== undefined) {
    req.input('producto', sql.NVarChar(10), c.producto)
    sets.push('producto = @producto')
  }
  if (sets.length) {
    await req.query(`UPDATE recargas_combustible SET ${sets.join(', ')} WHERE id = @rid`)
  }
}

/** false si el vale no existe. */
async function actualizarVale(tx: sql.Transaction, id: number, data: ValeGasolinaUpdate): Promise<boolean> {
  const sets: string[] = []
  const req = tx.request().input('id', sql.Int, id)

  if (data.folio !== undefined) {
    req.input('folio', sql.NVarChar(30), data.folio)
    sets.push('folio = @folio')
  }
  if (data.conductor_id !== undefined) {
    req.input('conductor_id', sql.Int, data.conductor_id)
    sets.push('conductor_id = @conductor_id')
  }
  if (data.vehiculo_id !== undefined) {
    req.input('vehiculo_id', sql.Int, data.vehiculo_id)
    sets.push('vehiculo_id = @vehiculo_id')
  }
  if (data.sucursal_id !== undefined) {
    req.input('sucursal_id', sql.Int, data.sucursal_id)
    sets.push('sucursal_id = @sucursal_id')
  }
  if (data.fecha !== undefined) {
    req.input('fecha', sql.Date, data.fecha)
    sets.push('fecha = @fecha')
  }
  if (!sets.length) {
    const r = await req.query('SELECT id FROM vales_gasolina WHERE id = @id')
    return r.recordset.length > 0
  }

  const r = await req.query(
    `UPDATE vales_gasolina SET ${sets.join(', ')} OUTPUT INSERTED.id WHERE id = @id`
  )
  return r.recordset.length > 0
}

// El folio identifica al papel: no se repite entre vales. `exceptId` deja fuera
// al vale que se esta editando, que si conserva el suyo.
export async function existsFolio(folio: string, exceptId?: number): Promise<boolean> {
  const pool = await getPool()
  const r = await pool.request()
    .input('folio',  sql.NVarChar(30), folio)
    .input('except', sql.Int,          exceptId ?? null)
    .query('SELECT TOP 1 id FROM vales_gasolina WHERE folio = @folio AND (@except IS NULL OR id <> @except)')
  return r.recordset.length > 0
}

export async function conductorExists(id: number): Promise<boolean> {
  const pool = await getPool()
  const r = await pool.request()
    .input('id', sql.Int, id)
    .query('SELECT TOP 1 id FROM conductores WHERE id = @id')
  return r.recordset.length > 0
}

export async function vehiculoExists(id: number): Promise<boolean> {
  const pool = await getPool()
  const r = await pool.request()
    .input('id', sql.Int, id)
    .query('SELECT TOP 1 id FROM vehiculos WHERE id = @id')
  return r.recordset.length > 0
}

export async function sucursalExists(id: number): Promise<boolean> {
  const pool = await getPool()
  const r = await pool.request()
    .input('id', sql.Int, id)
    .query('SELECT TOP 1 id FROM sucursales WHERE id = @id')
  return r.recordset.length > 0
}

/** Una cuenta a cuyo nombre se puede registrar un vale. */
export interface CuentaVale {
  email:  string
  nombre: string | null
}

// Las cuentas que pueden entregar vales: los mismos roles que pueden
// registrarlos (ver vales-gasolina-create). `creado_por` guarda el correo, que
// es lo que la sesión trae y con lo que ya están agrupados los vales viejos.
//
// Acotado a una sucursal, solo las de esa sucursal: el vale se queda en la
// suya, y ofrecerle las de otras sería registrar a nombre de gente de otro
// patio.
export async function findCuentas(sucursalId: number | null): Promise<CuentaVale[]> {
  const pool = await getPool()
  const r = await pool.request()
    .input('suc', sql.Int, sucursalId)
    .query(`
      SELECT email, nombre FROM usuarios
      WHERE email IS NOT NULL AND LTRIM(RTRIM(email)) <> ''
        AND rol IN ('admin', 'editor', 'practicante', 'responsable')
        AND (@suc IS NULL OR sucursal_id = @suc)
      ORDER BY COALESCE(nombre, email)`)
  return r.recordset
}
