import { app, HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions'
import * as wa from '../services/whatsappService'
import { requireRole } from '../shared/auth'
import { handleError } from '../shared/errors'

/**
 * Webhook del bot de WhatsApp de choferes. ES LA ÚNICA RUTA DE LA API SIN
 * SESIÓN: quien la llama es Meta, no una persona. Por eso
 * `staticwebapp.config.json` la abre a `anonymous`, y lo que la protege es la
 * firma de cada aviso (`wa.firmaValida`), hecha con la clave secreta de la app.
 *
 * GET:  el alta del webhook en Meta (pregunta con hub.challenge).
 * POST: los mensajes. Se contesta 503 solo si alguno no quedó asegurado (la
 *       base no respondió, o su foto sigue a medias), para que Meta lo mande
 *       otra vez. Con cualquier otro error, 200: reintentar daría lo mismo.
 */
app.http('whatsapp-webhook', {
  methods: ['GET', 'POST'],
  route: 'whatsapp/webhook',
  authLevel: 'anonymous',
  handler: async (req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> => {
    if (req.method === 'GET') {
      const reto = wa.verificarSuscripcion(
        req.query.get('hub.mode'), req.query.get('hub.verify_token'), req.query.get('hub.challenge'))
      return reto ? { status: 200, body: reto } : { status: 403 }
    }

    // La firma se calcula sobre el cuerpo tal cual llegó: hay que leerlo
    // crudo antes de convertirlo.
    const cuerpo = await req.text()
    if (!wa.firmaValida(cuerpo, req.headers.get('x-hub-signature-256'))) {
      ctx.warn('[whatsapp] aviso con firma inválida')
      wa.anotar('firma_invalida', req.headers.get('x-hub-signature-256')
        ? 'Llegó un aviso con firma que no coincide: revisa WHATSAPP_APP_SECRET'
        : 'Llegó un aviso sin firma (no viene de Meta)')
      return { status: 401 }
    }
    try {
      if (!await wa.procesarAviso(JSON.parse(cuerpo))) {
        ctx.warn('[whatsapp] aviso sin asegurar: se pide reintento')
        return { status: 503 }
      }
    } catch (err) {
      ctx.error('[whatsapp] aviso', err)
    }
    return { status: 200 }
  },
})

/**
 * Diagnóstico del bot, solo admin (requireRole). No va bajo /api/admin: el
 * host de Azure Functions reserva el prefijo "admin" para sus rutas internas.
 * La regla anónima de `staticwebapp.config.json` es solo la ruta exacta del
 * webhook, así que esta sigue pidiendo sesión. Dice qué variables faltan, si
 * el token y el número sirven, y qué pasó con los últimos avisos. No muestra
 * secretos.
 */
app.http('whatsapp-diagnostico', {
  methods: ['GET'],
  route: 'whatsapp/diagnostico',
  authLevel: 'anonymous',
  handler: async (req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> => {
    try {
      requireRole(req, 'admin')
      return { status: 200, jsonBody: await wa.diagnostico(req.query.get('probar_envio') === '1') }
    } catch (err) { return handleError(err, ctx) }
  },
})
