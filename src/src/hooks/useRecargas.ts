// Recargas de combustible de un vehículo: cada una registra la gasolinera,
// el conductor, la fecha, los litros cargados y lo que costó.
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'
import type { Gasolina } from '../lib/combustible'

// Los trailers tienen varios tanques y la bomba imprime un ticket por tanque;
// la gasolinera los factura por separado. El vale sigue siendo uno.
export const TICKETS_MAX = 3

export interface TicketRecarga {
  id:     number
  litros: number
  costo:  number
  // Lo que imprime la bomba y la factura no trae (migración 082). El despacho
  // casa exacto con el renglón de la factura. Null en lo capturado antes.
  despacho: string | null
  hora:     string | null
}

export interface Recarga {
  id:            number
  vehiculo_id:   number
  // Null solo en las de emergencia.
  gasolinera_id: number | null
  conductor_id:  number
  // Null solo en las recargas anteriores a que el vale fuera obligatorio.
  vale_id:       number | null
  fecha:         string
  litros:        number
  costo:         number
  kilometraje:   number | null
  // La carga que el chofer hizo de su bolsa porque no le alcanzaba para ir por
  // el vale: sin gasolinera, sin vale y sin kilometraje. Solo la registra el admin.
  emergencia:    boolean
  // Diesel, Magna o Premium. Null = no se sabe: las de gasolina de antes de
  // que se preguntara, y las de gas.
  producto:      'Diesel' | Gasolina | null
  // El combustible de la unidad hoy: decide si el formulario pregunta.
  vehiculo_combustible: string | null
  gasolinera:    string | null
  ubicacion:     string | null
  conductor:     string
  // Folio impreso del vale. Null solo en las recargas que se quedaron sin vale.
  vale_folio:    string | null
  vale_fecha:    string | null
  // Quién la capturó; el practicante corrige solo las suyas. Null si no se sabe.
  capturado_por: string | null
  // Su nombre en `usuarios`; null si no tiene o no se sabe quién fue.
  capturado_por_nombre: string | null
  // La factura de gasolinera desde la que se registró porque el chofer no la
  // reportó. Null en las reportadas a tiempo.
  desde_factura_id:    number | null
  desde_factura_folio: string | null
  // De 1 a TICKETS_MAX. `litros` y `costo` de arriba son su suma.
  tickets:       TicketRecarga[]
  // Archivada: se capturó de más y ya no cuenta para nada. Los listados normales
  // no la traen; ver `useRecargasArchivadas`.
  archivado_en:     string | null
  archivado_motivo: string | null
}

export interface RecargaPayload {
  gasolinera_id: number
  conductor_id:  number
  vale_id:       number
  fecha:         string
  // `id` solo al editar uno que ya existía: si ya casó con una factura tiene
  // que conservarlo.
  // `despacho` y `hora` ausentes no se tocan al corregir; null los borra.
  tickets:       { id?: number; litros: number; costo: number; despacho?: string | null; hora?: string | null }[]
  kilometraje:   number
  // Solo en las unidades de gasolina; en las de Diesel lo pone la API.
  producto?:     Gasolina
  // Solo al registrar: el vale se emitió para otra unidad y se corrige a esta.
  corregir_vale?: boolean
}

export interface RecargaEmergenciaPayload {
  conductor_id: number
  fecha:        string
  litros:       number
  costo:        number
  producto?:    Gasolina
}

/** Renglón del listado de toda la flota: trae además el vehículo recargado. */
export interface RecargaConVehiculo extends Recarga {
  marca:  string
  modelo: string
  serie:  string
  placas: string | null
}

// Las recargas de todos los vehículos que alcanza a ver quien está conectado:
// al responsable la API le manda sólo las de su sucursal.
export function useRecargasTodas() {
  return useQuery({
    queryKey: ['recargas', 'todas'],
    queryFn: () => api.get<{ data: RecargaConVehiculo[] }>('/recargas'),
  })
}

export interface LecturaVecina {
  id:          number
  fecha:       string
  /** Lo que marcaba el tablero ese día: lo que se muestra. */
  kilometraje: number
  /** La misma lectura en la escala del tablero de la fecha consultada: contra
   *  ésta se compara. Solo difiere si hubo un reinicio de odómetro de por medio. */
  km_comparable: number
}

export interface KmVecinos {
  /** La lectura del día anterior más cercano (la más alta, si hubo varias). */
  anterior:  LecturaVecina | null
  /** La del día posterior más cercano (la más baja). */
  siguiente: LecturaVecina | null
}

/** Entre qué lecturas tiene que caer una recarga de `fecha`. Ver AlertaKmRecarga. */
export function useKmVecinos(vehiculoId: number | undefined, fecha: string, excluir?: number) {
  const q = `fecha=${fecha}${excluir ? `&excluir=${excluir}` : ''}`
  return useQuery({
    // Bajo ['recargas', id]: cualquier alta o corrección de recargas lo refresca.
    queryKey: ['recargas', vehiculoId, 'km-vecinos', fecha, excluir ?? null],
    queryFn: () => api.get<{ data: KmVecinos }>(`/vehiculos/${vehiculoId}/recargas/km-vecinos?${q}`),
    enabled: !!vehiculoId && vehiculoId > 0,
  })
}

export function useRecargas(vehiculoId: number) {
  return useQuery({
    queryKey: ['recargas', vehiculoId],
    queryFn: () => api.get<{ data: Recarga[] }>(`/vehiculos/${vehiculoId}/recargas`),
    enabled: vehiculoId > 0,
  })
}

// El vehículo viaja con cada alta y no al crear el hook: en la pestaña Recargas
// de Vales de gasolina se elige en el mismo formulario.
export function useCreateRecarga() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ vehiculoId, payload }: { vehiculoId: number; payload: RecargaPayload }) =>
      api.post<{ data: Recarga }>(`/vehiculos/${vehiculoId}/recargas`, payload),
    onSuccess: () => {
      // Todas: la del vehículo y el listado de la flota.
      qc.invalidateQueries({ queryKey: ['recargas'] })
      // Registrar la recarga avanza el odómetro del vehículo (solo si el km
      // capturado es mayor al que ya tenía).
      qc.invalidateQueries({ queryKey: ['vehiculos'] })
      qc.invalidateQueries({ queryKey: ['dashboard'] })
      // El vale pasa a usado, y puede haber cambiado de unidad (corregir_vale).
      qc.invalidateQueries({ queryKey: ['vales-gasolina'] })
    },
  })
}

// No avanza el odómetro: la de emergencia no lleva kilometraje.
export function useCreateRecargaEmergencia() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ vehiculoId, payload }: { vehiculoId: number; payload: RecargaEmergenciaPayload }) =>
      api.post<{ data: Recarga }>(`/vehiculos/${vehiculoId}/recargas/emergencia`, payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['recargas'] })
      qc.invalidateQueries({ queryKey: ['dashboard'] })
    },
  })
}

export function useUpdateRecarga() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, payload }: {
      id: number
      payload: Partial<RecargaPayload> | RecargaEmergenciaPayload
    }) =>
      api.put<{ data: Recarga }>(`/recargas/${id}`, payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['recargas'] })
      // Quitar un ticket suelta el renglón de factura que lo cobraba.
      qc.invalidateQueries({ queryKey: ['facturas-gasolina'] })
    },
  })
}


// ─── Archivadas ─────────────────────────────────────────────────────────────
// Una recarga capturada de más (el mismo papel dos veces) se archiva: se queda
// en la base, deja de contar en todo y su vale queda libre. La API nunca las
// revuelve con las demás —sumarían en totales y rendimiento sin que se viera—,
// así que se piden aparte y solo cuando alguien abre la lista.

/** Las archivadas de un vehículo, o de toda la flota visible con 'todas'. */
export function useRecargasArchivadas(vehiculoId: number | 'todas', enabled: boolean) {
  const url = vehiculoId === 'todas'
    ? '/recargas?archivadas=1'
    : `/vehiculos/${vehiculoId}/recargas?archivadas=1`
  return useQuery({
    queryKey: ['recargas', 'archivadas', vehiculoId],
    queryFn: () => api.get<{ data: RecargaConVehiculo[] }>(url),
    enabled,
  })
}

// Archivar o restaurar mueve todo lo que cuenta recargas: costos, vales (el vale
// queda libre u ocupado otra vez), facturas y el odómetro de la unidad.
function invalidarTrasArchivar(qc: ReturnType<typeof useQueryClient>) {
  qc.invalidateQueries({ queryKey: ['recargas'] })
  qc.invalidateQueries({ queryKey: ['vehiculos'] })
  qc.invalidateQueries({ queryKey: ['dashboard'] })
  qc.invalidateQueries({ queryKey: ['vales-gasolina'] })
  qc.invalidateQueries({ queryKey: ['facturas-gasolina'] })
}

export function useArchivarRecarga() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, motivo }: { id: number; motivo: string }) =>
      api.post<{ data: Recarga }>(`/recargas/${id}/archivar`, { motivo }),
    onSuccess: () => invalidarTrasArchivar(qc),
  })
}

export function useRestaurarRecarga() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: number) => api.post<{ data: Recarga }>(`/recargas/${id}/restaurar`, {}),
    onSuccess: () => invalidarTrasArchivar(qc),
  })
}

// ── Leer la foto del ticket ─────────────────────────────────────────────────

/** Lo que la API leyó del ticket. Cada campo puede venir null: no se distinguió. */
export interface LecturaTicket {
  /** Qué traía la foto: el ticket de la bomba, el vale de la empresa, o los dos. */
  // `tablero`: solo el odómetro, mandado aparte para dar el km. En el
  // formulario de recarga llena el kilometraje y nada más.
  contenido:     'ticket' | 'vale' | 'ambos' | 'tablero'
  /** Tickets de bomba distintos en la foto; solo se lee uno (con más, viene un aviso). */
  tickets_en_foto: number
  fecha:         string | null
  hora:          string | null
  litros:        number | null
  importe:       number | null
  producto:      'Diesel' | Gasolina | null
  despacho:      string | null
  kilometraje:   number | null
  placas:        string | null
  /** Folio del vale si salió en la foto: "SV-0020", o solo "0095" si estaba tapado. */
  vale_folio:    string | null
  estacion:      string | null
  permiso_cre:   string | null
  gasolinera_id: number | null
  vale_fecha:    string | null
  vale_chofer:   string | null
  vale_sucursal: string | null
  /** Chofer, unidad y sucursal del vale encontrados en el catálogo (solo si fue uno). */
  conductor_id:  number | null
  vehiculo_id:   number | null
  vehiculo_label: string | null
  sucursal_id:   number | null
  avisos:        string[]
  /** En una captura de tablero: la del ticket al que se le puso su km. */
  junto_a?:      number
}

/**
 * Manda la foto (ya reducida, en base64 sin el prefijo `data:`) a leer. No
 * guarda nada: solo devuelve con qué llenar el formulario.
 */
export function useLeerTicket() {
  return useMutation({
    mutationFn: (img: { imagen: string; media_type: string }) =>
      // El modelo tarda unos segundos; el tope normal de 30 s queda justo.
      api.post<{ data: LecturaTicket }>('/recargas/leer-ticket', img, 90_000).then((r) => r.data),
  })
}
