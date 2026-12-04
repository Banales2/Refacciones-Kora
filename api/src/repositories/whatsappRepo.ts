import * as sql from 'mssql'
import { getPool } from '../shared/db'

// Mensajes del bot de WhatsApp de choferes (migración 086). Coordinan, en la
// base y no en memoria, que una tanda de fotos se conteste con un solo mensaje
// aunque cada foto caiga en una instancia distinta de la API.

/**
 * Anota un mensaje al llegar. Devuelve su id, o null si ya se había anotado:
 * Meta reintenta los avisos, y el mismo mensaje no se atiende dos veces.
 */
export async function anotarLlegada(mensajeId: string, telefono: string, tipo: string): Promise<number | null> {
  const pool = await getPool()
  try {
    const r = await pool.request()
      .input('mid',  sql.NVarChar(200), mensajeId)
      .input('tel',  sql.Char(10), telefono)
      .input('tipo', sql.NVarChar(20), tipo)
      .query(`INSERT INTO whatsapp_mensajes (mensaje_id, telefono, tipo)
              OUTPUT INSERTED.id VALUES (@mid, @tel, @tipo)`)
    return r.recordset[0].id as number
  } catch (err) {
    // 2627: llave única repetida. El mensaje ya llegó antes.
    if ((err as { number?: number }).number === 2627) return null
    throw err
  }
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
 * fotos y la otra no recibe nada. Las que llevan más de 2 minutos en proceso
 * se dan por perdidas (una instancia que murió) y no detienen a las demás.
 *
 * Devuelve lo que dejaron las fotos reclamadas; vacío si no le tocó contestar.
 */
export async function reclamarTanda(
  telefono: string, quietoMs: number,
): Promise<{ captura_id: number | null; nota: string | null; recibido_en: Date }[]> {
  const pool = await getPool()
  const r = await pool.request()
    .input('tel',    sql.Char(10), telefono)
    .input('quieto', sql.Int, quietoMs)
    .query(`
      UPDATE w SET respondido_en = SYSUTCDATETIME()
      OUTPUT INSERTED.captura_id, INSERTED.nota, INSERTED.recibido_en
      FROM whatsapp_mensajes w
      WHERE w.telefono = @tel AND w.tipo = 'foto' AND w.respondido_en IS NULL
        AND w.terminado_en IS NOT NULL
        AND w.recibido_en >= DATEADD(minute, -30, SYSUTCDATETIME())
        AND NOT EXISTS (
          SELECT 1 FROM whatsapp_mensajes o
          WHERE o.telefono = @tel AND o.tipo = 'foto' AND o.respondido_en IS NULL
            AND o.recibido_en >= DATEADD(minute, -2, SYSUTCDATETIME())
            AND (o.terminado_en IS NULL
                 OR o.terminado_en > DATEADD(millisecond, -@quieto, SYSUTCDATETIME())))`)
  // En el orden en que llegaron: "la segunda foto" es la segunda que mandó.
  return r.recordset.sort((a, b) => new Date(a.recibido_en).getTime() - new Date(b.recibido_en).getTime())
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
