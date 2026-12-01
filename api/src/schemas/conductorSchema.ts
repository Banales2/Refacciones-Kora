import { z } from 'zod'
import { CODIGO, TEXTO_SIMPLE } from './common'
import { telefonoMx } from '../shared/telefono'

// El formulario manda "" cuando el campo se deja en blanco; en la BD eso es un
// null, no una cadena vacía (que además no pasaría las allowlists).
const vacioANull = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? null : v)

// Base desde donde opera el conductor. Etiqueta corta, no un domicilio.
const ubicacion = z.preprocess(
  vacioANull,
  z.string().trim()
    .max(20, 'Máximo 20 caracteres')
    .regex(TEXTO_SIMPLE, 'Solo letras, números, espacios y guiones')
    .nullable()
    .optional()
)

// Número de licencia: código alfanumérico, por eso pasa por la allowlist de
// códigos (mayúsculas, números y guiones).
const licenciaNumero = z.preprocess(
  vacioANull,
  z.string().trim()
    .max(30, 'Máximo 30 caracteres')
    .regex(CODIGO, 'Solo mayúsculas, números y guiones')
    .nullable()
    .optional()
)

// Vigencia: se captura como texto porque no siempre viene como fecha.
const licenciaVigencia = z.preprocess(
  vacioANull,
  z.string().trim()
    .max(30, 'Máximo 30 caracteres')
    .regex(TEXTO_SIMPLE, 'Solo letras, números, espacios y guiones')
    .nullable()
    .optional()
)

// El WhatsApp del chofer: con él lo reconoce el bot. Se acepta como lo
// teclean ("33 1234 5678", "+52 ...") y se guarda en sus 10 dígitos; ver
// `shared/telefono.ts`. Vacío lo borra.
const telefono = z.preprocess(
  vacioANull,
  z.string()
    .refine((v) => telefonoMx(v) !== null, 'Teléfono de 10 dígitos (con lada)')
    .transform((v) => telefonoMx(v)!)
    .nullable()
    .optional()
)

// Número de expediente de la licencia federal: folio de la dependencia, mismo
// trato que el número de licencia.
const licenciaExpediente = licenciaNumero

export const ConductorCreateSchema = z.object({
  nombre: z.string().trim().min(1, 'Nombre requerido').max(100, 'Máximo 100 caracteres'),
  ubicacion,
  telefono,
  licencia_estatal_numero:   licenciaNumero,
  licencia_estatal_vigencia: licenciaVigencia,
  licencia_federal_numero:     licenciaNumero,
  licencia_federal_expediente: licenciaExpediente,
  licencia_federal_vigencia:   licenciaVigencia,
  licencia_federal_expediente_vigencia: licenciaVigencia,
})

export const ConductorUpdateSchema = z.object({
  nombre: z.string().trim().min(1).max(100, 'Máximo 100 caracteres').optional(),
  ubicacion,
  telefono,
  licencia_estatal_numero:   licenciaNumero,
  licencia_estatal_vigencia: licenciaVigencia,
  licencia_federal_numero:     licenciaNumero,
  licencia_federal_expediente: licenciaExpediente,
  licencia_federal_vigencia:   licenciaVigencia,
  licencia_federal_expediente_vigencia: licenciaVigencia,
})

export type ConductorCreate = z.infer<typeof ConductorCreateSchema>
export type ConductorUpdate = z.infer<typeof ConductorUpdateSchema>
