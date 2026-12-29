import { app, HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions'
import { z } from 'zod'
import { requireRole } from '../shared/auth'
import { handleError } from '../shared/errors'
import { alcanceDe, exigirVehiculo, sucursalAsignada } from '../shared/alcance'
import { audit, getClientIp } from '../shared/audit'
import { capturar } from '../shared/snapshot'
import { RecargaCreateSchema, fecha as fechaSchema, litros as litrosSchema, costo as costoSchema } from '../schemas/recargaSchema'
import { lecturaKm, TEXTO_LIBRE } from '../schemas/common'
import { MEDIA_TYPES } from '../services/lecturaTicketService'
import * as service from '../services/capturasService'

/**
 * Bandeja de capturas de recarga: fotos de ticket o vale que esperan a ser
 * recarga. Ver `capturasService` y la migración 083.
 *
 * Suben fotos los mismos que registran recargas. Corrigen, descartan y
 * aprueban el editor, el responsable y el admin: el practicante captura pero
 * no aprueba.
 */
const SUBEN    = ['admin', 'editor', 'practicante', 'responsable'] as const
const APRUEBAN = ['admin', 'editor', 'responsable'] as const

const BASE64_MAX = 6_000_000
const FotoSchema = z.object({
  imagen: z.string().min(100, 'Imagen vacía').max(BASE64_MAX, 'La imagen es demasiado grande')
    .regex(/^[A-Za-z0-9+/=]+$/, 'Imagen inválida'),
  media_type: z.enum(MEDIA_TYPES, { message: 'Formato de imagen no admitido' }),
})

function idDe(req: HttpRequest): number | null {
  const id = parseInt(req.params.id, 10)
  return isNaN(id) ? null : id
}

// ── Subir una foto ──────────────────────────────────────────────────────────
app.http('capturas-create', {
  methods: ['POST'], route: 'capturas', authLevel: 'anonymous',
  handler: async (req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> => {
    try {
      const user = requireRole(req, ...SUBEN)
      const data = FotoSchema.parse(await req.json())
      const captura = await service.crearDesdeFoto(data.imagen, data.media_type, {
        creadoPor: user.userDetails,
        sucursalId: await sucursalAsignada(user),
      })
      return { status: 201, jsonBody: { data: captura } }
    } catch (err) { return handleError(err, ctx) }
  },
})

// ── Las pendientes ──────────────────────────────────────────────────────────
app.http('capturas-list', {
  methods: ['GET'], route: 'capturas', authLevel: 'anonymous',
  handler: async (req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> => {
    try {
      const user = requireRole(req, ...SUBEN)
      return { status: 200, jsonBody: { data: await service.pendientes(await alcanceDe(user)) } }
    } catch (err) { return handleError(err, ctx) }
  },
})

// ── La foto de una captura ─────────────────────────────────────────────────
app.http('capturas-foto', {
  methods: ['GET'], route: 'capturas/{id}/foto', authLevel: 'anonymous',
  handler: async (req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> => {
    try {
      const user = requireRole(req, ...SUBEN)
      const id = idDe(req)
      if (id == null) return { status: 400, jsonBody: { error: 'ID inválido' } }
      const f = await service.foto(id, await alcanceDe(user))
      return {
        status: 200, body: f.foto,
        // Privada: es la foto de un ticket, no se cachea en ningún intermedio.
        headers: { 'Content-Type': f.tipo, 'Cache-Control': 'private, max-age=3600' },
      }
    } catch (err) { return handleError(err, ctx) }
  },
})

// ── Corregir lo leído ───────────────────────────────────────────────────────
// Todo opcional: solo viaja lo que cambia. null borra el dato leído.
const CorreccionSchema = z.object({
  litros:      litrosSchema.nullable().optional(),
  importe:     costoSchema.nullable().optional(),
  kilometraje: lecturaKm().nullable().optional(),
  despacho:    z.string().trim().max(30).regex(/^[A-Za-z0-9-]*$/, 'Solo letras, números y guiones').nullable().optional(),
  fecha:       fechaSchema.nullable().optional(),
  hora:        z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Formato HH:MM').nullable().optional(),
  producto:    z.enum(['Diesel', 'Magna', 'Premium']).nullable().optional(),
  vale_folio:  z.string().trim().toUpperCase().max(30).regex(/^[A-Z0-9-]*$/, 'Solo letras, números y guiones')
    .transform((v) => v || null).nullable().optional(),
  conductor_id: z.coerce.number().int().positive().nullable().optional(),
  vehiculo_id: z.coerce.number().int().positive().nullable().optional(),
  nota:        z.string().trim().max(300).regex(TEXTO_LIBRE, 'Contiene caracteres no permitidos').nullable().optional(),
}).strict()

app.http('capturas-corregir', {
  methods: ['POST'], route: 'capturas/{id}/correccion', authLevel: 'anonymous',
  handler: async (req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> => {
    try {
      const user = requireRole(req, ...APRUEBAN)
      const id = idDe(req)
      if (id == null) return { status: 400, jsonBody: { error: 'ID inválido' } }
      const cambios = CorreccionSchema.parse(await req.json())
      return { status: 200, jsonBody: { data: await service.corregir(id, cambios, await alcanceDe(user)) } }
    } catch (err) { return handleError(err, ctx) }
  },
})

// ── Descartar ───────────────────────────────────────────────────────────────
const DescartarSchema = z.object({
  motivo: z.string().trim().max(200).regex(TEXTO_LIBRE, 'Contiene caracteres no permitidos').nullish(),
})

app.http('capturas-descartar', {
  methods: ['POST'], route: 'capturas/{id}/descartar', authLevel: 'anonymous',
  handler: async (req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> => {
    try {
      const user = requireRole(req, ...APRUEBAN)
      const id = idDe(req)
      if (id == null) return { status: 400, jsonBody: { error: 'ID inválido' } }
      const { motivo } = DescartarSchema.parse(await req.json().catch(() => ({})))
      await service.descartar(id, motivo?.trim() || null, user.userDetails, await alcanceDe(user))
      return { status: 204 }
    } catch (err) { return handleError(err, ctx) }
  },
})

// ── Aprobar: las capturas de un vale se vuelven una recarga ────────────────
const AprobarSchema = z.object({
  captura_ids: z.array(z.coerce.number().int().positive()).min(1).max(10),
  vehiculo_id: z.coerce.number().int().positive(),
  recarga: RecargaCreateSchema,
  // La `corregida_en` de cada captura al abrir la revisión, por su id.
  corregidas: z.record(z.string().regex(/^\d+$/), z.string().max(40).nullable()).optional(),
})

app.http('capturas-aprobar', {
  methods: ['POST'], route: 'capturas/aprobar', authLevel: 'anonymous',
  handler: async (req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> => {
    try {
      const user = requireRole(req, ...APRUEBAN)
      const data = AprobarSchema.parse(await req.json())
      const alcance = await alcanceDe(user)
      await exigirVehiculo(data.vehiculo_id, alcance)
      // Si al revisar se cambió la unidad, el vale pasa a esa: va a la bitácora
      // como edición del vale, igual que en `recarga-create`.
      const valeAntes = data.recarga.corregir_vale ? await capturar('vales_gasolina', data.recarga.vale_id) : null
      const creada = await service.aprobar(
        data.captura_ids, data.vehiculo_id, data.recarga, user.userDetails, alcance, data.corregidas)
      await audit({
        user,
        accion: 'CREAR',
        tabla: 'recargas_combustible',
        registroId: creada.id,
        despues: await capturar('recargas_combustible', creada.id),
        detalles: {
          vehiculo_id: data.vehiculo_id, litros: creada.litros, costo: creada.costo,
          tickets: creada.tickets.length, desde_capturas: data.captura_ids,
        },
        ipAddress: getClientIp(req),
      })
      if (valeAntes) {
        const valeDespues = await capturar('vales_gasolina', data.recarga.vale_id)
        if (JSON.stringify(valeAntes) !== JSON.stringify(valeDespues)) {
          await audit({
            user,
            accion: 'EDITAR',
            tabla: 'vales_gasolina',
            registroId: data.recarga.vale_id,
            antes: valeAntes,
            despues: valeDespues,
            detalles: { por_recarga: creada.id },
            ipAddress: getClientIp(req),
          })
        }
      }
      return { status: 201, jsonBody: { data: creada } }
    } catch (err) { return handleError(err, ctx) }
  },
})
