// Recargas de combustible de un vehículo: se muestra al final de la vista de
// detalle del vehículo y permite dar de alta, editar y eliminar recargas.
// Cada recarga apunta a una gasolinera y a un conductor del catálogo
// (Catálogos → Gasolineras / Conductores).
//
// El listado se agrupa en un acordeón año → mes, con subtotales de litros y
// costo por grupo. La API devuelve todas las recargas del vehículo en una sola
// llamada, ya ordenadas por fecha descendente; el agrupado es en el cliente.
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Stack, Group, Text, Table, Divider, Loader, Center, Alert, Button,
  ActionIcon, Modal, Tooltip, NumberInput, Badge, Accordion, Radio, TextInput,
} from '@mantine/core'
import { useForm } from '@mantine/form'
import { IconAlertTriangle, IconArchive, IconPencil, IconPlus, IconX } from '@tabler/icons-react'
import { ArchivarRecargaModal, RecargasArchivadasPanel } from './RecargasArchivadas'
import {
  useRecargas, useCreateRecarga, useCreateRecargaEmergencia, useUpdateRecarga, TICKETS_MAX,
} from '../hooks/useRecargas'
import type { LecturaTicket, Recarga, RecargaEmergenciaPayload, RecargaPayload } from '../hooks/useRecargas'
import LeerTicketBoton from './LeerTicketBoton'
import { valesConNumero } from '../lib/vales'
import { vehiculoLabelCorto } from './OpcionVehiculo'
import { useGasolineras } from '../hooks/useGasolineras'
import { useConductores } from '../hooks/useConductores'
import { useValesGasolina } from '../hooks/useValesGasolina'
import type { ValeGasolina } from '../hooks/useValesGasolina'
import { opcionVale, renderOpcionVale, filtrarVales } from './OpcionVale'
import ValeCancelado from './ValeCancelado'
import { KM_MAX, validarKm } from '../lib/validaciones'
import { FechaInput } from './FechaInput'
import SelectCatalogo from './SelectCatalogo'
import ConfirmarAvanceKm from './ConfirmarAvanceKm'
import { avanzaOdometro } from '../lib/odometro'
import { AlertaKmRecarga, referenciaKm, useKmFueraDeOrden, useUltimaRecarga } from './AlertaKmRecarga'
import { formatLitros as fmtLitros } from '../lib/formato'
import { usePermisos } from '../hooks/usePermisos'
import { agrupar, calcularRendimientos } from '../lib/recargas'
import RendimientoMensual from './RendimientoMensual'
import { GASOLINAS, esGasolina, familiaCombustible } from '../lib/combustible'

function formatMXN(n: number) {
  return n.toLocaleString('es-MX', { style: 'currency', currency: 'MXN' })
}

function formatLitros(n: number) {
  return `${fmtLitros(n)} L`
}

function formatKm(n: number) {
  return `${n.toLocaleString('es-MX')} km`
}

function formatRendimiento(n: number) {
  return `${n.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} km/L`
}

// Solo día + mes: dentro de un grupo el año ya lo da el encabezado.
function formatDiaMes(iso: string) {
  return new Date(`${iso.split('T')[0]}T12:00:00`).toLocaleDateString('es-MX', {
    day: '2-digit', month: 'short',
  })
}

function todayIso() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// Magna o Premium. Solo se pregunta en las unidades de gasolina: a la de Diesel
// la API le pone Diesel sola. Sin valor de inicio a propósito: con uno elegido
// de antemano se guardaría sin que nadie lo mirara, y es justo el dato que se
// quiere medir.
function ProductoInput({ value, onChange, error }: {
  value?: string
  onChange?: (v: string) => void
  error?: ReactNode
}) {
  return (
    <Radio.Group label="¿Qué se cargó?" required value={value} onChange={onChange} error={error}>
      <Group gap="lg" mt={4}>
        {GASOLINAS.map((g) => <Radio key={g} value={g} label={g} />)}
      </Group>
    </Radio.Group>
  )
}

// ── Formulario ────────────────────────────────────────────────────────────────

type TicketFormValues = {
  // El del ticket que ya existía, al editar. Ver RecargaPayload.
  id?:    number
  litros: number | string
  costo:  number | string
  // Opcionales: salen de la foto del ticket o se teclean. Ver la migración 082.
  despacho: string
  hora:     string
}

const TICKET_VACIO: TicketFormValues = { litros: '', costo: '', despacho: '', hora: '' }

type RecargaFormValues = {
  gasolinera_id: string
  conductor_id:  string
  vale_id:       string
  fecha:         string
  // Uno por tanque: la bomba imprime un ticket por cada uno. El vale es uno solo.
  tickets:       TicketFormValues[]
  kilometraje:   number | string
  // Magna o Premium; '' mientras no se elige, o si la unidad no es de gasolina.
  producto:      string
}

/** Los valores del formulario para editar una recarga ya registrada. */
export function recargaAFormulario(r: Recarga): RecargaFormValues {
  return {
    producto: esGasolina(r.producto) ? r.producto : '',
    gasolinera_id: r.gasolinera_id != null ? String(r.gasolinera_id) : '',
    conductor_id:  String(r.conductor_id),
    vale_id:       r.vale_id != null ? String(r.vale_id) : '',
    fecha:  r.fecha.split('T')[0],
    tickets: r.tickets.length
      ? r.tickets.map((t) => ({
          id: t.id, litros: t.litros, costo: t.costo,
          despacho: t.despacho ?? '', hora: t.hora ?? '',
        }))
      : [{ ...TICKET_VACIO, litros: Number(r.litros), costo: Number(r.costo) }],
    kilometraje: r.kilometraje ?? '',
  }
}

export function RecargaForm({
  vehiculoId, recargaId, kmVehiculo, combustibleVehiculo, valesUsados, vale, initial, lecturasIniciales,
  conductorInicial, isPending, error, onSubmit, onCancel,
}: {
  vehiculoId: number
  // Al corregir, la recarga misma: no se compara su kilometraje consigo.
  recargaId?: number
  // Odómetro actual del vehículo, o null si no tiene (o no lleva). Sirve para
  // avisar cuando la lectura capturada lo va a hacer avanzar.
  kmVehiculo: number | null
  // El combustible de la unidad: si es gasolina se pregunta Magna o Premium.
  combustibleVehiculo: string | null
  // Vales ya consumidos por otras recargas; cada vale sirve una sola vez.
  valesUsados: Set<number>
  // El vale ya elegido fuera del formulario (alta desde la flota, donde el vale
  // decide la unidad). Sin él, el vale se elige aquí, entre los de la unidad.
  // Si la unidad ya no es la del vale, al guardar se le corrige al vale.
  vale?: ValeGasolina
  initial?: RecargaFormValues
  // Lo leído de una o varias fotos antes de abrir el formulario (en la flota,
  // la foto eligió el vale; en la bandeja, las capturas de un vale): se aplica
  // una vez, al montarse, cada foto en su ticket.
  lecturasIniciales?: LecturaTicket[] | null
  // El chofer que la oficina corrigió en la bandeja: manda sobre el del vale.
  conductorInicial?: number | null
  isPending: boolean
  error: string | null
  onSubmit: (payload: RecargaPayload) => void
  onCancel: () => void
}) {
  const hoy = todayIso()
  // Los catálogos completos: hace falta separar "viene en camino" de "se cayó",
  // porque los dos dejaban el selector vacío diciendo "no hay ninguna
  // registrada", que con internet malo era mentira.
  const gasQuery   = useGasolineras()
  const conQuery   = useConductores()
  const valesQuery = useValesGasolina(true)
  const gasData   = gasQuery.data
  const conData   = conQuery.data
  const valesData = valesQuery.data

  const gasolineras = (gasData?.data ?? []).map((g) => ({
    value: String(g.id),
    label: `${g.nombre} — ${g.ubicacion}`,
  }))
  const conductores = (conData?.data ?? []).map((c) => ({
    value: String(c.id),
    label: c.nombre,
  }))
  // Solo los vales emitidos para este vehículo y que sigan libres: la API
  // rechaza los de otra unidad y los ya usados, así que no tiene caso
  // ofrecerlos. Al editar se conserva el vale de la propia recarga.
  const valesDeLaUnidad = (valesData?.data ?? [])
    .filter((v) => v.vehiculo_id === vehiculoId)
    .filter((v) => !valesUsados.has(v.id) || String(v.id) === initial?.vale_id)
  const valesLibres = valesDeLaUnidad.filter((v) => v.estado !== 'archivado')
  // Los cancelados al final: al elegir uno se ofrece quitarle la cancelación.
  const valesCancelados = valesDeLaUnidad.filter((v) => v.estado === 'archivado')
  const vales = [...valesLibres, ...valesCancelados].map(opcionVale)

  const preguntaProducto = familiaCombustible(combustibleVehiculo) === 'gasolina'

  const form = useForm<RecargaFormValues>({
    initialValues: initial ?? {
      gasolinera_id: '',
      // El chofer sale del vale: es a quien se le entregó.
      conductor_id: conductorInicial ? String(conductorInicial) : vale ? String(vale.conductor_id) : '',
      vale_id:      vale ? String(vale.id) : '',
      fecha: hoy,
      tickets: [TICKET_VACIO], kilometraje: '', producto: '',
    },
    validate: {
      producto: (v) => (preguntaProducto && !esGasolina(v) ? 'Elige Magna o Premium' : null),
      gasolinera_id: (v) => (!v ? 'Gasolinera requerida' : null),
      conductor_id:  (v) => (!v ? 'Conductor requerido' : null),
      vale_id:       (v) => (!v ? 'Vale requerido' : null),
      fecha: (v) => {
        if (!v) return 'Fecha requerida'
        if (v > hoy) return 'No puede ser una fecha futura'
        return null
      },
      tickets: {
        litros: (v) => (v === '' || Number(v) <= 0 ? 'Debe ser mayor a 0' : null),
        costo:  (v) => (v === '' || Number(v) < 0 ? 'No puede ser negativo' : null),
        despacho: (v) => (v.trim() && !/^[A-Za-z0-9-]+$/.test(v.trim()) ? 'Solo letras, números y guiones' : null),
        hora: (v) => (v && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? 'Formato HH:MM' : null),
      },
      kilometraje: (v) =>
        v === '' || Number(v) < 0 ? 'No puede ser negativo' :
        validarKm(v),
    },
  })

  const cancelado = vale ? undefined : valesCancelados.find((v) => String(v.id) === form.values.vale_id)

  const tickets = form.values.tickets
  const litros = tickets.reduce((s, t) => s + (Number(t.litros) || 0), 0)
  const costo  = tickets.reduce((s, t) => s + (Number(t.costo) || 0), 0)
  const precioLitro = litros > 0 && costo > 0 ? costo / litros : null
  const varios = tickets.length > 1

  // Al registrar, el km capturado se vuelve el del vehículo si es mayor al que
  // tiene. Eso no debe pasar de callado: se pide aceptar y hasta entonces se
  // guarda. Al editar no aplica: la edición no toca el odómetro.
  const [porConfirmar, setPorConfirmar] = useState<RecargaFormValues | null>(null)

  // El kilometraje contra el de las recargas de otras fechas. Mientras no
  // cuadre no se guarda: la API la rechazaría igual. Al corregir, solo si se
  // tocó la lectura o la fecha: arreglar el costo de una recarga vieja que ya
  // estaba chueca no exige arreglarle el kilometraje (la API tampoco lo pide).
  const kmFueraDeOrdenSiempre = useKmFueraDeOrden(vehiculoId, form.values.fecha, form.values.kilometraje, recargaId)
  const tocoKmOFecha = initial === undefined
    || form.values.fecha !== initial.fecha
    || Number(form.values.kilometraje || 0) !== Number(initial.kilometraje || 0)
  const kmFueraDeOrden = tocoKmOFecha ? kmFueraDeOrdenSiempre : null
  const refKm = referenciaKm(useUltimaRecarga(vehiculoId, form.values.fecha, recargaId), kmVehiculo)

  // Elegir el vale trae al chofer a quien se le entregó. Se puede cambiar
  // después si el papel lo cargó otro.
  function elegirVale(id: string | null) {
    form.setFieldValue('vale_id', id ?? '')
    const elegido = valesDeLaUnidad.find((v) => String(v.id) === id)
    if (elegido) form.setFieldValue('conductor_id', String(elegido.conductor_id))
  }

  function enviar(v: RecargaFormValues) {
    onSubmit({
      gasolinera_id: parseInt(v.gasolinera_id, 10),
      conductor_id:  parseInt(v.conductor_id, 10),
      vale_id:       parseInt(v.vale_id, 10),
      fecha:  v.fecha,
      tickets: v.tickets.map((t) => ({
        ...(t.id !== undefined ? { id: t.id } : {}),
        litros: Number(t.litros),
        costo:  Number(t.costo),
        despacho: t.despacho.trim() || null,
        hora:     t.hora || null,
      })),
      kilometraje: Number(v.kilometraje),
      ...(preguntaProducto && esGasolina(v.producto) ? { producto: v.producto } : {}),
      ...(vale && vale.vehiculo_id !== vehiculoId ? { corregir_vale: true } : {}),
    })
  }

  // ── Lo leído de la foto del ticket ──
  //
  // Solo LLENA: lo leído va a los campos y quien captura lo revisa contra el
  // papel antes de guardar. Nunca pisa lo que ya se tecleó, salvo el ticket
  // vacío que llena. Cada foto llena un ticket: el primero vacío, o uno nuevo
  // (otro tanque del trailer) si ya están todos llenos y caben más.
  const [lectura, setLectura] = useState<{ avisos: string[]; error: string | null; leidos: number } | null>(null)

  // Lee los valores del momento (`getValues`) y no los del último render: al
  // aplicar varias fotos seguidas, la segunda tiene que ver el ticket que llenó
  // la primera, o lo pisaría.
  function aplicarUna(l: LecturaTicket): { avisos: string[]; leidos: number; error?: string } {
    const ahora = form.getValues()
    const avisos = [...l.avisos]
    // La foto puede ser solo del vale: entonces no hay ticket que llenar, solo
    // el vale, el km y el producto. Los litros escritos en el vale no cuentan:
    // los que valen son los del ticket de la bomba.
    const traeTicket = l.litros != null || l.importe != null
    if (traeTicket) {
      const vacio = (t: TicketFormValues) => t.litros === '' && t.costo === ''
      let i = ahora.tickets.findIndex(vacio)
      if (i === -1) {
        if (ahora.tickets.length >= TICKETS_MAX) {
          return { avisos: [], leidos: 0, error: `Ya hay ${TICKETS_MAX} tickets capturados; quita uno para leer otro.` }
        }
        i = ahora.tickets.length
        form.insertListItem('tickets', TICKET_VACIO)
      }
      if (l.litros != null)  form.setFieldValue(`tickets.${i}.litros`, l.litros)
      if (l.importe != null) form.setFieldValue(`tickets.${i}.costo`, l.importe)
      if (l.despacho)        form.setFieldValue(`tickets.${i}.despacho`, l.despacho)
      if (l.hora)            form.setFieldValue(`tickets.${i}.hora`, l.hora)
    } else if (l.contenido === 'vale') {
      avisos.push('Era la foto del vale: falta leer la del ticket de la bomba para los litros y el costo.')
    }

    // Lo de la recarga entera, solo si sigue vacío o en su valor de inicio. La
    // fecha del ticket manda; la del vale solo si no hubo ticket.
    const fechaLeida = l.fecha ?? l.vale_fecha
    if (fechaLeida && initial === undefined && ahora.fecha === hoy) form.setFieldValue('fecha', fechaLeida)
    if (l.gasolinera_id != null && !ahora.gasolinera_id) {
      form.setFieldValue('gasolinera_id', String(l.gasolinera_id))
    } else if (l.gasolinera_id == null && l.estacion && !ahora.gasolinera_id) {
      avisos.push(`Estación del ticket: ${l.estacion}. Elige la gasolinera.`)
    }
    if (preguntaProducto && l.producto && esGasolina(l.producto) && !ahora.producto) {
      form.setFieldValue('producto', l.producto)
    }
    if (l.kilometraje != null && ahora.kilometraje === '') {
      form.setFieldValue('kilometraje', l.kilometraje)
    }
    // El vale suele salir en la misma foto, y ya está dado de alta: se busca
    // por su NÚMERO entre los libres de la unidad (las letras casi siempre
    // quedan tapadas). Solo si aquí se elige (desde la flota ya viene) y sigue
    // vacío.
    if (!vale && !ahora.vale_id && l.vale_folio) {
      const iguales = valesConNumero(valesLibres, l.vale_folio)
      const cancelados = valesConNumero(valesCancelados, l.vale_folio)
      if (iguales.length === 1) {
        elegirVale(String(iguales[0].id))
      } else if (iguales.length > 1) {
        avisos.push(`Hay varios vales libres con el número ${l.vale_folio}: elígelo a mano.`)
      } else if (cancelados.length === 1) {
        elegirVale(String(cancelados[0].id))
        avisos.push(`El vale ${cancelados[0].folio} está cancelado: quítale la cancelación arriba para usarlo.`)
      } else {
        // ¿Es de otra unidad? Entonces la recarga va en la ficha de esa.
        const deOtra = valesConNumero(
          (valesData?.data ?? []).filter((v) => v.estado !== 'usado' && v.estado !== 'archivado'),
          l.vale_folio,
        )
        avisos.push(deOtra.length === 1
          ? `El vale ${deOtra[0].folio} se emitió para ${vehiculoLabelCorto(deOtra[0])}, no para esta unidad.`
          : `El vale ${l.vale_folio} no está entre los vales libres: revisa que esté dado de alta.`)
      }
    }
    const leidos = [l.litros, l.importe, l.despacho, l.hora, fechaLeida, l.vale_folio, l.kilometraje]
      .filter((x) => x != null).length
    return { avisos, leidos }
  }

  /** Aplica una o varias fotos y junta sus avisos en un solo mensaje. */
  function aplicarLecturas(ls: LecturaTicket[]) {
    const r = ls.map(aplicarUna)
    const error = r.find((x) => x.error)?.error ?? null
    let avisos = r.flatMap((x) => x.avisos)
    // Con la foto del vale y la del ticket juntas, el "falta el ticket" de la
    // del vale ya no aplica.
    if (ls.some((l) => l.litros != null || l.importe != null)) {
      avisos = avisos.filter((a) => !a.startsWith('Era la foto del vale'))
    }
    setLectura({ avisos: [...new Set(avisos)], error, leidos: r.reduce((s, x) => s + x.leidos, 0) })
  }

  function aplicarLectura(l: LecturaTicket) {
    aplicarLecturas([l])
  }

  // Una sola vez: volver a aplicarlo pisaría lo que ya se corrigió a mano.
  const lecturaAplicada = useRef(false)
  useEffect(() => {
    if (lecturasIniciales?.length && !lecturaAplicada.current) {
      lecturaAplicada.current = true
      aplicarLecturas(lecturasIniciales)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lecturasIniciales])

  function handleSubmit(v: RecargaFormValues) {
    if (kmFueraDeOrden || cancelado) return
    const esAlta = initial === undefined
    if (esAlta && avanzaOdometro(Number(v.kilometraje), kmVehiculo)) {
      setPorConfirmar(v)
      return
    }
    enviar(v)
  }

  return (
    <>
    <form onSubmit={form.onSubmit(handleSubmit)}>
      <Stack gap="sm">
        {/* El vale primero: trae al chofer. Desde la flota ya se eligió arriba. */}
        {!vale && (
          <>
            <SelectCatalogo
              estado={valesQuery}
              nombre="vales"
              label="Vale de gasolina"
              placeholder={vales.length ? 'Selecciona el vale usado' : 'No hay vales para este vehículo'}
              data={vales}
              renderOption={renderOpcionVale}
              filter={filtrarVales}
              required
              {...form.getInputProps('vale_id')}
              onChange={elegirVale}
            />
            {cancelado && <ValeCancelado key={cancelado.id} vale={cancelado} />}
            {!valesQuery.isLoading && !valesQuery.isError && vales.length === 0 && (
              <Text size="xs" c="dimmed">
                No hay vales libres de este vehículo. Registra uno en Vales de gasolina.
              </Text>
            )}
          </>
        )}
        <SelectCatalogo
          estado={gasQuery}
          nombre="gasolineras"
          label="Gasolinera"
          placeholder={gasolineras.length ? 'Selecciona una gasolinera' : 'No hay gasolineras registradas'}
          data={gasolineras}
          required
          {...form.getInputProps('gasolinera_id')}
        />
        {/* El "no hay ninguna" solo se dice cuando de verdad se sabe: mientras
            carga —o si la consulta falló— la lista está vacía por otra razón. */}
        {!gasQuery.isLoading && !gasQuery.isError && gasolineras.length === 0 && (
          <Text size="xs" c="dimmed">
            Da de alta las gasolineras en Catálogos → Gasolineras.
          </Text>
        )}
        <SelectCatalogo
          estado={conQuery}
          nombre="conductores"
          label="Conductor"
          placeholder={conductores.length ? 'Selecciona un conductor' : 'No hay conductores registrados'}
          data={conductores}
          required
          {...form.getInputProps('conductor_id')}
        />
        {!conQuery.isLoading && !conQuery.isError && conductores.length === 0 && (
          <Text size="xs" c="dimmed">
            Da de alta los conductores en Catálogos → Conductores.
          </Text>
        )}
        <FechaInput
          label="Fecha"
          required
          maxDate={hoy}
          value={form.values.fecha}
          onChange={(d) => form.setFieldValue('fecha', d)}
          error={form.errors.fecha as string}
        />
        {preguntaProducto && <ProductoInput {...form.getInputProps('producto')} />}
        {/* Un renglón por ticket. Los trailers cargan cada tanque aparte y la
            gasolinera cobra cada ticket en su propio renglón de factura, así
            que se capturan tal como vienen y no ya sumados. */}
        <Stack gap={6}>
          <Group justify="space-between" align="center">
            <Text size="sm" fw={500}>{varios ? 'Tickets' : 'Ticket'}</Text>
            <LeerTicketBoton
              onLeido={aplicarLectura}
              onError={(m) => setLectura({ avisos: [], error: m, leidos: 0 })}
            />
          </Group>
          {lectura?.error && (
            <Alert color="red" p="xs" withCloseButton onClose={() => setLectura(null)}>
              <Text size="xs">{lectura.error}</Text>
            </Alert>
          )}
          {lectura && !lectura.error && (
            <Alert color={lectura.avisos.length ? 'yellow' : 'blue'} p="xs" withCloseButton onClose={() => setLectura(null)}>
              <Text size="xs">
                {lectura.leidos
                  ? 'Se llenó con lo leído de la foto. Revísalo contra el papel antes de guardar.'
                  : 'No se pudo leer nada útil de la foto. Captúralo a mano.'}
              </Text>
              {lectura.avisos.map((a, k) => <Text key={k} size="xs">• {a}</Text>)}
            </Alert>
          )}
          {tickets.map((_, i) => (
            <Stack key={i} gap={4}>
            <Group gap="xs" align="flex-start" wrap="nowrap">
              <NumberInput
                label={varios ? `Litros · ticket ${i + 1}` : 'Litros'}
                placeholder="0.000" required style={{ flex: 1 }}
                min={0} decimalScale={3} step={0.001} suffix=" L"
                {...form.getInputProps(`tickets.${i}.litros`)}
              />
              <NumberInput
                label={varios ? `Costo · ticket ${i + 1}` : 'Costo total'}
                placeholder="0.00" required style={{ flex: 1 }}
                min={0} decimalScale={2} step={0.01} prefix="$" thousandSeparator=","
                {...form.getInputProps(`tickets.${i}.costo`)}
              />
              {varios && (
                <Tooltip label="Quitar ticket">
                  <ActionIcon
                    variant="subtle" color="gray" mt={28}
                    aria-label={`Quitar ticket ${i + 1}`}
                    onClick={() => form.removeListItem('tickets', i)}
                  >
                    <IconX size={14} />
                  </ActionIcon>
                </Tooltip>
              )}
            </Group>
            {/* Opcionales. El despacho casa este ticket con su renglón de la
                factura; la hora es la de la bomba. */}
            <Group gap="xs" align="flex-start" wrap="nowrap" pr={varios ? 34 : 0}>
              <TextInput
                size="xs" label="No. de despacho" placeholder="Opcional" style={{ flex: 1 }}
                maxLength={30}
                {...form.getInputProps(`tickets.${i}.despacho`)}
              />
              <TextInput
                size="xs" type="time" label="Hora" style={{ flex: 1 }}
                {...form.getInputProps(`tickets.${i}.hora`)}
              />
            </Group>
            </Stack>
          ))}
          <Group justify="space-between">
            {tickets.length < TICKETS_MAX ? (
              <Button
                variant="subtle" size="compact-xs" leftSection={<IconPlus size={12} />}
                onClick={() => form.insertListItem('tickets', TICKET_VACIO)}
              >
                Agregar ticket (otro tanque)
              </Button>
            ) : <span />}
            {varios && (
              <Text size="xs" fw={500}>
                Total: {formatLitros(litros)} · {formatMXN(costo)}
              </Text>
            )}
          </Group>
        </Stack>
        <NumberInput decimalScale={1}
          label="Kilometraje" placeholder="0" required
          min={0} max={KM_MAX} suffix=" km" thousandSeparator="," allowNegative={false} clampBehavior="strict"
          description={refKm
            ? `Kilometraje al momento de la recarga. ${refKm}`
            : 'Kilometraje del vehículo al momento de la recarga'}
          {...form.getInputProps('kilometraje')}
        />
        {kmFueraDeOrden && <AlertaKmRecarga problema={kmFueraDeOrden} km={form.values.kilometraje} />}
        {precioLitro !== null && (
          <Text size="xs" c="dimmed">Precio por litro: {formatMXN(precioLitro)}</Text>
        )}
        {error && <Alert color="red" title="Error">{error}</Alert>}
        <Group justify="flex-end" mt="xs">
          <Button variant="default" onClick={onCancel} disabled={isPending}>Cancelar</Button>
          <Button type="submit" loading={isPending} disabled={!!kmFueraDeOrden || !!cancelado}>Guardar</Button>
        </Group>
      </Stack>
    </form>

    {/* Fuera del <form>: sus botones no deben disparar el submit de arriba. */}
    <ConfirmarAvanceKm
      opened={porConfirmar !== null}
      kmVehiculo={kmVehiculo}
      kmNuevo={Number(porConfirmar?.kilometraje ?? 0)}
      isPending={isPending}
      onCancel={() => setPorConfirmar(null)}
      onConfirm={() => {
        const v = porConfirmar!
        setPorConfirmar(null)
        enviar(v)
      }}
    />
    </>
  )
}

// ── Formulario de emergencia ──────────────────────────────────────────────────

type EmergenciaFormValues = {
  conductor_id: string
  fecha:        string
  litros:       number | string
  costo:        number | string
  producto:     string
}

/** Los valores del formulario para corregir una recarga de emergencia. */
export function emergenciaAFormulario(r: Recarga): EmergenciaFormValues {
  return {
    conductor_id: String(r.conductor_id),
    fecha:    r.fecha.split('T')[0],
    litros:   Number(r.litros),
    costo:    Number(r.costo),
    producto: esGasolina(r.producto) ? r.producto : '',
  }
}

// La carga que el chofer hizo de su bolsa porque no le alcanzaba para ir por el
// vale. No lleva gasolinera, vale ni kilometraje: se cargó donde se pudo y nadie
// leyó el odómetro. Solo el admin la registra (la API lo impone).
export function RecargaEmergenciaForm({
  combustibleVehiculo, initial, isPending, error, onSubmit, onCancel,
}: {
  combustibleVehiculo: string | null
  initial?: EmergenciaFormValues
  isPending: boolean
  error: string | null
  onSubmit: (payload: RecargaEmergenciaPayload) => void
  onCancel: () => void
}) {
  const hoy = todayIso()
  const conQuery = useConductores()
  const conductores = (conQuery.data?.data ?? []).map((c) => ({
    value: String(c.id),
    label: c.nombre,
  }))

  const preguntaProducto = familiaCombustible(combustibleVehiculo) === 'gasolina'

  const form = useForm<EmergenciaFormValues>({
    initialValues: initial ?? { conductor_id: '', fecha: hoy, litros: '', costo: '', producto: '' },
    validate: {
      producto: (v) => (preguntaProducto && !esGasolina(v) ? 'Elige Magna o Premium' : null),
      conductor_id: (v) => (!v ? 'Conductor requerido' : null),
      fecha: (v) => {
        if (!v) return 'Fecha requerida'
        if (v > hoy) return 'No puede ser una fecha futura'
        return null
      },
      litros: (v) => (v === '' || Number(v) <= 0 ? 'Debe ser mayor a 0' : null),
      costo:  (v) => (v === '' || Number(v) < 0 ? 'No puede ser negativo' : null),
    },
  })

  const litros = Number(form.values.litros)
  const costo  = Number(form.values.costo)
  const precioLitro = litros > 0 && costo > 0 ? costo / litros : null

  return (
    <form onSubmit={form.onSubmit((v) => onSubmit({
      conductor_id: parseInt(v.conductor_id, 10),
      fecha:  v.fecha,
      litros: Number(v.litros),
      costo:  Number(v.costo),
      ...(preguntaProducto && esGasolina(v.producto) ? { producto: v.producto } : {}),
    }))}>
      <Stack gap="sm">
        <Text size="xs" c="dimmed">
          Para cuando el chofer cargó por su cuenta porque no le alcanzaba para ir
          por el vale. Se registra sin gasolinera, sin vale y sin kilometraje.
        </Text>
        <SelectCatalogo
          estado={conQuery}
          nombre="conductores"
          label="Conductor"
          placeholder={conductores.length ? 'Selecciona un conductor' : 'No hay conductores registrados'}
          data={conductores}
          required
          {...form.getInputProps('conductor_id')}
        />
        <FechaInput
          label="Fecha"
          required
          maxDate={hoy}
          value={form.values.fecha}
          onChange={(d) => form.setFieldValue('fecha', d)}
          error={form.errors.fecha as string}
        />
        {preguntaProducto && <ProductoInput {...form.getInputProps('producto')} />}
        <NumberInput
          label="Litros" placeholder="0.000" required
          min={0} decimalScale={3} step={0.001} suffix=" L"
          {...form.getInputProps('litros')}
        />
        <NumberInput
          label="Costo total" placeholder="0.00" required
          min={0} decimalScale={2} step={0.01} prefix="$" thousandSeparator=","
          {...form.getInputProps('costo')}
        />
        {precioLitro !== null && (
          <Text size="xs" c="dimmed">Precio por litro: {formatMXN(precioLitro)}</Text>
        )}
        {error && <Alert color="red" title="Error">{error}</Alert>}
        <Group justify="flex-end" mt="xs">
          <Button variant="default" onClick={onCancel} disabled={isPending}>Cancelar</Button>
          <Button type="submit" color="orange" loading={isPending}>Guardar</Button>
        </Group>
      </Stack>
    </form>
  )
}

// ── Tabla de las recargas de un mes ───────────────────────────────────────────

export function RecargasTabla<T extends Recarga>({
  items, rendimientos, onEdit, editable, vehiculo, onArchivar, archivable,
}: {
  items: T[]
  rendimientos: Map<number, number | null>
  /** Sin él la tabla es de consulta. */
  onEdit?: (r: T) => void
  /** Archivar una capturada de más. Solo admin y editor (la API lo impone). */
  onArchivar?: (r: T) => void
  /** Qué renglones se pueden archivar; sin él, todos (si hay `onArchivar`). */
  archivable?: (r: T) => boolean
  /** Qué renglones se pueden editar; sin él, todos (si hay `onEdit`). */
  editable?: (r: T) => boolean
  /**
   * Celda del vehículo. En la ficha del vehículo sobra —ya se sabe cuál es—;
   * en el listado de toda la flota es lo primero que se busca.
   */
  vehiculo?: (r: T) => ReactNode
}) {
  return (
    <Table highlightOnHover verticalSpacing="xs">
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Fecha</Table.Th>
          {vehiculo && <Table.Th>Vehículo</Table.Th>}
          <Table.Th>Gasolinera</Table.Th>
          <Table.Th>Conductor</Table.Th>
          <Table.Th>Vale</Table.Th>
          <Table.Th style={{ textAlign: 'right' }}>Kilometraje</Table.Th>
          <Table.Th style={{ textAlign: 'right' }}>Litros</Table.Th>
          <Table.Th style={{ textAlign: 'right' }}>Costo</Table.Th>
          <Table.Th style={{ textAlign: 'right' }}>$/L</Table.Th>
          <Table.Th style={{ textAlign: 'right' }}>km/L</Table.Th>
          <Table.Th style={{ width: 48 }} />
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {items.map((r) => {
          const litros = Number(r.litros)
          const costo  = Number(r.costo)
          const rendimiento = rendimientos.get(r.id) ?? null
          return (
            <Table.Tr key={r.id}>
              <Table.Td>
                {formatDiaMes(r.fecha)}
                {/* Quién la registró, para el seguimiento. Discreto: es dato de
                    consulta, no algo que se lea en cada renglón. */}
                {r.capturado_por && (
                  <Tooltip label={`Registró: ${r.capturado_por}`}>
                    <Text size="xs" c="dimmed" truncate maw={110}>
                      {r.capturado_por_nombre ?? r.capturado_por.split('@')[0]}
                    </Text>
                  </Tooltip>
                )}
              </Table.Td>
              {vehiculo && <Table.Td>{vehiculo(r)}</Table.Td>}
              <Table.Td>
                {r.emergencia ? (
                  <Tooltip label="El chofer cargó por su cuenta: sin gasolinera, vale ni kilometraje">
                    <Badge color="orange" variant="light" size="sm">Emergencia</Badge>
                  </Tooltip>
                ) : (
                  <>
                    <Text size="sm">{r.gasolinera}</Text>
                    <Text size="xs" c="dimmed">{r.ubicacion}</Text>
                  </>
                )}
              </Table.Td>
              <Table.Td>
                <Text size="sm">{r.conductor}</Text>
                {r.desde_factura_folio && (
                  <Tooltip label="El chofer no la reportó: se registró al cuadrar la factura de la gasolinera">
                    <Badge size="xs" variant="light" color="grape">
                      Desde factura {r.desde_factura_folio}
                    </Badge>
                  </Tooltip>
                )}
              </Table.Td>
              <Table.Td>
                {r.vale_id != null ? (
                  <>
                    {/* El folio es el número impreso en el papel; el id interno
                        no le dice nada a quien coteja contra el talonario. */}
                    <Text size="sm">Vale {r.vale_folio ?? `#${r.vale_id}`}</Text>
                    {r.vale_fecha && (
                      <Text size="xs" c="dimmed">{formatDiaMes(r.vale_fecha)}</Text>
                    )}
                  </>
                ) : (
                  <Text size="sm" c="dimmed">—</Text>
                )}
              </Table.Td>
              <Table.Td style={{ textAlign: 'right' }}>
                {r.kilometraje != null ? formatKm(r.kilometraje) : '—'}
              </Table.Td>
              <Table.Td style={{ textAlign: 'right' }}>
                {formatLitros(litros)}
                {r.tickets.length > 1 && (
                  <Tooltip
                    multiline
                    label={r.tickets.map((t, i) => (
                      <div key={t.id}>
                        Ticket {i + 1}: {formatLitros(t.litros)} · {formatMXN(t.costo)}
                      </div>
                    ))}
                  >
                    <Text size="xs" c="dimmed" style={{ cursor: 'help' }}>
                      {r.tickets.length} tickets
                    </Text>
                  </Tooltip>
                )}
              </Table.Td>
              <Table.Td style={{ textAlign: 'right' }}>{formatMXN(costo)}</Table.Td>
              <Table.Td style={{ textAlign: 'right' }} c="dimmed">
                {litros > 0 ? formatMXN(costo / litros) : '—'}
                {/* El precio solo se lee junto a lo que se cargó: un litro de
                    Premium caro no es lo mismo que uno de Magna caro. */}
                {r.producto && <Text size="xs" c="dimmed">{r.producto}</Text>}
              </Table.Td>
              <Table.Td style={{ textAlign: 'right' }} fw={500}>
                {rendimiento != null ? formatRendimiento(rendimiento) : '—'}
              </Table.Td>
              <Table.Td>
                <Group gap={4} justify="flex-end" wrap="nowrap">
                  {onEdit && (editable?.(r) ?? true) && (
                    <Tooltip label="Editar">
                      <ActionIcon variant="subtle" color="blue" size="sm" onClick={() => onEdit(r)}>
                        <IconPencil size={14} />
                      </ActionIcon>
                    </Tooltip>
                  )}
                  {onArchivar && (archivable?.(r) ?? true) && (
                    <Tooltip label="Archivar (capturada de más)">
                      <ActionIcon variant="subtle" color="gray" size="sm" onClick={() => onArchivar(r)}>
                        <IconArchive size={14} />
                      </ActionIcon>
                    </Tooltip>
                  )}
                </Group>
              </Table.Td>
            </Table.Tr>
          )
        })}
      </Table.Tbody>
    </Table>
  )
}

// Encabezado de un grupo: etiqueta a la izquierda, subtotales a la derecha.
export function ResumenGrupo({
  label, litros, costo, fw,
}: {
  label:  string
  litros: number
  costo:  number
  fw:     number
}) {
  return (
    <Group justify="space-between" wrap="nowrap" pr="sm">
      <Text size="sm" fw={fw}>{label}</Text>
      <Group gap="md" wrap="nowrap">
        <Badge variant="light" color="gray">{formatLitros(litros)}</Badge>
        <Text size="sm" fw={fw}>{formatMXN(costo)}</Text>
      </Group>
    </Group>
  )
}

// ── Sección ───────────────────────────────────────────────────────────────────

export default function RecargasSection({
  vehiculoId, kmVehiculo, combustibleVehiculo,
}: {
  vehiculoId: number
  kmVehiculo: number | null
  combustibleVehiculo: string | null
}) {
  const [formOpen, setFormOpen]   = useState(false)
  // El alta de emergencia usa su propio formulario; al editar lo decide la
  // recarga misma.
  const [emergenciaOpen, setEmergenciaOpen] = useState(false)
  const [editing, setEditing]     = useState<Recarga | null>(null)
  const [formError, setFormError] = useState<string | null>(null)

  const { data, isLoading, error } = useRecargas(vehiculoId)
  const items = useMemo(() => data?.data ?? [], [data])
  const anios = useMemo(() => agrupar(items), [items])
  const rendimientos = useMemo(() => calcularRendimientos(items), [items])
  // Un vale solo puede gastarse en una recarga, y solo en las de su propio
  // vehículo, así que las recargas de este vehículo bastan para saber cuáles
  // ya están ocupados.
  const valesUsados = useMemo(
    () => new Set(items.map((r) => r.vale_id).filter((id): id is number => id != null)),
    [items]
  )

  // Al entrar se abre el año y el mes más recientes, que es lo que se quiere
  // ver de primera. `anios` (y sus meses) vienen ordenados descendente.
  const [anioAbierto, setAnioAbierto] = useState<string | null>(null)
  const [mesAbierto, setMesAbierto]   = useState<string | null>(null)
  const anioVisible = anioAbierto ?? anios[0]?.key ?? null
  const mesVisible  = mesAbierto  ?? anios[0]?.meses[0]?.key ?? null

  const createMut = useCreateRecarga()
  const emergenciaMut = useCreateRecargaEmergencia()
  const updateMut = useUpdateRecarga()
  // El responsable de sucursal registra cargas pero no las corrige; el
  // practicante, solo las que él capturó. Las de emergencia solo el admin las
  // registra y las corrige.
  const { puedeEditar, esAdmin, esPracticante, puedeCorregirCaptura, rol } = usePermisos()
  // Archivar saca la recarga de los costos: quien firma el gasto. La de
  // emergencia, igual que corregirla, solo el admin.
  const puedeArchivar = esAdmin || rol === 'editor'
  const [archivando, setArchivando] = useState<Recarga | null>(null)

  const totalLitros = items.reduce((s, r) => s + Number(r.litros), 0)
  const totalCosto  = items.reduce((s, r) => s + Number(r.costo), 0)

  function openCreate() { setEditing(null); setFormError(null); setFormOpen(true) }
  function openEmergencia() { setEditing(null); setFormError(null); setEmergenciaOpen(true) }
  function openEdit(r: Recarga) {
    setEditing(r); setFormError(null)
    if (r.emergencia) setEmergenciaOpen(true)
    else              setFormOpen(true)
  }

  function handleEmergencia(payload: RecargaEmergenciaPayload) {
    setFormError(null)
    const opts = {
      onSuccess: () => setEmergenciaOpen(false),
      onError:   (e: Error) => setFormError(e.message),
    }
    if (editing) updateMut.mutate({ id: editing.id, payload }, opts)
    else         emergenciaMut.mutate({ vehiculoId, payload }, opts)
  }

  function handleSubmit(payload: RecargaPayload) {
    setFormError(null)
    const opts = {
      onSuccess: () => setFormOpen(false),
      onError:   (e: Error) => setFormError(e.message),
    }
    if (editing) updateMut.mutate({ id: editing.id, payload }, opts)
    else         createMut.mutate({ vehiculoId, payload }, opts)
  }

  return (
    <>
      <Divider
        label={
          <Group gap="xs">
            <Text size="sm" fw={500}>Recargas de combustible ({items.length})</Text>
            <Tooltip label="Registrar recarga">
              <ActionIcon variant="light" color="blue" size="xs" onClick={openCreate}>
                <IconPlus size={12} />
              </ActionIcon>
            </Tooltip>
            {esAdmin && (
              <Tooltip label="Registrar recarga de emergencia">
                <ActionIcon variant="light" color="orange" size="xs" onClick={openEmergencia}>
                  <IconAlertTriangle size={12} />
                </ActionIcon>
              </Tooltip>
            )}
          </Group>
        }
        labelPosition="left"
      />

      {isLoading ? (
        <Center py="md"><Loader size="sm" /></Center>
      ) : error ? (
        <Alert color="red" title="Error">{(error as Error).message}</Alert>
      ) : items.length === 0 ? (
        <Center py="md">
          <Stack align="center" gap="xs">
            <Text c="dimmed" size="sm">No hay recargas registradas.</Text>
            <Button size="xs" variant="light" leftSection={<IconPlus size={14} />} onClick={openCreate}>
              Registrar recarga
            </Button>
          </Stack>
        </Center>
      ) : (
        <Stack gap="sm">
          <RendimientoMensual recargas={items} />
          <Accordion variant="separated" value={anioVisible} onChange={setAnioAbierto}>
            {anios.map((a) => (
              <Accordion.Item key={a.key} value={a.key}>
                <Accordion.Control>
                  <ResumenGrupo label={a.label} litros={a.litros} costo={a.costo} fw={600} />
                </Accordion.Control>
                <Accordion.Panel>
                  <Accordion variant="contained" value={mesVisible} onChange={setMesAbierto}>
                    {a.meses.map((m) => (
                      <Accordion.Item key={m.key} value={m.key}>
                        <Accordion.Control>
                          <ResumenGrupo label={m.label} litros={m.litros} costo={m.costo} fw={500} />
                        </Accordion.Control>
                        <Accordion.Panel>
                          <RecargasTabla
                            items={m.items} rendimientos={rendimientos}
                            onEdit={puedeEditar || esPracticante ? openEdit : undefined}
                            editable={(r) => esAdmin || (!r.emergencia && puedeCorregirCaptura(r.capturado_por))}
                            onArchivar={puedeArchivar ? setArchivando : undefined}
                            archivable={(r) => esAdmin || !r.emergencia}
                          />
                        </Accordion.Panel>
                      </Accordion.Item>
                    ))}
                  </Accordion>
                </Accordion.Panel>
              </Accordion.Item>
            ))}
          </Accordion>

          <Group justify="space-between" px="sm">
            <Text size="sm" fw={600}>Total histórico</Text>
            <Group gap="md" wrap="nowrap">
              <Badge variant="light" color="gray">{formatLitros(totalLitros)}</Badge>
              <Text size="sm" fw={600}>{formatMXN(totalCosto)}</Text>
            </Group>
          </Group>
        </Stack>
      )}

      {/* Fuera del "si hay recargas": la única pudo ser la archivada. */}
      {!isLoading && !error && (
        <RecargasArchivadasPanel vehiculoId={vehiculoId} puedeRestaurar={puedeArchivar} />
      )}

      <ArchivarRecargaModal recarga={archivando} onClose={() => setArchivando(null)} />

      <Modal
        opened={formOpen} onClose={() => setFormOpen(false)}
        title={editing ? 'Editar recarga' : 'Registrar recarga'}
        centered size="md"
      >
        <RecargaForm
          vehiculoId={vehiculoId}
          recargaId={editing?.id}
          kmVehiculo={kmVehiculo}
          combustibleVehiculo={combustibleVehiculo}
          valesUsados={valesUsados}
          initial={editing ? recargaAFormulario(editing) : undefined}
          isPending={createMut.isPending || updateMut.isPending}
          error={formError}
          onSubmit={handleSubmit}
          onCancel={() => setFormOpen(false)}
        />
      </Modal>

      <Modal
        opened={emergenciaOpen} onClose={() => setEmergenciaOpen(false)}
        title={editing ? 'Editar recarga de emergencia' : 'Registrar recarga de emergencia'}
        centered size="md"
      >
        {emergenciaOpen && (
          <RecargaEmergenciaForm
            combustibleVehiculo={combustibleVehiculo}
            initial={editing ? emergenciaAFormulario(editing) : undefined}
            isPending={emergenciaMut.isPending || updateMut.isPending}
            error={formError}
            onSubmit={handleEmergencia}
            onCancel={() => setEmergenciaOpen(false)}
          />
        )}
      </Modal>
    </>
  )
}
