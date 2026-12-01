import { app, HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions'
import { z } from 'zod'
import { requireRole } from '../shared/auth'
import { handleError } from '../shared/errors'
import { leerTicket, MEDIA_TYPES } from '../services/lecturaTicketService'

/**
 * Lee la foto de un ticket de la bomba y devuelve sus datos para llenar el
 * formulario de la recarga. No guarda nada ni la foto: la recarga se sigue
 * dando de alta por `recarga-create`, con sus validaciones.
 *
 * Mismos roles que registrar una recarga.
 */
// ~4.5 MB de imagen. La pantalla la reduce antes de mandarla (unos 300 KB); el
// tope ataja a quien la mande completa desde otro lado.
const BASE64_MAX = 6_000_000

const Schema = z.object({
  imagen: z.string().min(100, 'Imagen vacía').max(BASE64_MAX, 'La imagen es demasiado grande')
    .regex(/^[A-Za-z0-9+/=]+$/, 'Imagen inválida'),
  media_type: z.enum(MEDIA_TYPES, { message: 'Formato de imagen no admitido' }),
})

export async function recargaLeerTicket(
  request: HttpRequest, context: InvocationContext,
): Promise<HttpResponseInit> {
  try {
    requireRole(request, 'admin', 'editor', 'practicante', 'responsable')
    const data = Schema.parse(await request.json())
    return { status: 200, jsonBody: { data: await leerTicket(data.imagen, data.media_type) } }
  } catch (err) {
    return handleError(err, context)
  }
}

app.http('recarga-leer-ticket', {
  methods: ['POST'],
  route: 'recargas/leer-ticket',
  authLevel: 'anonymous',
  handler: recargaLeerTicket,
})
