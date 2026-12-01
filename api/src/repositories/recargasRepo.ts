import * as sql from 'mssql'
import { getPool } from '../shared/db'
import { SQL_KM } from '../shared/km'
import { RecargaCreate, RecargaEmergencia, RecargaUpdate, TicketRecarga } from '../schemas/recargaSchema'
import { Alcance, conAlcance, vehiculoEnAlcance } from '../shared/alcance'
import type { ProductoRecarga } from '../shared/combustible'
import { combustibleDe, kmAbsoluto } from './vehiculosSql'

/** Un ticket de la bomba. Los trailers traen uno por tanque (migración 059). */
export interface Ticket {
  id:     number
  litros: number
  costo:  number
  /** Número de despacho de la bomba (migración 082): casa exacto con la factura. */
  despacho: string | null
  /** Hora que imprime el ticket, "HH:MM". */
  hora:     string | null
}

// Las columnas del ticket, con la hora ya como "HH:MM": mssql devuelve TIME
// como un Date de 1970 y serializado saldría con fecha y zona.
const COLS_TICKET = `t.id, t.litros, t.costo, t.despacho, CONVERT(char(5), t.hora, 108) AS hora`

function aTicket(t: { id: number; litros: unknown; costo: unknown; despacho: string | null; hora: string | null }): Ticket {
  return { id: t.id, litros: Number(t.litros), costo: Number(t.costo), despacho: t.despacho ?? null, hora: t.hora ?? null }
}

export interface RecargaConGasolinera {
  id:            number
  vehiculo_id:   number
  // Null solo en las recargas de emergencia (migración 056).
  gasolinera_id: number | null
  conductor_id:  number
  vale_id:       number | null
  emergencia:    boolean
  fecha:         string
  litros:        number
  costo:         number
  kilometraje:   number | null
  /** Diesel, Magna o Premium. Null = no se sabe (migración 063). */
  producto:      ProductoRecarga | null
  /**
   * El combustible del vehículo, hoy. Con él decide el formulario si pregunta
   * Magna o Premium al corregir la recarga.
   */
  vehiculo_combustible: string | null
  gasolinera:    string | null
  ubicacion:     string | null
  conductor:     string
  vale_folio:    string | null
  vale_fecha:    string | null
  // Correo de quien la capturó: decide si el practicante la puede corregir.
  // Null si no se sabe (migración 062).
  capturado_por: string | null
  capturado_por_nombre: string | null
  /**
   * La factura de gasolinera desde la que se registró porque el chofer no la
   * reportó (migración 069), y su folio. Null en las reportadas a tiempo.
   */
  desde_factura_id:    number | null
  desde_factura_folio: string | null
  // `litros` y `costo` de arriba son la suma de estos.
  tickets:       Ticket[]
  /**
   * Archivada: se capturó de más y ya no cuenta para nada (migración 081).
   * Los listados no la traen salvo que se pidan las archivadas.
   */
  archivado_en:     string | null
  archivado_motivo: string | null
}

// El vale entra con LEFT JOIN: las recargas registradas antes de que el vale
// fuera obligatorio no tienen ninguno y deben seguir apareciendo en el listado.
// La gasolinera también: las de emergencia no la llevan.
const SELECT_RECARGA = `
  SELECT r.id, r.vehiculo_id, r.gasolinera_id, r.conductor_id, r.vale_id, r.fecha,
         r.litros, r.costo, r.kilometraje, r.emergencia, r.capturado_por,
         r.producto, ${combustibleDe('r.vehiculo_id')} AS vehiculo_combustible,
         cap.nombre AS capturado_por_nombre,
         g.nombre AS gasolinera, g.ubicacion,
         c.nombre AS conductor,
         vg.folio AS vale_folio,
         CONVERT(char(10), vg.fecha, 23) AS vale_fecha,
         r.desde_factura_id, fd.folio AS desde_factura_folio,
         CONVERT(varchar(19), r.archivado_en, 126) AS archivado_en, r.archivado_motivo
  FROM recargas_combustible r
  LEFT JOIN gasolineras g  ON g.id = r.gasolinera_id
  JOIN conductores c       ON c.id = r.conductor_id
  LEFT JOIN vales_gasolina vg ON vg.id = r.vale_id
  LEFT JOIN facturas_gasolina fd ON fd.id = r.desde_factura_id
  -- El nombre de quien la capturó, para el seguimiento. APPLY y no JOIN: nada
  -- garantiza que el correo no se repita en usuarios, y un JOIN duplicaría
  -- la recarga.
  OUTER APPLY (
    SELECT TOP 1 NULLIF(LTRIM(RTRIM(u.nombre)), '') AS nombre
    FROM usuarios u WHERE LTRIM(RTRIM(u.email)) = r.capturado_por
  ) cap
`

// Los tickets van en una segunda consulta y no en un JOIN: con JOIN la recarga
// saldría repetida una vez por ticket y cada listado tendría que volver a
// juntarla.
async function conTickets<T extends { id: number; tickets: Ticket[] }>(
  recargas: Omit<T, 'tickets'>[],
): Promise<T[]> {
  const porRecarga = new Map<number, Ticket[]>(recargas.map((r) => [r.id, []]))
  if (recargas.length) {
    const pool = await getPool()
    const r = await pool.request()
      .input('ids', sql.NVarChar(sql.MAX), recargas.map((x) => x.id).join(','))
      .query(`
        SELECT ${COLS_TICKET}, t.recarga_id
        FROM recargas_combustible_tickets t
        WHERE t.recarga_id IN (SELECT CAST(value AS INT) FROM STRING_SPLIT(@ids, ','))
        ORDER BY t.recarga_id, t.id`)
    for (const t of r.recordset) {
      porRecarga.get(t.recarga_id)?.push(aTicket(t))
    }
  }
  return recargas.map((r) => ({ ...r, tickets: porRecarga.get(r.id) ?? [] }) as T)
}

/**
 * Las activas, o con `archivadas` solo las archivadas: nunca revueltas. Los
 * listados alimentan totales, rendimiento y reportes en la pantalla, y una
 * archivada que se colara contaría sin que nadie lo notara.
 */
function filtroArchivadas(archivadas: boolean): string {
  return archivadas ? 'r.archivado_en IS NOT NULL' : 'r.archivado_en IS NULL'
}

export async function findByVehiculo(vehiculoId: number, archivadas = false): Promise<RecargaConGasolinera[]> {
  const pool = await getPool()
  const r = await pool.request()
    .input('vid', sql.Int, vehiculoId)
    .query(`${SELECT_RECARGA} WHERE r.vehiculo_id = @vid AND ${filtroArchivadas(archivadas)}
            ORDER BY r.fecha DESC, r.id DESC`)
  return conTickets<RecargaConGasolinera>(r.recordset)
}

/** Recarga del listado general: trae además qué vehículo se recargó. */
export interface RecargaConVehiculo extends RecargaConGasolinera {
  marca:  string
  modelo: string
  serie:  string
  placas: string | null
}

// Las recargas de toda la flota, para la pestaña Recargas de Vales de gasolina.
// El alcance se aplica aquí y no con `soloVisibles`: a diferencia de los vales,
// las recargas se acumulan con cada carga y no tiene caso traerlas todas para
// tirar la mayoría en memoria.
export async function findAll(alcance: Alcance, archivadas = false): Promise<RecargaConVehiculo[]> {
  const pool = await getPool()
  const r = await conAlcance(pool.request(), alcance)
    .query(`
      SELECT r.id, r.vehiculo_id, r.gasolinera_id, r.conductor_id, r.vale_id,
             CONVERT(char(10), r.fecha, 23) AS fecha,
             r.litros, r.costo, r.kilometraje, r.emergencia, r.capturado_por,
             r.producto, ${combustibleDe('r.vehiculo_id')} AS vehiculo_combustible,
             cap.nombre AS capturado_por_nombre,
             g.nombre AS gasolinera, g.ubicacion,
             c.nombre AS conductor,
             vg.folio AS vale_folio,
             CONVERT(char(10), vg.fecha, 23) AS vale_fecha,
             r.desde_factura_id, fd.folio AS desde_factura_folio,
             CONVERT(varchar(19), r.archivado_en, 126) AS archivado_en, r.archivado_motivo,
             m.marca, m.nombre AS modelo, v.numero_serie AS serie, v.placas
      FROM recargas_combustible r
      LEFT JOIN gasolineras g  ON g.id = r.gasolinera_id
      JOIN conductores c       ON c.id = r.conductor_id
      JOIN vehiculos   v       ON v.id = r.vehiculo_id
      JOIN modelos     m       ON m.id = v.modelo_id
      LEFT JOIN vales_gasolina vg ON vg.id = r.vale_id
      LEFT JOIN facturas_gasolina fd ON fd.id = r.desde_factura_id
      OUTER APPLY (
        SELECT TOP 1 NULLIF(LTRIM(RTRIM(u.nombre)), '') AS nombre
        FROM usuarios u WHERE LTRIM(RTRIM(u.email)) = r.capturado_por
      ) cap
      WHERE ${vehiculoEnAlcance('r.vehiculo_id')} AND ${filtroArchivadas(archivadas)}
      ORDER BY r.fecha DESC, r.id DESC`)
  return conTickets<RecargaConVehiculo>(r.recordset)
}

export async function findById(id: number): Promise<RecargaConGasolinera | null> {
  const pool = await getPool()
  const r = await pool.request()
    .input('id', sql.Int, id)
    .query(`${SELECT_RECARGA} WHERE r.id = @id`)
  if (!r.recordset[0]) return null
  return (await conTickets<RecargaConGasolinera>(r.recordset))[0]
}

/** Los tickets que ya tiene una recarga. */
export async function ticketsDe(recargaId: number): Promise<Ticket[]> {
  const pool = await getPool()
  const r = await pool.request()
    .input('id', sql.Int, recargaId)
    .query(`SELECT ${COLS_TICKET} FROM recargas_combustible_tickets t WHERE t.recarga_id = @id ORDER BY t.id`)
  return r.recordset.map(aTicket)
}

/**
 * Deja los tickets de la recarga exactamente como vienen y vuelve a sumar
 * `litros` y `costo` en la recarga, dentro de la transacción que la escribe:
 * la suma y sus tickets no pueden quedar en desacuerdo ni un momento.
 *
 * El que trae `id` se corrige; el que no, se da de alta; el que ya no viene se
 * borra. Si ese estaba casado con un renglón de una factura abierta (las
 * conciliadas las detiene la función antes), el renglón se suelta y vuelve a
 * quedar sin casar, que es lo cierto: ese ticket ya no existe.
 */
async function escribirTickets(
  tx: sql.Transaction, recargaId: number, tickets: TicketRecarga[],
): Promise<void> {
  const conservar = tickets.map((t) => t.id).filter((id): id is number => id !== undefined)
  const quitar = `
    WHERE recarga_id = @rid
      AND id NOT IN (SELECT CAST(value AS INT) FROM STRING_SPLIT(@conservar, ','))`
  await tx.request()
    .input('rid',       sql.Int, recargaId)
    .input('conservar', sql.NVarChar(200), conservar.join(','))
    .query(`
      UPDATE facturas_gasolina_renglones SET ticket_id = NULL, recarga_id = NULL
      WHERE ticket_id IN (SELECT id FROM recargas_combustible_tickets ${quitar});
      DELETE FROM recargas_combustible_tickets ${quitar};`)

  for (const t of tickets) {
    const req = tx.request()
      .input('rid',    sql.Int, recargaId)
      .input('litros', sql.Decimal(10, 3), t.litros)
      .input('costo',  sql.Decimal(18, 2), t.costo)
    // Despacho y hora: ausentes no se tocan (la PWA vieja no los manda y
    // borrarlos al corregir los litros perdería lo que leyó la foto).
    req.input('despacho', sql.NVarChar(30), t.despacho ?? null)
    req.input('hora',     sql.VarChar(5),   t.hora ?? null)
    if (t.id !== undefined) {
      const extra = [
        t.despacho !== undefined ? 'despacho = @despacho' : null,
        t.hora     !== undefined ? 'hora = CAST(@hora AS time(0))' : null,
      ].filter(Boolean).map((x) => `, ${x}`).join('')
      await req.input('tid', sql.Int, t.id).query(`
        UPDATE recargas_combustible_tickets SET litros = @litros, costo = @costo${extra}
        WHERE id = @tid AND recarga_id = @rid`)
    } else {
      await req.query(`
        INSERT INTO recargas_combustible_tickets (recarga_id, litros, costo, despacho, hora)
        VALUES (@rid, @litros, @costo, @despacho, CAST(@hora AS time(0)))`)
    }
  }

  await tx.request()
    .input('rid', sql.Int, recargaId)
    .query(`
      UPDATE r SET litros = t.litros, costo = t.costo
      FROM recargas_combustible r
      CROSS APPLY (
        SELECT SUM(litros) AS litros, SUM(costo) AS costo
        FROM recargas_combustible_tickets WHERE recarga_id = r.id
      ) t
      WHERE r.id = @rid`)
}

/** Corre `fn` en una transacción: la recarga y sus tickets se escriben juntos. */
async function enTransaccion<T>(fn: (tx: sql.Transaction) => Promise<T>): Promise<T> {
  const pool = await getPool()
  const tx = pool.transaction()
  await tx.begin()
  try {
    const r = await fn(tx)
    await tx.commit()
    return r
  } catch (err) {
    await tx.rollback()
    throw err
  }
}

// La suma entra ya en el INSERT —la tabla es anterior a las migraciones y no
// se sabe si un CHECK rechaza el cero— y `escribirTickets` la vuelve a calcular
// en SQL, que es la que vale.
function sumar(tickets: { litros: number; costo: number }[]) {
  return {
    litros: tickets.reduce((s, t) => s + t.litros, 0),
    costo:  tickets.reduce((s, t) => s + t.costo, 0),
  }
}

// `corregirVale`: el vale se emitió para otra unidad y quien captura dijo que
// era para esta. Se le cambia en la misma transacción para que el vale y su
// recarga no discrepen nunca, ni si el INSERT falla.
export async function create(
  vehiculoId: number, data: RecargaCreate, producto: ProductoRecarga | null, capturadoPor: string,
  corregirVale = false,
): Promise<RecargaConGasolinera> {
  const suma = sumar(data.tickets)
  const id = await enTransaccion(async (tx) => {
    if (corregirVale) {
      await tx.request()
        .input('vale_id',     sql.Int, data.vale_id)
        .input('vehiculo_id', sql.Int, vehiculoId)
        .query('UPDATE vales_gasolina SET vehiculo_id = @vehiculo_id WHERE id = @vale_id')
    }
    const r = await tx.request()
      .input('vehiculo_id',   sql.Int, vehiculoId)
      .input('gasolinera_id', sql.Int, data.gasolinera_id)
      .input('conductor_id',  sql.Int, data.conductor_id)
      .input('vale_id',       sql.Int, data.vale_id)
      .input('fecha',         sql.Date, data.fecha)
      .input('litros',        sql.Decimal(10, 3), suma.litros)
      .input('costo',         sql.Decimal(18, 2), suma.costo)
      .input('kilometraje',   SQL_KM, data.kilometraje)
      .input('producto',      sql.NVarChar(10), producto)
      .input('capturado_por', sql.NVarChar(120), capturadoPor)
      .query(`
        INSERT INTO recargas_combustible (vehiculo_id, gasolinera_id, conductor_id, vale_id, fecha, litros, costo, kilometraje, producto, capturado_por)
        OUTPUT INSERTED.id
        VALUES (@vehiculo_id, @gasolinera_id, @conductor_id, @vale_id, @fecha, @litros, @costo, @kilometraje, @producto, @capturado_por)
      `)
    const nueva = r.recordset[0].id as number
    // Sin ids: al registrar todos son nuevos, diga lo que diga el cuerpo.
    await escribirTickets(tx, nueva, data.tickets.map(({ litros, costo, despacho, hora }) => ({ litros, costo, despacho, hora })))
    return nueva
  })
  return findById(id) as Promise<RecargaConGasolinera>
}

// Sin gasolinera ni vale, que es lo único que el CHECK CK_recargas_emergencia
// acepta en una recarga marcada como emergencia. El kilometraje queda NULL:
// nadie lo leyó.
export async function createEmergencia(
  vehiculoId: number, data: RecargaEmergencia, producto: ProductoRecarga | null, capturadoPor: string,
): Promise<RecargaConGasolinera> {
  const id = await enTransaccion(async (tx) => {
    const r = await tx.request()
      .input('vehiculo_id',  sql.Int, vehiculoId)
      .input('conductor_id', sql.Int, data.conductor_id)
      .input('fecha',        sql.Date, data.fecha)
      .input('litros',       sql.Decimal(10, 3), data.litros)
      .input('costo',        sql.Decimal(18, 2), data.costo)
      .input('producto',     sql.NVarChar(10), producto)
      .input('capturado_por', sql.NVarChar(120), capturadoPor)
      .query(`
        INSERT INTO recargas_combustible (vehiculo_id, conductor_id, fecha, litros, costo, emergencia, producto, capturado_por)
        OUTPUT INSERTED.id
        VALUES (@vehiculo_id, @conductor_id, @fecha, @litros, @costo, 1, @producto, @capturado_por)
      `)
    const nueva = r.recordset[0].id as number
    await escribirTickets(tx, nueva, [{ litros: data.litros, costo: data.costo }])
    return nueva
  })
  return findById(id) as Promise<RecargaConGasolinera>
}

/**
 * Lo que se puede cambiar de una recarga. Los tickets ya vienen resueltos por
 * el servicio: un `litros`/`costo` suelto ya se volvió el ticket que corrige.
 */
export type CambiosRecarga = Omit<RecargaUpdate, 'litros' | 'costo' | 'producto'> & {
  /** Ya resuelto contra el combustible del vehículo. */
  producto?: ProductoRecarga | null
}

export async function update(id: number, data: CambiosRecarga): Promise<RecargaConGasolinera | null> {
  await enTransaccion(async (tx) => {
    const sets: string[] = []
    const req = tx.request().input('id', sql.Int, id)

    if (data.gasolinera_id !== undefined) {
      req.input('gasolinera_id', sql.Int, data.gasolinera_id)
      sets.push('gasolinera_id = @gasolinera_id')
    }
    if (data.conductor_id !== undefined) {
      req.input('conductor_id', sql.Int, data.conductor_id)
      sets.push('conductor_id = @conductor_id')
    }
    if (data.vale_id !== undefined) {
      req.input('vale_id', sql.Int, data.vale_id)
      sets.push('vale_id = @vale_id')
    }
    if (data.fecha !== undefined) {
      req.input('fecha', sql.Date, data.fecha)
      sets.push('fecha = @fecha')
    }
    if (data.kilometraje !== undefined) {
      req.input('kilometraje', SQL_KM, data.kilometraje)
      sets.push('kilometraje = @kilometraje')
    }
    if (data.producto !== undefined) {
      req.input('producto', sql.NVarChar(10), data.producto)
      sets.push('producto = @producto')
    }

    if (sets.length) {
      await req.query(`UPDATE recargas_combustible SET ${sets.join(', ')} WHERE id = @id`)
    }
    if (data.tickets) await escribirTickets(tx, id, data.tickets)
  })
  return findById(id)
}

// ¿El vale ya se usó en otra recarga? exceptId excluye la propia al editar.
// Duplica lo que garantiza el índice único UQ_recargas_vale, pero permite
// responder con un mensaje claro en vez de un error del motor.
export async function valeUsado(valeId: number, exceptId?: number): Promise<boolean> {
  const pool = await getPool()
  const r = await pool.request()
    .input('vale_id', sql.Int, valeId)
    .input('except',  sql.Int, exceptId ?? null)
    .query(`SELECT TOP 1 id FROM recargas_combustible
            WHERE vale_id = @vale_id AND archivado_en IS NULL
              AND (@except IS NULL OR id <> @except)`)
  return r.recordset.length > 0
}

/**
 * ¿El vale se dio por perdido? Un vale archivado no se puede gastar: alguien ya
 * decidió que ese papel no iba a aparecer, y aceptarlo ahora dejaría una
 * recarga colgando de un folio que el sistema da por muerto. Si de verdad
 * apareció, se restaura y entonces sí. Ver la migración 055.
 */
export async function valeArchivado(id: number): Promise<boolean> {
  const pool = await getPool()
  const r = await pool.request()
    .input('id', sql.Int, id)
    .query('SELECT TOP 1 1 AS si FROM vales_gasolina WHERE id = @id AND archivado_en IS NOT NULL')
  return r.recordset.length > 0
}

// Vehículo al que pertenece un vale, o null si el vale no existe. Sirve para
// rechazar un vale emitido para otra unidad.
export async function valeVehiculo(id: number): Promise<number | null> {
  const pool = await getPool()
  const r = await pool.request()
    .input('id', sql.Int, id)
    .query('SELECT vehiculo_id FROM vales_gasolina WHERE id = @id')
  return r.recordset[0]?.vehiculo_id ?? null
}

/**
 * El combustible del vehículo, o `undefined` si el vehículo no existe (null es
 * que existe pero no tiene, como las cajas de trailer).
 */
export async function combustibleDelVehiculo(id: number): Promise<string | null | undefined> {
  const pool = await getPool()
  const r = await pool.request()
    .input('id', sql.Int, id)
    .query(`SELECT ${combustibleDe('@id')} AS combustible FROM vehiculos WHERE id = @id`)
  return r.recordset.length ? r.recordset[0].combustible : undefined
}

/**
 * Todo lo que se ha gastado en una gasolinera.
 *
 * El dinero vive en la recarga y solo ahí: el vale de gasolina no guarda costo
 * ni gasolinera —es el papel que autoriza a cargar, con su folio, su chofer y
 * su unidad—, así que sumar vales daría un gasto que no existe. Lo que sí hace
 * el vale es identificar la carga, y por eso su folio viaja en cada renglón.
 *
 * Se devuelve plano y de lo más reciente a lo más viejo; los totales y el
 * agrupado por año los arma la pantalla.
 */
export interface ConsumoGasolinera {
  id:           number
  fecha:        string
  vehiculo_id:  number
  vehiculo:     string
  conductor:    string
  vale_folio:   string | null
  litros:       number
  costo:        number
  kilometraje:  number | null
  /** La factura de la gasolinera que la cobra. `null` = sin facturar todavía. */
  factura_id:   number | null
  factura_folio: string | null
}

export async function findConsumosDeGasolinera(
  gasolineraId: number,
): Promise<ConsumoGasolinera[]> {
  const pool = await getPool()
  const r = await pool.request()
    .input('gid', sql.Int, gasolineraId)
    .query(`
      SELECT r.id, CONVERT(char(10), r.fecha, 23) AS fecha,
             r.vehiculo_id,
             CONCAT(m.marca, ' ', m.nombre, ' — ', v.numero_serie) AS vehiculo,
             c.nombre AS conductor, vg.folio AS vale_folio,
             r.litros, r.costo, r.kilometraje,
             -- Qué factura cobra esta recarga, si alguna ya la reclamó. NULL =
             -- sigue sin facturar, y por eso es candidata de la próxima factura
             -- de esta gasolinera. Ver la migración 041.
             fg.id AS factura_id, fg.folio AS factura_folio
      FROM recargas_combustible r
      JOIN vehiculos   v  ON v.id = r.vehiculo_id
      JOIN modelos     m  ON m.id = v.modelo_id
      JOIN conductores c  ON c.id = r.conductor_id
      LEFT JOIN vales_gasolina vg ON vg.id = r.vale_id
      -- Con varios tickets la recarga puede estar en más de una factura: se
      -- enseñan todos los folios y el enlace lleva a la primera.
      OUTER APPLY (
        SELECT MIN(f.id) AS id,
               STRING_AGG(f.folio, ', ') WITHIN GROUP (ORDER BY f.folio) AS folio
        FROM (
          SELECT DISTINCT f.id, f.folio
          FROM facturas_gasolina_renglones fgr
          JOIN facturas_gasolina f ON f.id = fgr.factura_id
          WHERE fgr.recarga_id = r.id
        ) f
      ) fg
      WHERE r.gasolinera_id = @gid AND r.archivado_en IS NULL
      ORDER BY r.fecha DESC, r.id DESC`)
  // mssql devuelve DECIMAL como string cuando no cabe en un number seguro.
  return r.recordset.map((row) => ({
    ...row,
    litros: Number(row.litros),
    costo:  Number(row.costo),
  }))
}

// ─── Kilometraje contra las recargas de otras fechas ────────────────────────

export interface LecturaRecarga {
  id:          number
  fecha:       string
  /** Lo que marcaba el tablero ese día, como está en el ticket. */
  kilometraje: number
  /**
   * La misma lectura llevada a la escala del tablero de la fecha consultada:
   * contra ésta se compara lo capturado. Solo difiere de `kilometraje` si hubo
   * un reinicio de odómetro entre las dos fechas.
   */
  km_comparable: number
}

/**
 * Las lecturas que acotan a una recarga de `fecha`: la del día anterior más
 * cercano con lectura (la más alta, si ese día hubo varias) y la del día
 * posterior más cercano (la más baja). Solo la más cercana: con la más alta de
 * toda la historia, un dígito de más tecleado hace meses trababa todas las
 * recargas que siguieron. Las del mismo día no cuentan: no se sabe en qué orden
 * se cargó. Las de emergencia no llevan lectura.
 * `excluir`: al corregir una recarga, ella misma no se acota.
 */
export async function kmVecinos(
  vehiculoId: number, fecha: string, excluir?: number,
): Promise<{ anterior: LecturaRecarga | null; siguiente: LecturaRecarga | null }> {
  const pool = await getPool()
  // Lo que se capture para `fecha` está en la escala del tablero de ese día;
  // cada vecina se lleva a kilómetros de vida y se le restan los reinicios que
  // ya contaba `fecha` (ver `kmAbsoluto`).
  const comparable = `${kmAbsoluto('rc.kilometraje', 'CAST(rc.fecha AS date)', 'rc.vehiculo_id')} - @reinicios`
  const r = await pool.request()
    .input('vehiculo', sql.Int,  vehiculoId)
    .input('fecha',    sql.Date, fecha)
    .input('excluir',  sql.Int,  excluir ?? null)
    .query(`
      DECLARE @reinicios DECIMAL(12, 1) = COALESCE((
        SELECT SUM(km_al_reiniciar) FROM odometro_reinicios
        WHERE vehiculo_id = @vehiculo AND fecha <= @fecha), 0);

      SELECT TOP 1 rc.id, CONVERT(char(10), rc.fecha, 23) AS fecha, rc.kilometraje,
             ${comparable} AS km_comparable
      FROM recargas_combustible rc
      WHERE rc.vehiculo_id = @vehiculo AND rc.kilometraje > 0 AND rc.archivado_en IS NULL
        AND CAST(rc.fecha AS date) < @fecha AND (@excluir IS NULL OR rc.id <> @excluir)
      ORDER BY CAST(rc.fecha AS date) DESC, rc.kilometraje DESC;

      SELECT TOP 1 rc.id, CONVERT(char(10), rc.fecha, 23) AS fecha, rc.kilometraje,
             ${comparable} AS km_comparable
      FROM recargas_combustible rc
      WHERE rc.vehiculo_id = @vehiculo AND rc.kilometraje > 0 AND rc.archivado_en IS NULL
        AND CAST(rc.fecha AS date) > @fecha AND (@excluir IS NULL OR rc.id <> @excluir)
      ORDER BY CAST(rc.fecha AS date) ASC, rc.kilometraje ASC;
    `)
  type Fila = { id: number; fecha: string; kilometraje: number; km_comparable: number }
  const sets = r.recordsets as unknown as Fila[][]
  const lectura = (row?: Fila): LecturaRecarga | null =>
    row ? {
      id: row.id, fecha: row.fecha,
      kilometraje: Number(row.kilometraje), km_comparable: Number(row.km_comparable),
    } : null
  return { anterior: lectura(sets[0]?.[0]), siguiente: lectura(sets[1]?.[0]) }
}

// ─── Archivar y restaurar (migración 081) ───────────────────────────────────

export type ResultadoArchivar =
  | { estado: 'archivada' }
  | { estado: 'no_existe' }
  | { estado: 'ya_archivada' }
  /** Cuadrada en una factura: soltarla descuadraría lo que la gasolinera cobró. */
  | { estado: 'en_factura'; folios: string }

/**
 * Bajo candado de la recarga: entre revisar que ninguna factura la cobra y
 * archivarla, nadie puede casarla. Las consultas de casar ya no ven las
 * archivadas, así que después tampoco.
 */
export async function archivar(id: number, motivo: string): Promise<ResultadoArchivar> {
  return enTransaccion(async (tx) => {
    const r = await tx.request()
      .input('id', sql.Int, id)
      .query(`
        SELECT r.archivado_en,
               (SELECT STRING_AGG(f.folio, ', ')
                  FROM (SELECT DISTINCT f.folio
                          FROM facturas_gasolina_renglones fr
                          JOIN facturas_gasolina f ON f.id = fr.factura_id
                         WHERE fr.recarga_id = r.id) f) AS folios
        FROM recargas_combustible r WITH (UPDLOCK, HOLDLOCK)
        WHERE r.id = @id`)
    const fila = r.recordset[0]
    if (!fila) return { estado: 'no_existe' } as const
    if (fila.archivado_en != null) return { estado: 'ya_archivada' } as const
    if (fila.folios != null) return { estado: 'en_factura', folios: fila.folios as string } as const
    await tx.request()
      .input('id',     sql.Int, id)
      .input('motivo', sql.NVarChar(200), motivo)
      .query(`UPDATE recargas_combustible
              SET archivado_en = SYSDATETIME(), archivado_motivo = @motivo
              WHERE id = @id`)
    return { estado: 'archivada' } as const
  })
}

export type ResultadoRestaurar =
  | { estado: 'restaurada' }
  | { estado: 'no_existe' }
  | { estado: 'no_archivada' }
  /** Su vale ya lo gasta otra recarga: volverían a ser dos. */
  | { estado: 'vale_usado'; folio: string; recarga_id: number }
  | { estado: 'vale_cancelado'; folio: string }

export async function restaurar(id: number): Promise<ResultadoRestaurar> {
  return enTransaccion(async (tx) => {
    const r = await tx.request()
      .input('id', sql.Int, id)
      .query(`
        SELECT r.archivado_en, r.vale_id, vg.folio, vg.archivado_en AS vale_archivado,
               otra.id AS otra_id
        FROM recargas_combustible r WITH (UPDLOCK, HOLDLOCK)
        LEFT JOIN vales_gasolina vg ON vg.id = r.vale_id
        OUTER APPLY (
          SELECT TOP 1 o.id FROM recargas_combustible o WITH (UPDLOCK, HOLDLOCK)
          WHERE o.vale_id = r.vale_id AND o.id <> r.id AND o.archivado_en IS NULL
        ) otra
        WHERE r.id = @id`)
    const fila = r.recordset[0]
    if (!fila) return { estado: 'no_existe' } as const
    if (fila.archivado_en == null) return { estado: 'no_archivada' } as const
    if (fila.otra_id != null) {
      return { estado: 'vale_usado', folio: fila.folio as string, recarga_id: fila.otra_id as number } as const
    }
    if (fila.vale_archivado != null) return { estado: 'vale_cancelado', folio: fila.folio as string } as const
    await tx.request()
      .input('id', sql.Int, id)
      .query(`UPDATE recargas_combustible SET archivado_en = NULL, archivado_motivo = NULL WHERE id = @id`)
    return { estado: 'restaurada' } as const
  })
}
