import * as sql from 'mssql'
import { getPool } from '../shared/db'
import { SQL_KM } from '../shared/km'
import { Alcance, SIN_ACOTAR, conAlcance, vehiculoEnAlcance } from '../shared/alcance'
import {
  AlertaVehiculo, TipoVehiculo, VehiculoCreate, VehiculoUpdate,
  TIPOS_CON_SEGURO, TIPOS_CON_PERMISO, TIPOS_CON_SUCURSAL,
} from '../schemas/vehiculoSchema'
import {
  JOINS_HIJAS, EN_SEGUIMIENTO, PERMISO_ID_SQL, SEGURO_ID_SQL, SIN_SEGURO, SIN_TENENCIA,
  SUCURSAL_SQL, conHoy,
} from './vehiculosSql'

export interface VehiculoRow {
  id:           number
  tipo:         TipoVehiculo
  modelo_id:    number
  marca:        string
  modelo:       string
  serie:        string
  placas:       string | null
  /**
   * Cómo se le dice a la unidad en el patio: torton, rabon, camioneta, carro.
   * Es informativo y no gobierna nada —de eso se encarga `tipo`—; sirve para
   * nombrarla y buscarla. Null = sin capturar.
   */
  categoria:    string | null
  /**
   * Auto personal al que la empresa le paga la gasolina (migración 061). Está
   * para que sus recargas cuadren con las facturas; fuera de eso no se le da
   * seguimiento ni entra en los gráficos.
   */
  uso_personal: boolean
  status:       string | null
  /**
   * Lo que marca el tablero hoy. NO es la vida de la unidad: si el odómetro se
   * reinició alguna vez, lo anterior al reinicio no está aquí.
   *
   * Sigue siendo este el número contra el que compara quien captura un chequeo
   * o una recarga parado frente al velocímetro, y por eso no se toca.
   */
  kilometraje:  number | null
  /**
   * Los kilómetros que la unidad lleva de verdad: lo que marca el tablero más
   * todo lo que quedó atrás en cada reinicio. Igual a `kilometraje` en las
   * unidades que nunca se reiniciaron, que son casi todas.
   *
   * Es un derivado —se suma al leerlo— por lo mismo que el importe del IVA no
   * se guarda: una columna se desalinearía en cuanto se corrija el kilometraje
   * con el que se registró un reinicio. Ver la migración 053.
   */
  kilometraje_total: number | null
  /** Lo acumulado en reinicios anteriores. 0 —no null— si nunca se reinició. */
  km_reiniciado: number
  combustible:  string | null
  ubicacion:    string | null
  sucursal_id:  number | null
  sucursal:     string | null
  /**
   * Rota entre sucursales en vez de tener una (migración 068): la ve cualquier
   * responsable, y `sucursal_id` va en null.
   */
  sucursal_multiple: boolean
  tonelaje:     number | null
  // Tenencia: la pagan reparto y utilitarios. Tractocamiones, cajas de trailer y
  // montacargas no, por eso vive en las dos tablas hijas y no en `vehiculos`.
  // Solo la fecha de vencimiento: la tenencia no trae folio.
  tenencia_expiracion: string | null
  ruta_id:      number | null
  ruta:         string | null
  pies:         number | null
  fecha_compra: string | null
  // Seguro y permiso también viven en las hijas: las cajas de trailer no se
  // aseguran, y el permiso de circulación solo lo llevan reparto y utilitarios.
  seguro_id:        number | null
  seguro_poliza:    string | null
  seguro_compania:  string | null
  seguro_expiracion: string | null
  permiso_id:        number | null
  permiso_zona:      string | null
  permiso_expiracion: string | null
  modelo_anio:       string | null
  // Documentos que le faltan a esta unidad, ya resueltos por la API: qué tipos
  // llevan cada documento y qué cuenta como faltante se decide en un solo
  // lugar, y las pantallas solo pintan lo que llega.
  alertas:           AlertaDocumento[]
}

// Subconjunto de AlertaVehiculo que se puede resolver por vehículo con lo que
// ya trae la consulta. El atraso del programa no entra: depende del recorrido
// de fases contra el odómetro y lo clasifica el tablero.
export type AlertaDocumento = Extract<AlertaVehiculo, 'sin_seguro' | 'sin_tenencia'>

// La consulta devuelve un bit por aviso; hacia afuera se expone la lista, que
// es lo que las pantallas necesitan para pintar sus badges.
interface VehiculoRowSql extends Omit<VehiculoRow, 'alertas'> {
  alerta_sin_seguro:   boolean
  alerta_sin_tenencia: boolean
}

function conAlertas(row: VehiculoRowSql): VehiculoRow {
  const { alerta_sin_seguro, alerta_sin_tenencia, ...resto } = row
  const alertas: AlertaDocumento[] = []
  if (alerta_sin_seguro)   alertas.push('sin_seguro')
  if (alerta_sin_tenencia) alertas.push('sin_tenencia')
  return { ...resto, uso_personal: !!resto.uso_personal, sucursal_multiple: !!resto.sucursal_multiple, alertas }
}

// ── Shared SQL fragments ──────────────────────────────────────────────────────

// Lo que la unidad acumuló antes de sus reinicios de odómetro. Suma, no
// columna: ver la cabecera de la migración 053.
const KM_REINICIADO = `
  COALESCE((SELECT SUM(orr.km_al_reiniciar)
            FROM odometro_reinicios orr WHERE orr.vehiculo_id = v.id), 0)`

const SELECT_COLS = `
  v.id, v.tipo, v.modelo_id, v.fecha_compra,
  v.numero_serie AS serie, v.placas, v.categoria, v.uso_personal, v.sucursal_multiple,
  m.marca, m.nombre AS modelo,
  CASE WHEN v.tipo='camion'       THEN c.status       WHEN v.tipo='tractocamion' THEN t.status
       WHEN v.tipo='caja_trailer' THEN ct.status      WHEN v.tipo='utilitario'   THEN u.status
       WHEN v.tipo='montacargas'  THEN mc.status      END AS status,
  CASE WHEN v.tipo='camion'       THEN c.kilometraje   WHEN v.tipo='tractocamion' THEN t.kilometraje
       WHEN v.tipo='utilitario'   THEN u.kilometraje   ELSE NULL END AS kilometraje,
  -- Lo que se quedó atrás en los reinicios, y la vida completa de la unidad.
  -- El total es NULL cuando el tipo no lleva odómetro (una caja de tráiler):
  -- ahí no hay nada que sumar, y un 0 diría "recién comprada".
  ${KM_REINICIADO} AS km_reiniciado,
  CASE WHEN v.tipo='camion'       THEN c.kilometraje   WHEN v.tipo='tractocamion' THEN t.kilometraje
       WHEN v.tipo='utilitario'   THEN u.kilometraje   ELSE NULL END
    + ${KM_REINICIADO} AS kilometraje_total,
  CASE WHEN v.tipo='camion'       THEN c.combustible   WHEN v.tipo='tractocamion' THEN t.combustible
       WHEN v.tipo='utilitario'   THEN u.combustible   WHEN v.tipo='montacargas'  THEN mc.combustible
       ELSE NULL END AS combustible,
  CASE WHEN v.tipo='camion'       THEN c.ubicacion     WHEN v.tipo='utilitario'   THEN u.ubicacion
       WHEN v.tipo='montacargas'  THEN mc.ubicacion    ELSE NULL END AS ubicacion,
  ${SUCURSAL_SQL} AS sucursal_id, s.nombre AS sucursal,
  t.tonelaje,
  CONVERT(char(10),
    CASE WHEN v.tipo='camion'     THEN c.tenencia_expiracion
         WHEN v.tipo='utilitario' THEN u.tenencia_expiracion END, 23) AS tenencia_expiracion,
  COALESCE(t.ruta_id, ct.ruta_id) AS ruta_id, r.nombre AS ruta,
  ct.pies,
  ${SEGURO_ID_SQL} AS seguro_id, seg.poliza AS seguro_poliza, seg.compania AS seguro_compania,
  CONVERT(char(10), seg.fecha_expiracion, 23) AS seguro_expiracion,
  ${PERMISO_ID_SQL} AS permiso_id, per.zona_circulacion AS permiso_zona,
  CONVERT(char(10), per.fecha_expiracion, 23) AS permiso_expiracion,
  m.anio AS modelo_anio,
  -- Avisos resueltos aquí, con los mismos fragmentos que usa el filtro
  -- ?alerta=: antes cada pantalla los recalculaba por su cuenta y se le
  -- olvidaba alguna condición (las cajas seguían saliendo "sin seguro").
  CAST(CASE WHEN ${EN_SEGUIMIENTO} AND ${SIN_SEGURO}   THEN 1 ELSE 0 END AS bit) AS alerta_sin_seguro,
  CAST(CASE WHEN ${EN_SEGUIMIENTO} AND ${SIN_TENENCIA} THEN 1 ELSE 0 END AS bit) AS alerta_sin_tenencia
`

const JOINS = `
  FROM vehiculos v
  JOIN modelos m ON m.id = v.modelo_id
  ${JOINS_HIJAS}
  LEFT JOIN sucursales           s  ON s.id = ${SUCURSAL_SQL}
  LEFT JOIN rutas                r  ON r.id = COALESCE(t.ruta_id, ct.ruta_id)
  LEFT JOIN seguros              seg ON seg.id = ${SEGURO_ID_SQL}
  LEFT JOIN permisos_circulacion per ON per.id = ${PERMISO_ID_SQL}
`

// El atraso del programa no se puede resolver aquí: depende del recorrido de
// fases contra el odómetro y de los límites en meses de cada operación, y esa
// clasificación ya vive en el servicio del tablero. Llega resuelta, como una
// lista de ids separados por coma.
// La búsqueda va por palabras, no por frase: "ELF 100 2018" junta marca,
// modelo y año, que viven en columnas distintas, así que como frase no casaba
// con ninguna. Cada palabra tiene que aparecer en alguno de los campos, en el
// orden que sea. Se toman hasta MAX_TERMINOS; lo que sobre se ignora.
const MAX_TERMINOS = 6

function terminoBusqueda(i: number): string {
  const t = `@t${i}`
  return `(${t} IS NULL
         OR m.marca LIKE ${t} OR m.nombre LIKE ${t} OR m.anio LIKE ${t}
         OR v.numero_serie LIKE ${t} OR v.placas LIKE ${t}
         -- La categoría es como se le dice a la unidad en el patio ("torton"),
         -- así que es de las primeras cosas por las que se busca.
         OR v.categoria LIKE ${t})`
}

/** Las palabras de la búsqueda, cada una lista para un LIKE. */
export function terminos(search: string | undefined): (string | null)[] {
  const palabras = (search ?? '').trim().split(/\s+/).filter(Boolean).slice(0, MAX_TERMINOS)
  return Array.from({ length: MAX_TERMINOS }, (_, i) =>
    palabras[i] ? `%${palabras[i].replace(/[[%_]/g, '[$&]')}%` : null)
}

const WHERE_FILTER = `
  WHERE (@tipo     IS NULL OR v.tipo      = @tipo)
    AND (@modeloId IS NULL OR v.modelo_id = @modeloId)
    AND ${Array.from({ length: MAX_TERMINOS }, (_, i) => terminoBusqueda(i)).join(' AND ')}
    AND (@alerta IS NULL
         OR (${EN_SEGUIMIENTO}
             AND ((@alerta = 'sin_tenencia' AND ${SIN_TENENCIA})
               OR (@alerta = 'sin_seguro'   AND ${SIN_SEGURO})
               OR (@alerta = 'permiso_por_vencer'
                   AND ${PERMISO_ID_SQL} IS NOT NULL AND per.fecha_expiracion <= @limite)
               OR (@alerta = 'programa_atrasado'
                   AND v.id IN (SELECT TRY_CAST(value AS INT) FROM STRING_SPLIT(@idsAlerta, ','))))))
    -- La sucursal de quien pregunta (ver shared/alcance.ts). Con @alcance NULL
    -- no filtra nada.
    AND ${vehiculoEnAlcance('v.id')}
`

// ── Read ──────────────────────────────────────────────────────────────────────

export async function findAll(params: {
  offset: number; pageSize: number; search?: string; tipo?: TipoVehiculo; modelo_id?: number
  // Filtro de atención, con lo que hace falta para resolverlo: la fecha límite
  // de "por vencer" y los ids que el servicio ya clasificó.
  alerta?: AlertaVehiculo; limite?: string; idsAlerta?: number[]
}, alcance: Alcance = SIN_ACOTAR): Promise<{ data: VehiculoRow[]; total: number }> {
  const pool = await getPool()
  const req = conAlcance(conHoy(pool.request()), alcance)
  terminos(params.search).forEach((t, i) => req.input(`t${i}`, sql.NVarChar(100), t))
  req
    .input('tipo',      sql.NVarChar(20),  params.tipo     ?? null)
    .input('modeloId',  sql.Int,           params.modelo_id ?? null)
    .input('alerta',    sql.NVarChar(30),  params.alerta   ?? null)
    .input('limite',    sql.Date,          params.limite   ?? null)
    .input('idsAlerta', sql.NVarChar(sql.MAX), params.idsAlerta?.join(',') ?? '')
    .input('offset',   sql.Int,           params.offset)
    .input('pageSize', sql.Int,           params.pageSize)

  const result = await req.query(`
    SELECT ${SELECT_COLS} ${JOINS} ${WHERE_FILTER}
    ORDER BY v.tipo, m.marca, m.nombre, v.numero_serie
    OFFSET @offset ROWS FETCH NEXT @pageSize ROWS ONLY;

    SELECT COUNT(*) AS total ${JOINS} ${WHERE_FILTER};
  `)
  return {
    data: (result.recordsets[0] as unknown as VehiculoRowSql[]).map(conAlertas),
    total: result.recordsets[1][0].total,
  }
}

// Sin paginar: para reportes que necesitan la flota completa de una sola vez.
export async function findAllParaReporte(): Promise<VehiculoRow[]> {
  const pool = await getPool()
  const result = await conHoy(pool.request()).query(`
    SELECT ${SELECT_COLS} ${JOINS}
    -- El reporte es de la flotilla: los personales no entran (migración 061).
    WHERE v.uso_personal = 0
    ORDER BY v.tipo, m.marca, m.nombre, v.numero_serie
  `)
  return (result.recordset as VehiculoRowSql[]).map(conAlertas)
}

export async function findById(id: number): Promise<VehiculoRow | null> {
  const pool = await getPool()
  const result = await conHoy(pool.request())
    .input('id', sql.Int, id)
    .query(`SELECT ${SELECT_COLS} ${JOINS} WHERE v.id = @id`)
  const row = (result.recordset as VehiculoRowSql[])[0]
  return row ? conAlertas(row) : null
}

// ¿Ya hay un vehículo con este número de serie? exceptId excluye el propio al
// editar.
export async function existsSerie(serie: string, exceptId?: number): Promise<boolean> {
  const pool = await getPool()
  const r = await pool.request()
    .input('serie',  sql.NVarChar(80), serie)
    .input('except', sql.Int,          exceptId ?? null)
    .query('SELECT TOP 1 id FROM vehiculos WHERE numero_serie = @serie AND (@except IS NULL OR id <> @except)')
  return r.recordset.length > 0
}

// ¿Ya hay un vehículo con estas placas? (solo aplica a placas no vacías).
export async function existsPlacas(placas: string, exceptId?: number): Promise<boolean> {
  const pool = await getPool()
  const r = await pool.request()
    .input('placas', sql.NVarChar(20), placas)
    .input('except', sql.Int,          exceptId ?? null)
    .query('SELECT TOP 1 id FROM vehiculos WHERE placas = @placas AND (@except IS NULL OR id <> @except)')
  return r.recordset.length > 0
}

// ── Write ─────────────────────────────────────────────────────────────────────

export async function create(data: VehiculoCreate): Promise<VehiculoRow> {
  const pool = await getPool()
  const tx = pool.transaction()
  await tx.begin()
  try {
    const vRes = await tx.request()
      .input('modelo_id',    sql.Int,           data.modelo_id)
      .input('tipo',         sql.NVarChar(20),  data.tipo)
      .input('serie',        sql.NVarChar(80),  data.serie)
      .input('placas',       sql.NVarChar(20),  data.placas ?? null)
      .input('fechaCompra',  sql.Date,          data.fecha_compra ?? null)
      .input('categoria',    sql.NVarChar(60),  data.categoria ?? null)
      .input('personal',     sql.Bit,           data.uso_personal ?? false)
      .input('multiple',     sql.Bit,           !!data.sucursal_multiple)
      .query('INSERT INTO vehiculos (modelo_id, tipo, numero_serie, placas, fecha_compra, categoria, uso_personal, sucursal_multiple) OUTPUT INSERTED.id VALUES (@modelo_id, @tipo, @serie, @placas, @fechaCompra, @categoria, @personal, @multiple)')
    const vid = vRes.recordset[0].id
    // La de sucursal múltiple no tiene sucursal: rota entre todas.
    const sucursalId = data.sucursal_multiple ? null : data.sucursal_id ?? null

    // Seguro y permiso van en la tabla hija, y solo en las de los tipos que los
    // llevan: la columna ni existe en las demás. El servicio ya rechazó el
    // payload que traiga uno donde no aplica.
    const sub = tx.request().input('vid', sql.Int, vid)
    if (TIPOS_CON_SEGURO.includes(data.tipo))  sub.input('seguroId',  sql.Int, data.seguro_id ?? null)
    if (TIPOS_CON_PERMISO.includes(data.tipo)) sub.input('permisoId', sql.Int, data.permiso_id ?? null)
    if (data.tipo === 'camion') {
      await sub
        .input('combustible', sql.NVarChar(30),  data.combustible!)
        .input('km',          SQL_KM,           data.kilometraje ?? 0)
        .input('status',      sql.NVarChar(30),  data.status!)
        .input('ubicacion',   sql.NVarChar(200), data.ubicacion ?? null)
        .input('sucursal',    sql.Int,           sucursalId)
        .input('tenenciaExp', sql.Date,          data.tenencia_expiracion ?? null)
        .query('INSERT INTO camiones (vehiculo_id,combustible,kilometraje,status,ubicacion,sucursal_id,tenencia_expiracion,seguro_id,permiso_id) VALUES (@vid,@combustible,@km,@status,@ubicacion,@sucursal,@tenenciaExp,@seguroId,@permisoId)')
    } else if (data.tipo === 'tractocamion') {
      await sub
        .input('tonelaje',    sql.Int,          data.tonelaje!)
        .input('combustible', sql.NVarChar(30), data.combustible!)
        .input('km',          SQL_KM,          data.kilometraje ?? 0)
        .input('status',      sql.NVarChar(30), data.status!)
        .input('ruta',        sql.Int,          data.ruta_id!)
        // Sin tenencia: no la pagan. Las columnas siguen en la tabla hasta que
        // la migración 004 las tire, pero ya no se escriben.
        .query('INSERT INTO tractocamiones (vehiculo_id,tonelaje,combustible,kilometraje,status,ruta_id,seguro_id) VALUES (@vid,@tonelaje,@combustible,@km,@status,@ruta,@seguroId)')
    } else if (data.tipo === 'caja_trailer') {
      await sub
        .input('pies',   sql.Int,          data.pies!)
        .input('status', sql.NVarChar(30), data.status!)
        .input('ruta',   sql.Int,          data.ruta_id!)
        .query('INSERT INTO cajas_trailer (vehiculo_id,pies,status,ruta_id) VALUES (@vid,@pies,@status,@ruta)')
    } else if (data.tipo === 'montacargas') {
      await sub
        .input('combustible', sql.NVarChar(30),  data.combustible!)
        .input('ubicacion',   sql.NVarChar(200), data.ubicacion ?? null)
        .input('status',      sql.NVarChar(30),  data.status!)
        .input('sucursal',    sql.Int,           sucursalId)
        .query('INSERT INTO montacargas (vehiculo_id,combustible,ubicacion,status,sucursal_id,seguro_id) VALUES (@vid,@combustible,@ubicacion,@status,@sucursal,@seguroId)')
    } else {
      await sub
        .input('combustible', sql.NVarChar(30),  data.combustible!)
        .input('ubicacion',   sql.NVarChar(200), data.ubicacion ?? null)
        .input('status',      sql.NVarChar(30),  data.status!)
        .input('km',          SQL_KM,           data.kilometraje ?? 0)
        .input('tenenciaExp', sql.Date,          data.tenencia_expiracion ?? null)
        .input('sucursal',    sql.Int,           sucursalId)
        .query('INSERT INTO vehiculos_utilitarios (vehiculo_id,combustible,ubicacion,status,kilometraje,tenencia_expiracion,seguro_id,permiso_id,sucursal_id) VALUES (@vid,@combustible,@ubicacion,@status,@km,@tenenciaExp,@seguroId,@permisoId,@sucursal)')
    }

    await tx.commit()
    return (await findById(vid))!
  } catch (err) {
    await tx.rollback()
    throw err
  }
}

// Tabla donde vive el kilometraje de cada tipo. Cajas de trailer y montacargas
// no llevan odómetro, por eso no aparecen aquí.
const TABLA_KM: Partial<Record<TipoVehiculo, string>> = {
  camion:       'camiones',
  tractocamion: 'tractocamiones',
  utilitario:   'vehiculos_utilitarios',
}

// Sube el odómetro del vehículo al kilometraje reportado en un mantenimiento.
// Solo avanza: un mantenimiento capturado con fecha vieja (o con un km menor al
// ya registrado) no debe hacer retroceder el odómetro.
export async function avanzarKilometraje(vehiculoId: number, km: number): Promise<void> {
  const tabla = await tablaKmDe(vehiculoId)
  if (!tabla) return

  const pool = await getPool()
  await pool.request()
    .input('vid', sql.Int, vehiculoId)
    .input('km',  SQL_KM, km)
    .query(`
      UPDATE ${tabla} SET kilometraje=@km
      WHERE vehiculo_id=@vid AND (kilometraje IS NULL OR @km > kilometraje)
    `)
}

// Deja el odómetro exactamente en la lectura dada, aunque sea menor que la
// registrada. Es lo que necesita el chequeo de flotilla: ahí la lectura la toma
// alguien parado frente al tablero, así que manda sobre lo que traía el sistema
// (odómetro reemplazado, corregido o cargado mal antes). El resto de los
// módulos siguen usando `avanzarKilometraje`, que solo sube.
export async function fijarKilometraje(vehiculoId: number, km: number): Promise<void> {
  const tabla = await tablaKmDe(vehiculoId)
  if (!tabla) return

  const pool = await getPool()
  await pool.request()
    .input('vid', sql.Int, vehiculoId)
    .input('km',  SQL_KM, km)
    .query(`UPDATE ${tabla} SET kilometraje=@km WHERE vehiculo_id=@vid`)
}

/** Una unidad encontrada por lo que trae escrito un vale. */
export interface VehiculoEncontrado {
  id: number; marca: string; modelo: string; placas: string | null; serie: string
}

/**
 * Las unidades con estas placas (sin guiones ni espacios), o cuya serie
 * termina en estos dígitos: en el vale se escribe a mano "No. SERIE 237", que
 * son los últimos del VIN o el número económico. Para la lectura de la foto
 * del vale, que solo propone si sale UNA.
 */
export async function buscarPorPlacasOSerie(
  placas: string | null, finSerie: string | null,
): Promise<{ porPlacas: VehiculoEncontrado[]; porSerie: VehiculoEncontrado[] }> {
  const pool = await getPool()
  const cols = `v.id, m.marca, m.nombre AS modelo, v.placas, v.numero_serie AS serie`
  const sinSignos = `REPLACE(REPLACE(REPLACE(UPPER(v.placas), '-', ''), ' ', ''), '.', '')`
  const r = await pool.request()
    .input('placas', sql.NVarChar(20), placas)
    .input('serie',  sql.NVarChar(20), finSerie)
    .query(`
      SELECT ${cols} FROM vehiculos v JOIN modelos m ON m.id = v.modelo_id
      WHERE @placas IS NOT NULL AND ${sinSignos} = @placas;
      SELECT ${cols} FROM vehiculos v JOIN modelos m ON m.id = v.modelo_id
      WHERE @serie IS NOT NULL AND v.numero_serie LIKE '%' + @serie;`)
  const sets = r.recordsets as unknown as VehiculoEncontrado[][]
  return { porPlacas: sets[0] ?? [], porSerie: sets[1] ?? [] }
}

/**
 * Se corrigió a la baja una lectura (recarga, servicio) que había subido el
 * odómetro: el dedazo de 1,000,000 que se quedaba para siempre. Solo lo baja si
 * el odómetro sigue exactamente en la lectura vieja —es decir, fue ella quien
 * lo puso ahí y nada lo ha movido desde—; si otra lectura ya lo movió, no se
 * toca. Quien llama revisa antes que no haya lecturas posteriores.
 */
export async function corregirKilometraje(
  vehiculoId: number, kmViejo: number, kmNuevo: number,
): Promise<void> {
  const tabla = await tablaKmDe(vehiculoId)
  if (!tabla) return

  const pool = await getPool()
  await pool.request()
    .input('vid',   sql.Int, vehiculoId)
    .input('viejo', SQL_KM,  kmViejo)
    .input('nuevo', SQL_KM,  kmNuevo)
    .query(`UPDATE ${tabla} SET kilometraje=@nuevo WHERE vehiculo_id=@vid AND kilometraje=@viejo`)
}

/**
 * Lo que le toca al odómetro cuando se corrige la lectura de una recarga o un
 * servicio ya guardado (llamar DESPUÉS de guardar la corrección).
 *
 * - Si sube, el odómetro avanza, igual que al registrarla.
 * - Si baja y fue esa lectura la que dejó el odómetro donde está (ver
 *   `corregirKilometraje`), se baja con ella, salvo que la unidad ya tenga
 *   lecturas de días posteriores: ahí el odómetro es de esas, no de ésta.
 *
 * Una lectura que se quita (0 o null) no mueve nada: no se sabe a qué regresar.
 */
export async function ajustarPorCorreccion(
  vehiculoId: number, fecha: string,
  kmViejo: number | null | undefined, kmNuevo: number | null | undefined,
): Promise<void> {
  const viejo = Number(kmViejo ?? 0)
  const nuevo = Number(kmNuevo ?? 0)
  if (!(nuevo > 0) || nuevo === viejo) return
  if (nuevo > viejo) {
    await avanzarKilometraje(vehiculoId, nuevo)
    return
  }
  if (!(await hayLecturaPosterior(vehiculoId, fecha))) {
    await corregirKilometraje(vehiculoId, viejo, nuevo)
  }
}

/**
 * Si la unidad tiene alguna lectura de odómetro de un día POSTERIOR a `fecha`
 * —recarga, servicio, chequeo— o un reinicio después de ese día.
 *
 * Es lo que decide si una lectura vieja puede fijar el odómetro: el chequeo de
 * ayer que se quedó en papel trae una lectura real, pero si hoy ya hubo una
 * recarga más alta, fijarlo regresaría la unidad a ayer. Las del mismo día no
 * cuentan: no se sabe en qué orden se tomaron, y ahí el chequeo sigue mandando.
 */
export async function hayLecturaPosterior(
  vehiculoId: number, fecha: string, excluirChequeo?: number,
): Promise<boolean> {
  const pool = await getPool()
  const r = await pool.request()
    .input('vid',     sql.Int,  vehiculoId)
    .input('fecha',   sql.Date, fecha)
    .input('excluir', sql.Int,  excluirChequeo ?? null)
    .query(`
      SELECT CASE WHEN
        EXISTS (SELECT 1 FROM recargas_combustible rc
                WHERE rc.vehiculo_id = @vid AND rc.kilometraje > 0
                  AND rc.archivado_en IS NULL AND CAST(rc.fecha AS date) > @fecha)
        OR EXISTS (SELECT 1 FROM mantenimiento m
                   WHERE m.vehiculo_id = @vid AND m.km_actual > 0
                     AND CAST(m.fecha AS date) > @fecha)
        OR EXISTS (SELECT 1 FROM chequeos ch
                   WHERE ch.vehiculo_id = @vid AND ch.lectura IS NOT NULL
                     AND ch.fecha > @fecha AND (@excluir IS NULL OR ch.id <> @excluir))
        OR EXISTS (SELECT 1 FROM odometro_reinicios orr
                   WHERE orr.vehiculo_id = @vid AND orr.fecha > @fecha)
      THEN 1 ELSE 0 END AS hay`)
  return r.recordset[0].hay === 1
}

// ---------------------------------------------------------------------------
// Reinicios de odómetro
// ---------------------------------------------------------------------------
//
// El tablero se reemplaza o da la vuelta, y la unidad que traía 310,000 km
// amanece marcando 0. Lo que se guarda es el hecho —qué día y con cuántos
// kilómetros—; la vida acumulada es la suma de esos hechos. Ver la migración
// 053.

export interface ReinicioOdometro {
  id:              number
  vehiculo_id:     number
  fecha:           string
  km_al_reiniciar: number
  motivo:          string | null
  registrado_por:  string
  created_at:      string
}

export async function findReinicios(vehiculoId: number): Promise<ReinicioOdometro[]> {
  const pool = await getPool()
  const r = await pool.request()
    .input('vid', sql.Int, vehiculoId)
    .query(`
      SELECT id, vehiculo_id, CONVERT(char(10), fecha, 23) AS fecha,
             km_al_reiniciar, motivo, registrado_por, created_at
      FROM odometro_reinicios
      WHERE vehiculo_id = @vid
      ORDER BY fecha DESC, id DESC`)
  return r.recordset
}

/**
 * Registra que el odómetro se puso en cero, en una sola transacción con el
 * tablero que se deja en su nueva lectura.
 *
 * Las dos cosas van juntas o no van: guardar el tramo sin poner el tablero en
 * cero contaría esos kilómetros dos veces —una en el acumulado y otra en la
 * lectura que sigue ahí—, y ponerlo en cero sin guardar el tramo borraría de
 * golpe la vida de la unidad. Es el mismo criterio que el lote y su existencia.
 */
export async function registrarReinicio(
  vehiculoId: number, tabla: string,
  datos: { fecha: string; kmAlReiniciar: number; kmNuevo: number; motivo: string | null },
  registradoPor: string,
): Promise<ReinicioOdometro> {
  const pool = await getPool()
  const tx = pool.transaction()
  await tx.begin()
  try {
    const r = await tx.request()
      .input('vid',    sql.Int,           vehiculoId)
      .input('fecha',  sql.Date,          datos.fecha)
      .input('km',     SQL_KM,           datos.kmAlReiniciar)
      .input('motivo', sql.NVarChar(200), datos.motivo)
      .input('quien',  sql.NVarChar(120), registradoPor)
      .query(`
        INSERT INTO odometro_reinicios
          (vehiculo_id, fecha, km_al_reiniciar, motivo, registrado_por)
        OUTPUT INSERTED.id
        VALUES (@vid, @fecha, @km, @motivo, @quien)`)

    // El tablero queda en lo que marque ahora, que casi siempre es 0 pero no
    // tiene por qué: entre el reinicio y la captura la unidad pudo rodar.
    await tx.request()
      .input('vid', sql.Int, vehiculoId)
      .input('km',  SQL_KM, datos.kmNuevo)
      .query(`UPDATE ${tabla} SET kilometraje = @km WHERE vehiculo_id = @vid`)

    await tx.commit()
    const creado = (await findReinicios(vehiculoId)).find((x) => x.id === r.recordset[0].id)
    return creado!
  } catch (err) {
    await tx.rollback()
    throw err
  }
}

/** La tabla donde vive el odómetro de este vehículo, o undefined si no lleva. */
export async function tablaKmDeVehiculo(vehiculoId: number): Promise<string | undefined> {
  return tablaKmDe(vehiculoId)
}

async function tablaKmDe(vehiculoId: number): Promise<string | undefined> {
  const pool = await getPool()
  const r = await pool.request()
    .input('vid', sql.Int, vehiculoId)
    .query('SELECT tipo FROM vehiculos WHERE id=@vid')
  const tipo: TipoVehiculo | undefined = r.recordset[0]?.tipo
  return tipo ? TABLA_KM[tipo] : undefined
}

export async function update(id: number, tipo: TipoVehiculo, data: VehiculoUpdate): Promise<VehiculoRow | null> {
  const pool = await getPool()

  // Update base table
  const baseReq = pool.request().input('id', sql.Int, id)
  const baseSets: string[] = []
  if (data.modelo_id   !== undefined) { baseReq.input('modelo_id',   sql.Int,           data.modelo_id);   baseSets.push('modelo_id=@modelo_id') }
  if (data.serie       !== undefined) { baseReq.input('serie',       sql.NVarChar(80),  data.serie);       baseSets.push('numero_serie=@serie') }
  if ('placas' in data)               { baseReq.input('placas',     sql.NVarChar(20),  data.placas ?? null); baseSets.push('placas=@placas') }
  if ('fecha_compra' in data)         { baseReq.input('fechaCompra', sql.Date,          data.fecha_compra ?? null); baseSets.push('fecha_compra=@fechaCompra') }
  if ('categoria' in data)            { baseReq.input('categoria',   sql.NVarChar(60),  data.categoria ?? null);    baseSets.push('categoria=@categoria') }
  if (data.uso_personal !== undefined) { baseReq.input('personal',  sql.Bit,           data.uso_personal);         baseSets.push('uso_personal=@personal') }

  // Sucursal y múltiple se excluyen: marcarla múltiple le quita la sucursal, y
  // mandarle una sucursal le quita lo múltiple. Así nunca quedan las dos, ni
  // ninguna por un formulario que solo mandó una.
  const conSucursal = TIPOS_CON_SUCURSAL.includes(tipo)
  const aMultiple = conSucursal && data.sucursal_multiple === true
  const aSucursal = conSucursal && !aMultiple && data.sucursal_id !== undefined
  if (aMultiple || aSucursal) {
    baseReq.input('multiple', sql.Bit, aMultiple); baseSets.push('sucursal_multiple=@multiple')
  }
  if (baseSets.length) await baseReq.query(`UPDATE vehiculos SET ${baseSets.join(',')} WHERE id=@id`)

  // Update subtable
  const sub = pool.request().input('vid', sql.Int, id)
  const subSets: string[] = []

  // Seguro y permiso son columnas de la hija, y solo de los tipos que los
  // llevan. Para un tipo que no lo lleva se ignora en silencio: el servicio ya
  // rechaza el payload que lo traiga con valor, así que aquí solo puede quedar
  // el null que manda un formulario donde el campo ni se muestra.
  if ('seguro_id' in data && TIPOS_CON_SEGURO.includes(tipo)) {
    sub.input('seguroId', sql.Int, data.seguro_id ?? null); subSets.push('seguro_id=@seguroId')
  }
  if ('permiso_id' in data && TIPOS_CON_PERMISO.includes(tipo)) {
    sub.input('permisoId', sql.Int, data.permiso_id ?? null); subSets.push('permiso_id=@permisoId')
  }
  if (aMultiple || aSucursal) {
    sub.input('sucursal', sql.Int, aMultiple ? null : data.sucursal_id); subSets.push('sucursal_id=@sucursal')
  }

  if (tipo === 'camion') {
    if (data.combustible  !== undefined) { sub.input('combustible', sql.NVarChar(30),  data.combustible);  subSets.push('combustible=@combustible') }
    if (data.kilometraje  !== undefined) { sub.input('km',          SQL_KM,           data.kilometraje);  subSets.push('kilometraje=@km') }
    if (data.status       !== undefined) { sub.input('status',      sql.NVarChar(30),  data.status);       subSets.push('status=@status') }
    if ('ubicacion' in data)             { sub.input('ubicacion',   sql.NVarChar(200), data.ubicacion ?? null); subSets.push('ubicacion=@ubicacion') }
    if ('tenencia_expiracion' in data)   { sub.input('tenenciaExp', sql.Date,          data.tenencia_expiracion ?? null); subSets.push('tenencia_expiracion=@tenenciaExp') }
    if (subSets.length) await sub.query(`UPDATE camiones SET ${subSets.join(',')} WHERE vehiculo_id=@vid`)
  } else if (tipo === 'tractocamion') {
    if (data.tonelaje     !== undefined) { sub.input('tonelaje',    sql.Int,           data.tonelaje);     subSets.push('tonelaje=@tonelaje') }
    if (data.combustible  !== undefined) { sub.input('combustible', sql.NVarChar(30),  data.combustible);  subSets.push('combustible=@combustible') }
    if (data.kilometraje  !== undefined) { sub.input('km',          SQL_KM,           data.kilometraje);  subSets.push('kilometraje=@km') }
    if (data.status       !== undefined) { sub.input('status',      sql.NVarChar(30),  data.status);       subSets.push('status=@status') }
    if (data.ruta_id      !== undefined) { sub.input('ruta',        sql.Int,           data.ruta_id);      subSets.push('ruta_id=@ruta') }
    // La tenencia no se toca: los tractocamiones no la pagan.
    if (subSets.length) await sub.query(`UPDATE tractocamiones SET ${subSets.join(',')} WHERE vehiculo_id=@vid`)
  } else if (tipo === 'caja_trailer') {
    if (data.pies    !== undefined) { sub.input('pies',   sql.Int,          data.pies);    subSets.push('pies=@pies')     }
    if (data.status  !== undefined) { sub.input('status', sql.NVarChar(30), data.status);  subSets.push('status=@status') }
    if (data.ruta_id !== undefined) { sub.input('ruta',   sql.Int,          data.ruta_id); subSets.push('ruta_id=@ruta')  }
    if (subSets.length) await sub.query(`UPDATE cajas_trailer SET ${subSets.join(',')} WHERE vehiculo_id=@vid`)
  } else if (tipo === 'montacargas') {
    if (data.combustible !== undefined) { sub.input('combustible', sql.NVarChar(30),  data.combustible);  subSets.push('combustible=@combustible') }
    if ('ubicacion' in data)            { sub.input('ubicacion',   sql.NVarChar(200), data.ubicacion ?? null); subSets.push('ubicacion=@ubicacion') }
    if (data.status      !== undefined) { sub.input('status',      sql.NVarChar(30),  data.status);       subSets.push('status=@status')       }
    if (subSets.length) await sub.query(`UPDATE montacargas SET ${subSets.join(',')} WHERE vehiculo_id=@vid`)
  } else {
    if (data.combustible  !== undefined) { sub.input('combustible', sql.NVarChar(30),  data.combustible);  subSets.push('combustible=@combustible') }
    if ('ubicacion' in data)             { sub.input('ubicacion',   sql.NVarChar(200), data.ubicacion ?? null); subSets.push('ubicacion=@ubicacion') }
    if (data.status       !== undefined) { sub.input('status',      sql.NVarChar(30),  data.status);       subSets.push('status=@status')       }
    if (data.kilometraje  !== undefined) { sub.input('km',          SQL_KM,           data.kilometraje);  subSets.push('kilometraje=@km')      }
    if ('tenencia_expiracion' in data)   { sub.input('tenenciaExp', sql.Date,          data.tenencia_expiracion ?? null); subSets.push('tenencia_expiracion=@tenenciaExp') }
    if (subSets.length) await sub.query(`UPDATE vehiculos_utilitarios SET ${subSets.join(',')} WHERE vehiculo_id=@vid`)
  }

  return findById(id)
}

/**
 * Las categorías ya escritas en la flota, para sugerirlas en el formulario. No
 * hay catálogo: el vocabulario se arma con lo capturado, igual que las
 * categorías de pendiente y las compañías de seguro.
 */
export async function findCategorias(): Promise<string[]> {
  const pool = await getPool()
  const r = await pool.request().query(`
    SELECT DISTINCT categoria FROM vehiculos
    WHERE categoria IS NOT NULL
    ORDER BY categoria`)
  return r.recordset.map((row: { categoria: string }) => row.categoria)
}
