import { app, HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions'
import * as wa from '../services/whatsappService'

/**
 * Webhook del bot de WhatsApp de choferes. ES LA ÚNICA RUTA DE LA API SIN
 * SESIÓN: quien la llama es Meta, no una persona. Por eso
 * `staticwebapp.config.json` la abre a `anonymous`, y lo que la protege es la
 * firma de cada aviso (`wa.firmaValida`), hecha con la clave secreta de la app.
 *
 * GET:  el alta del webhook en Meta (pregunta con hub.challenge).
 * POST: los mensajes. Se contesta 200 aunque algo falle al atenderlos: con un
 *       error, Meta reintentaría el mismo aviso una y otra vez.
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
      return { status: 401 }
    }
    try {
      await wa.procesarAviso(JSON.parse(cuerpo))
    } catch (err) {
      ctx.error('[whatsapp] aviso', err)
    }
    return { status: 200 }
  },
})
