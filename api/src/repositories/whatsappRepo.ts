import * as sql from 'mssql'
import { getPool } from '../shared/db'

// Mensajes del bot de WhatsApp de choferes (migración 086). Coordinan, en la
// base y no en memoria, que una tanda de fotos se conteste con un solo mensaje
// aunque cada foto caiga en una instancia distinta de la API.

/** Minutos tras los que una foto sin terminar se da por perdida: su instancia murió. */
const MINUTOS_PERDIDA = 2

/**
 * Qué hacer con un mensaje que llega:
 *   - nuevo: atenderlo.
 *   - retomar: es una foto que se quedó a medias (la función se cortó); se lee
 *     otra vez.
 *   - sin_contestar: la foto ya se leyó, pero no se alcanzó a contestar.
 *   - en_proceso: otra llamada la está leyendo; todavía no se sabe si acabará.
 *   - atendido: nada.
 */
export interface Llegada { id: number; estado: 'nuevo' | 'retomar' | 'sin_contestar' | 'en_proceso' | 'atendido' }

/**
 * Anota un mensaje al llegar. Meta reintenta los avisos: el mismo mensaje no se
 * atiende dos veces, pero una foto que quedó a medias sí se retoma. El UPDATE
 * es atómico: de dos reintentos a la vez, solo uno la toma.
 */
export async function anotarLlegada(mensajeId: string, telefono: string, tipo: string): Promise<Llegada> {
  const pool = await getPool()
  try {
    const r = await pool.request()
      .input('mid',  sql.NVarChar(200), mensajeId)
      .input('tel',  sql.Char(10), telefono)
      .input('tipo', sql.NVarChar(20), tipo)
      .query(`INSERT INTO whatsapp_mensajes (mensaje_id, telefono, tipo)
              OUTPUT INSERTED.id VALUES (@mid, @tel, @tipo)`)
    return { id: r.recordset[0].id as number, estado: 'nuevo' }
  } catch (err) {
    // 2627: llave única repetida. El mensaje ya llegó antes.
    if ((err as { number?: number }).number !== 2627) throw err
  }
  const tomada = await pool.request()
    .input('mid', sql.NVarChar(200), mensajeId)
    .input('min', sql.Int, MINUTOS_PERDIDA)
    .query(`UPDATE whatsapp_mensajes SET recibido_en = SYSUTCDATETIME()
            OUTPUT INSERTED.id
            WHERE mensaje_id = @mid AND tipo = 'foto' AND terminado_en IS NULL
              AND recibido_en < DATEADD(minute, -@min, SYSUTCDATETIME())`)
  if (tomada.recordset.length) return { id: tomada.recordset[0].id as number, estado: 'retomar' }
  const m = (await pool.request()
    .input('mid', sql.NVarChar(200), mensajeId)
    .query('SELECT id, tipo, terminado_en, respondido_en FROM whatsapp_mensajes WHERE mensaje_id = @mid')).recordset[0]
  const estado = m.tipo !== 'foto' || m.respondido_en ? 'atendido' : m.terminado_en ? 'sin_contestar' : 'en_proceso'
  return { id: m.id as number, estado }
}

/** Marca el mensaje como procesado, con lo que dejó. */
export async function anotarFin(id: number, capturaId: number | null, nota: string | null): Promise<void> {
  const pool = await getPool()
  await pool.request()
    .input('id',      sql.Int, id)
    .input('captura', sql.Int, capturaId)
    .input('nota',    sql.NVarChar(400), nota?.slice(0, 400) ?? null)
    .query(`UPDATE whatsapp_mensajes
            SET terminado_en = SYSUTCDATETIME(), captura_id = @captura, nota = @nota
            WHERE id = @id`)
}

/**
 * Reclama la tanda de fotos de un teléfono para contestarla, si ya está quieta:
 * ninguna foto suya en proceso, ni terminada hace menos de `quietoMs`. Es un
 * solo UPDATE: si dos instancias lo intentan a la vez, solo una se lleva las
 * fotos y la otra no recibe nada. Las que llevan más de MINUTOS_PERDIDA en proceso
 * se dan por perdidas (una instancia que murió) y no detienen a las demás.
 *
 * Los `minutosAtras` se cuentan desde que llegó `idMensaje`, no desde ahora: si
 * Meta tardó en reintentar, su tanda se contesta igual.
 *
 * Devuelve lo que dejaron las fotos reclamadas; vacío si no le tocó contestar.
 */
export async function reclamarTanda(
  telefono: string, quietoMs: number, idMensaje: number, minutosAtras = 30,
): Promise<{ captura_id: number | null; nota: string | null; recibido_en: Date }[]> {
  const pool = await getPool()
  const r = await pool.request()
    .input('tel',    sql.Char(10), telefono)
    .input('quieto', sql.Int, quietoMs)
    .input('perdida', sql.Int, MINUTOS_PERDIDA)
    .input('id',      sql.Int, idMensaje)
    .input('atras',   sql.Int, minutosAtras)
    .query(`
      UPDATE w SET respondido_en = SYSUTCDATETIME()
      OUTPUT INSERTED.captura_id, INSERTED.nota, INSERTED.recibido_en
      FROM whatsapp_mensajes w
      WHERE w.telefono = @tel AND w.tipo = 'foto' AND w.respondido_en IS NULL
        AND w.terminado_en IS NOT NULL
        AND w.recibido_en >= (SELECT DATEADD(minute, -@atras, y.recibido_en)
                              FROM whatsapp_mensajes y WHERE y.id = @id)
        AND NOT EXISTS (
          SELECT 1 FROM whatsapp_mensajes o
          WHERE o.telefono = @tel AND o.tipo = 'foto' AND o.respondido_en IS NULL
            AND o.recibido_en >= DATEADD(minute, -@perdida, SYSUTCDATETIME())
            AND (o.terminado_en IS NULL
                 OR o.terminado_en > DATEADD(millisecond, -@quieto, SYSUTCDATETIME())))`)
  // En el orden en que llegaron: "la segunda foto" es la segunda que mandó.
  return r.recordset.sort((a, b) => new Date(a.recibido_en).getTime() - new Date(b.recibido_en).getTime())
}

/**
 * Los teléfonos con una tanda abierta: fotos leyéndose o sin contestar. Sus
 * capturas están a medias y no deben juntarse con nada hasta que se cierre.
 * A los 3 minutos se da por perdida, para no dejarlas esperando siempre.
 */
export async function telefonosConTandaAbierta(): Promise<Set<string>> {
  const pool = await getPool()
  const r = await pool.request().query(`
    SELECT DISTINCT telefono FROM whatsapp_mensajes
    WHERE tipo = 'foto' AND respondido_en IS NULL
      AND recibido_en >= DATEADD(minute, -3, SYSUTCDATETIME())`)
  return new Set(r.recordset.map((f) => f.telefono as string))
}

/**
 * Guarda lo que el chofer escribió al pie de una foto, hasta cerrar su tanda.
 * El id sale del de la foto: un reintento no lo guarda dos veces.
 */
export async function anotarPie(mensajeId: string, telefono: string, texto: string): Promise<void> {
  const pool = await getPool()
  await pool.request()
    .input('mid',  sql.NVarChar(200), `pie:${mensajeId}`.slice(0, 200))
    .input('tel',  sql.Char(10), telefono)
    .input('nota', sql.NVarChar(400), texto.slice(0, 400))
    .query(`INSERT INTO whatsapp_mensajes (mensaje_id, telefono, tipo, nota, terminado_en)
            SELECT @mid, @tel, 'pie', @nota, SYSUTCDATETIME()
            WHERE NOT EXISTS (SELECT 1 FROM whatsapp_mensajes WHERE mensaje_id = @mid)`)
}

/** Los pies de foto de la tanda que se acaba de reclamar, en orden. Cada uno se toma una sola vez. */
export async function tomarPies(telefono: string, idMensaje: number, minutosAtras = 30): Promise<string[]> {
  const pool = await getPool()
  const r = await pool.request()
    .input('tel',   sql.Char(10), telefono)
    .input('id',    sql.Int, idMensaje)
    .input('atras', sql.Int, minutosAtras)
    .query(`UPDATE w SET respondido_en = SYSUTCDATETIME()
            OUTPUT INSERTED.id, INSERTED.nota
            FROM whatsapp_mensajes w
            WHERE w.telefono = @tel AND w.tipo = 'pie' AND w.respondido_en IS NULL
              AND w.recibido_en >= (SELECT DATEADD(minute, -@atras, y.recibido_en)
                                    FROM whatsapp_mensajes y WHERE y.id = @id)`)
  return r.recordset.sort((a, b) => a.id - b.id).map((f) => f.nota as string)
}

/**
 * Las capturas que llegaron en la misma tanda que esta, ella incluida. Una
 * tanda se reclama con un solo UPDATE, así que todas sus fotos comparten el
 * mismo `respondido_en`.
 */
export async function capturasDeSuTanda(telefono: string, capturaId: number): Promise<number[]> {
  const pool = await getPool()
  const r = await pool.request()
    .input('tel', sql.Char(10), telefono)
    .input('captura', sql.Int, capturaId)
    .query(`SELECT DISTINCT o.captura_id
            FROM whatsapp_mensajes m
            JOIN whatsapp_mensajes o ON o.telefono = m.telefono AND o.respondido_en = m.respondido_en
            WHERE m.telefono = @tel AND m.tipo = 'foto' AND m.captura_id = @captura
              AND o.tipo = 'foto' AND o.captura_id IS NOT NULL`)
  return r.recordset.map((f) => f.captura_id as number)
}

/**
 * El bot le preguntó el km de un tablero que no pudo leer: mientras la
 * pregunta esté en pie, un número solo es ese km. En la base y no en memoria:
 * la respuesta del chofer casi nunca cae en la instancia que preguntó.
 */
export async function anotarPreguntaKm(telefono: string): Promise<void> {
  const pool = await getPool()
  await pool.request()
    .input('mid', sql.NVarChar(200), `pregunta_km:${telefono}:${Date.now()}:${Math.random().toString(36).slice(2)}`)
    .input('tel', sql.Char(10), telefono)
    .query(`INSERT INTO whatsapp_mensajes (mensaje_id, telefono, tipo, terminado_en)
            VALUES (@mid, @tel, 'pregunta_km', SYSUTCDATETIME())`)
}

/**
 * ¿Hay una pregunta de km en pie (de los últimos `minutos`)? Si sí, la da por
 * contestada en el mismo UPDATE: dos mensajes a la vez no la usan los dos.
 */
export async function tomarPreguntaKm(telefono: string, minutos: number): Promise<boolean> {
  const pool = await getPool()
  const r = await pool.request()
    .input('tel', sql.Char(10), telefono)
    .input('min', sql.Int, minutos)
    .query(`UPDATE whatsapp_mensajes SET respondido_en = SYSUTCDATETIME()
            OUTPUT INSERTED.id
            WHERE telefono = @tel AND tipo = 'pregunta_km' AND respondido_en IS NULL
              AND recibido_en >= DATEADD(minute, -@min, SYSUTCDATETIME())`)
  return r.recordset.length > 0
}

/**
 * ¿Le toca la ayuda a este teléfono? Sí, si no se le mandó en los últimos
 * `minutos`; y si le toca, queda anotada en el mismo paso. Los bloqueos hacen
 * que dos mensajes a la vez ("Todo bien" y "Gracias", cada uno en su
 * instancia) no se lleven los dos el turno.
 */
export async function tomarTurnoAyuda(telefono: string, minutos: number): Promise<boolean> {
  const pool = await getPool()
  const r = await pool.request()
    .input('mid', sql.NVarChar(200), `ayuda:${telefono}:${Date.now()}:${Math.random().toString(36).slice(2)}`)
    .input('tel', sql.Char(10), telefono)
    .input('min', sql.Int, minutos)
    .query(`INSERT INTO whatsapp_mensajes (mensaje_id, telefono, tipo, terminado_en, respondido_en)
            SELECT @mid, @tel, 'ayuda', SYSUTCDATETIME(), SYSUTCDATETIME()
            WHERE NOT EXISTS (
              SELECT 1 FROM whatsapp_mensajes WITH (UPDLOCK, HOLDLOCK)
              WHERE telefono = @tel AND tipo = 'ayuda'
                AND recibido_en >= DATEADD(minute, -@min, SYSUTCDATETIME()))`)
  return r.rowsAffected[0] > 0
}

/** ¿Llegó alguna foto de este teléfono desde `desde`? (avisos "no soportados" de un álbum) */
export async function llegoFotoDesde(telefono: string, desde: Date): Promise<boolean> {
  const pool = await getPool()
  const r = await pool.request()
    .input('tel',   sql.Char(10), telefono)
    .input('desde', sql.DateTime2(3), desde)
    .query(`SELECT TOP 1 1 AS si FROM whatsapp_mensajes
            WHERE telefono = @tel AND tipo = 'foto' AND recibido_en >= @desde`)
  return r.recordset.length > 0
}

/**
 * Anota un evento del bot para el diagnóstico (un error, un envío fallido, quién
 * contestó una tanda). En la base y no en memoria: la página de diagnóstico la
 * atiende una instancia y los mensajes otra. Usa la misma tabla con tipo
 * "log:…" y un id propio. Nunca falla: si no se puede anotar, se pierde el dato.
 */
export async function anotarEvento(tipo: string, detalle: string, lanzar = false): Promise<void> {
  try {
    const pool = await getPool()
    await pool.request()
      .input('mid',  sql.NVarChar(200), `log:${Date.now()}:${Math.random().toString(36).slice(2)}`)
      .input('tipo', sql.NVarChar(20), `log:${tipo}`.slice(0, 20))
      .input('nota', sql.NVarChar(400), detalle.slice(0, 400))
      .query(`INSERT INTO whatsapp_mensajes (mensaje_id, telefono, tipo, nota, terminado_en, respondido_en)
              VALUES (@mid, '0000000000', @tipo, @nota, SYSUTCDATETIME(), SYSUTCDATETIME())`)
  } catch (err) {
    // El diagnóstico no debe tumbar al bot; la prueba del diagnóstico sí quiere el error.
    console.error('[whatsapp] no se pudo anotar el evento', err)
    if (lanzar) throw err
  }
}

/** El último teléfono que le escribió al bot, para la prueba de envío del diagnóstico. */
export async function ultimoTelefono(): Promise<string | null> {
  const pool = await getPool()
  const r = await pool.request()
    .query(`SELECT TOP 1 telefono FROM whatsapp_mensajes WHERE tipo NOT LIKE 'log:%' ORDER BY id DESC`)
  return r.recordset[0]?.telefono ?? null
}

/** Lo último que pasó, para la página de diagnóstico. */
export async function ultimos(n = 40) {
  const pool = await getPool()
  const r = await pool.request()
    .input('n', sql.Int, n)
    .query(`SELECT TOP (@n) id, tipo,
                   CASE WHEN tipo LIKE 'log:%' THEN NULL ELSE CONCAT('…', RIGHT(telefono, 4)) END AS telefono,
                   recibido_en, terminado_en, respondido_en, captura_id, nota
            FROM whatsapp_mensajes ORDER BY id DESC`)
  return r.recordset
}
