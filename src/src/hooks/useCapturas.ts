// Bandeja de capturas de recarga: fotos de ticket o vale que esperan a ser
// recarga. Ver api/src/services/capturasService.ts y la migración 083.
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'
import type { LecturaTicket, Recarga, RecargaPayload } from './useRecargas'

/** Lo que el chofer (o la oficina) corrigió de lo leído; solo lo que cambió. */
export interface CorreccionCaptura {
  litros?:      number | null
  importe?:     number | null
  kilometraje?: number | null
  despacho?:    string | null
  fecha?:       string | null
  hora?:        string | null
  producto?:    'Diesel' | 'Magna' | 'Premium' | null
  vale_folio?:  string | null
  /** El chofer, si la oficina lo cambió: al aprobar manda sobre el del vale. */
  conductor_id?: number | null
  /** La unidad, si la oficina la cambió: al aprobar, la recarga va a esta. */
  vehiculo_id?: number | null
  nota?:        string | null
}

export interface Captura {
  id:           number
  creado_en:    string
  creado_por:   string
  origen:       'app' | 'whatsapp'
  telefono:     string | null
  conductor_id: number | null
  conductor:    string | null
  sucursal_id:  number | null
  lectura:      LecturaTicket
  correccion:   CorreccionCaptura | null
  corregida_en: string | null
  vale_numero:  string | null
  vale_id:      number | null
  /** El folio que debe ser, por su gasolinera o sucursal, si solo se leyó el número. */
  vale_probable?: string | null
  vale_folio:   string | null
  vale_fecha:   string | null
  /** El vale ya lo gastó otra recarga (capturada a mano): la captura sobra. */
  vale_usado:   boolean
  vehiculo_id:  number | null
  vehiculo:     string | null
  /** La unidad corregida (`correccion.vehiculo_id`), para enseñarla. */
  vehiculo_corregido: string | null
  tiene_foto:   boolean
  estado:       'pendiente' | 'aprobada' | 'descartada'
  recarga_id:   number | null
  /** Días desde que llegó. */
  dias:         number
  /** Lo que conviene mirar antes de aprobar: repetida, ya registrada, lectura dudosa. */
  alertas:      AlertaCaptura[]
}

export interface AlertaCaptura {
  tipo: 'repetida_en_bandeja' | 'ya_registrada' | 'posible_registrada'
      | 'vale_otra_unidad' | 'vale_otra_gasolinera' | 'fecha_vale' | 'precio_raro'
  /** Grave: casi seguro sobra o está mal ligada. */
  grave: boolean
  mensaje: string
  recarga_id?: number
  captura_id?: number
}

/** Las alertas que dicen "esta carga ya está": se ofrecen para descartar de un clic. */
export function esRepetida(a: AlertaCaptura): boolean {
  return a.grave && (a.tipo === 'repetida_en_bandeja' || a.tipo === 'ya_registrada')
}

/** A los cuántos días sin vale se marca en rojo: el encargado tarda uno, rara vez dos. */
export const DIAS_ALERTA_SIN_VALE = 2

/** URL de la foto, para un <img>. La sesión viaja en la cookie. */
export function urlFotoCaptura(id: number): string {
  return `/api/capturas/${id}/foto`
}

/**
 * Lo leído con la corrección encima: lo que se usa para llenar el formulario.
 * Una corrección en null BORRA el dato leído (el chofer dijo que estaba mal).
 */
export function lecturaEfectiva(c: Captura): LecturaTicket {
  const l = { ...c.lectura }
  const k = c.correccion ?? {}
  if (k.litros      !== undefined) l.litros      = k.litros
  if (k.importe     !== undefined) l.importe     = k.importe
  if (k.kilometraje !== undefined) l.kilometraje = k.kilometraje
  if (k.despacho    !== undefined) l.despacho    = k.despacho
  if (k.fecha       !== undefined) l.fecha       = k.fecha
  if (k.hora        !== undefined) l.hora        = k.hora
  if (k.producto    !== undefined) l.producto    = k.producto
  if (k.vale_folio  !== undefined) l.vale_folio  = k.vale_folio
  if (k.conductor_id !== undefined) l.conductor_id = k.conductor_id
  if (k.vehiculo_id !== undefined) {
    l.vehiculo_id = k.vehiculo_id
    l.vehiculo_label = c.vehiculo_corregido
  }
  return l
}

export function useCapturas(habilitado = true) {
  return useQuery({
    queryKey: ['capturas'],
    enabled: habilitado,
    queryFn: () => api.get<{ data: Captura[] }>('/capturas').then((r) => r.data),
    // Se ligan solas cuando alguien registra el vale: refrescar de vez en
    // cuando para que se vea sin recargar la página.
    refetchInterval: 60_000,
  })
}

export function useSubirCaptura() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (img: { imagen: string; media_type: string }) =>
      api.post<{ data: Captura }>('/capturas', img, 90_000).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['capturas'] }),
  })
}

export function useCorregirCaptura() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, cambios }: { id: number; cambios: CorreccionCaptura }) =>
      api.post<{ data: Captura }>(`/capturas/${id}/correccion`, cambios).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['capturas'] }),
  })
}

export function useDescartarCaptura() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, motivo }: { id: number; motivo?: string }) =>
      api.post<void>(`/capturas/${id}/descartar`, { motivo: motivo || null }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['capturas'] }),
  })
}

export function useAprobarCapturas() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (d: { captura_ids: number[]; vehiculo_id: number; recarga: RecargaPayload
      /** La `corregida_en` que se revisó, por id: si cambió, la API no aprueba. */
      corregidas: Record<string, string | null> }) =>
      api.post<{ data: Recarga }>('/capturas/aprobar', d).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['capturas'] })
      qc.invalidateQueries({ queryKey: ['recargas'] })
      qc.invalidateQueries({ queryKey: ['vales-gasolina'] })
    },
    // Si la carga cambió mientras se revisaba, traer lo nuevo de una vez.
    onError: () => qc.invalidateQueries({ queryKey: ['capturas'] }),
  })
}
