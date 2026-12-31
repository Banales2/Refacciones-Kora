// Vales de gasolina: cada vale registra su folio impreso, quién lo creó, el
// chofer al que se le entregó, el vehículo y la fecha. `creado_por` es por omisión el usuario
// de la sesión; se puede elegir otra cuenta cuando se registra el vale que entregó otra persona.
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'

/**
 * Qué le pasó al papel.
 *
 *   creado    se entregó y todavía no se gasta.
 *   usado     tiene una recarga colgando.
 *   perdido   lleva tres días sin usarse y nadie sabe de él.
 *   archivado alguien lo canceló: aceptó que no va a aparecer. En pantalla se
 *             llama "Cancelado" para no confundirlo con el perdido, que es
 *             solo el plazo vencido; por dentro sigue siendo el archivado.
 *
 * Los tres primeros los calcula la API al leer; el último es el único que se
 * guarda, porque no es un hecho derivable sino la decisión de una persona.
 */
export type EstadoVale = 'creado' | 'usado' | 'perdido' | 'archivado'

export const ESTADO_VALE: Record<EstadoVale, { label: string; color: string }> = {
  creado:    { label: 'Sin usar',   color: 'blue'   },
  usado:     { label: 'Usado',      color: 'green'  },
  perdido:   { label: 'Perdido',    color: 'red'    },
  archivado: { label: 'Cancelado',  color: 'gray'   },
}

export interface ValeGasolina {
  id:           number
  folio:        string
  creado_por:   string
  /** Quién lo capturó; el practicante corrige solo los suyos. Null si no se sabe. */
  capturado_por: string | null
  conductor_id: number
  vehiculo_id:  number
  /** Dónde se entregó. `null` en los vales de antes de registrarla: ANTIGUO. */
  sucursal_id:  number | null
  sucursal:     string | null
  fecha:        string
  conductor:    string
  marca:        string
  modelo:       string
  serie:        string
  placas:       string | null
  estado:       EstadoVale
  archivado_en:     string | null
  archivado_motivo: string | null
  /** La recarga que lo gastó. `null` mientras nadie lo use. */
  recarga_id:         number | null
  recarga_fecha:      string | null
  recarga_litros:     number | null
  recarga_gasolinera: string | null
  /** Días que lleva sin gastarse. `null` en cuanto se usó. */
  dias_sin_usar: number | null
  /**
   * La factura de gasolinera desde la que se registró porque el encargado no lo
   * había capturado. Null en los registrados a tiempo.
   */
  desde_factura_id:    number | null
  desde_factura_folio: string | null
}

export interface ValeGasolinaPayload {
  folio:        string
  conductor_id: number
  vehiculo_id:  number
  // Si quien captura está acotado a una sucursal, la API pone la suya e ignora
  // esta; si no, es obligatoria al crear.
  sucursal_id?: number
  fecha:        string
  /**
   * Solo al crear. El correo de la cuenta a cuyo nombre queda el vale; sin él,
   * el de la sesión. La API solo acepta las cuentas de `useCuentasVale`.
   */
  creado_por?:  string
}

/** Una cuenta a cuyo nombre se puede registrar un vale. */
export interface CuentaVale {
  email:  string
  nombre: string | null
}

export function useCuentasVale(enabled = true) {
  return useQuery({
    queryKey: ['vales-gasolina', 'cuentas'],
    queryFn: () => api.get<{ data: CuentaVale[] }>('/vales-gasolina/cuentas'),
    enabled,
    staleTime: 5 * 60_000,
  })
}

// Sin los archivados por omisión: un vale que se dio por perdido ya no es
// trabajo de nadie. Donde se elige el vale de una recarga sí se piden: salen al
// final, marcados, y ahí mismo se les quita la cancelación (`ValeCancelado`).
export function useValesGasolina(incluirArchivados = false) {
  return useQuery({
    queryKey: ['vales-gasolina', incluirArchivados ? 'con-archivados' : 'vigentes'],
    queryFn: () => api.get<{ data: ValeGasolina[] }>(
      `/vales-gasolina${incluirArchivados ? '?archivados=1' : ''}`),
  })
}

/**
 * Dar por perdido un vale, o deshacerlo si aparece.
 *
 * Archivar no borra: el folio se sigue resolviendo y la decisión queda firmada.
 * Lo que cambia es que sale de la lista de los que hay que perseguir y deja de
 * ofrecerse al capturar una recarga.
 */
export function useArchivarVale() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, accion, motivo }: {
      id: number; accion: 'archivar' | 'restaurar'; motivo?: string
    }) => accion === 'archivar'
      ? api.post<void>(`/vales-gasolina/${id}/archivar`, motivo ? { motivo } : {})
      : api.accion<void>(`/vales-gasolina/${id}/restaurar`),
    // También si falla: casi siempre es que alguien más ya lo canceló o lo
    // regresó, y la lista que se está viendo es vieja. Las capturas, porque al
    // regresar un vale se ligan solas las fotos que lo esperaban.
    onSettled: () => Promise.all([
      qc.invalidateQueries({ queryKey: ['vales-gasolina'] }),
      qc.invalidateQueries({ queryKey: ['capturas'] }),
    ]),
  })
}

export function useCreateValeGasolina() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (payload: ValeGasolinaPayload) =>
      api.post<{ data: ValeGasolina }>('/vales-gasolina', payload),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['vales-gasolina'] }),
  })
}

export function useUpdateValeGasolina() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: ValeGasolinaPayload }) =>
      api.put<{ data: ValeGasolina }>(`/vales-gasolina/${id}`, payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['vales-gasolina'] })
      // Si el vale ya se gastó, la API corrigió también el chofer y la unidad
      // de su recarga, y cambiar de unidad puede avanzar su odómetro.
      qc.invalidateQueries({ queryKey: ['recargas'] })
      qc.invalidateQueries({ queryKey: ['vehiculos'] })
      qc.invalidateQueries({ queryKey: ['dashboard'] })
    },
  })
}

