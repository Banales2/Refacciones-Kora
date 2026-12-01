// Página Vales de gasolina: alta, edición y baja de los vales entregados a los
// choferes. Cada vale guarda el folio impreso del papel, quién lo creó (el
// usuario de la sesión, lo asigna la API), el chofer al que se entregó, el
// vehículo y la fecha.
//
// El vehículo del grupo y el chofer de cada renglón llevan a su ficha: al
// detalle del vehículo y a la pestaña Conductores de Catálogos.
//
// La pestaña Recargas junta las recargas de toda la flota y permite registrar
// una eligiendo el vehículo ahí mismo (ver components/RecargasFlota).
import { useMemo, useState } from 'react'
import {
  Stack, Group, Text, Table, Loader, Center, Alert,
  Button, ActionIcon, Modal, TextInput, Select, Accordion, Badge, Anchor, Tabs,
  Tooltip, Textarea, Chip,
} from '@mantine/core'
import { useForm } from '@mantine/form'
import { useDebouncedValue } from '@mantine/hooks'
import {
  IconPencil, IconPlus, IconArchive, IconArchiveOff, IconSearch, IconReportAnalytics,
} from '@tabler/icons-react'
import {
  useValesGasolina, useCreateValeGasolina, useUpdateValeGasolina,
  useArchivarVale, useCuentasVale, ESTADO_VALE,
} from '../hooks/useValesGasolina'
import type {
  ValeGasolina, ValeGasolinaPayload, EstadoVale,
} from '../hooks/useValesGasolina'

// El orden en que se ofrecen los filtros, que no es el de la definición: va de
// lo que hay que perseguir a lo que ya se cerró.
const ESTADOS_FILTRO: EstadoVale[] = ['perdido', 'creado', 'usado', 'archivado']
import { usePermisos } from '../hooks/usePermisos'
import { useConductores } from '../hooks/useConductores'
import type { Conductor } from '../hooks/useConductores'
import { useVehiculos } from '../hooks/useVehiculos'
import { opcionVehiculo, renderOpcionVehiculo, sinFiltroLocal, vehiculoLabelCorto } from '../components/OpcionVehiculo'
import { useAuth } from '../hooks/useAuth'
import { useUsuarioActual } from '../hooks/useUsuarioActual'
import { useSucursales } from '../hooks/useSucursales'
import { FechaInput } from '../components/FechaInput'
import { CODIGO, FOLIO_VALE, FOLIO_VALE_MENSAJE, limpiarFolioVale } from '../lib/validaciones'
import NuevoConductorModal from '../components/NuevoConductorModal'
import LeerTicketBoton from '../components/LeerTicketBoton'
import type { LecturaTicket } from '../hooks/useRecargas'
import SelectCatalogo from '../components/SelectCatalogo'
import RecargasFlota from '../components/RecargasFlota'
import CapturasPendientes from '../components/CapturasPendientes'
import { useCapturas } from '../hooks/useCapturas'
import ReporteValesSinUsarModal from '../components/ReporteValesSinUsarModal'

function todayIso() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function formatFecha(iso: string) {
  return new Date(`${iso.split('T')[0]}T12:00:00`).toLocaleDateString('es-MX', {
    day: '2-digit', month: 'short', year: 'numeric',
  })
}

function valeVehiculoLabel(v: ValeGasolina) {
  return `${v.marca} ${v.modelo} — ${v.serie}`
}

// ── Agrupado persona → vehículo ───────────────────────────────────────────────

type GrupoVehiculo = {
  key:        string
  vehiculoId: number
  label:      string
  placas:     string | null
  items:      ValeGasolina[]
}

type GrupoPersona = {
  key:       string
  label:     string
  total:     number
  vehiculos: GrupoVehiculo[]
}

// Agrupa los vales por quien los registró y, dentro de cada persona, por
// vehículo. Las personas y los vehículos van alfabéticos; los vales de cada
// vehículo, del más reciente al más antiguo (la fecha es "YYYY-MM-DD", así que
// ordena bien como texto y no hace falta construir Dates).
function agrupar(items: ValeGasolina[]): GrupoPersona[] {
  const personas = new Map<string, Map<number, ValeGasolina[]>>()

  for (const v of items) {
    if (!personas.has(v.creado_por)) personas.set(v.creado_por, new Map())
    const vehiculos = personas.get(v.creado_por)!
    if (!vehiculos.has(v.vehiculo_id)) vehiculos.set(v.vehiculo_id, [])
    vehiculos.get(v.vehiculo_id)!.push(v)
  }

  return [...personas.entries()]
    .sort((a, b) => a[0].localeCompare(b[0], 'es-MX'))
    .map(([persona, vehiculosMap]) => {
      const vehiculos: GrupoVehiculo[] = [...vehiculosMap.entries()]
        .map(([vehiculoId, vales]) => ({
          key:        `${persona}|${vehiculoId}`,
          vehiculoId,
          label:      valeVehiculoLabel(vales[0]),
          placas:     vales[0].placas,
          items:      [...vales].sort((a, b) =>
            a.fecha === b.fecha ? b.id - a.id : b.fecha.localeCompare(a.fecha)
          ),
        }))
        .sort((a, b) => a.label.localeCompare(b.label, 'es-MX'))

      return {
        key:   persona,
        label: persona,
        total: vehiculos.reduce((s, g) => s + g.items.length, 0),
        vehiculos,
      }
    })
}

// ── Formulario ────────────────────────────────────────────────────────────────

const FOLIO_MAX = 30

type ValeFormValues = {
  folio:        string
  conductor_id: string
  vehiculo_id:  string
  // '' = sin sucursal: un vale ANTIGUO al editar, o todavía sin elegir.
  sucursal_id:  string
  fecha:        string
}

// Los vales de antes de registrar la sucursal no la tienen (migración 057).
const SIN_SUCURSAL = 'ANTIGUO'

function ValeForm({
  initial, isPending, error, onSubmit, onCancel,
}: {
  // Al editar, el vehículo ya elegido puede no venir en los resultados de la
  // búsqueda; su etiqueta se pasa aparte para poder mostrarlo en el Select.
  initial?: ValeFormValues & {
    vehiculo_label: string; sucursal_label: string; creado_por: string
    /** Fecha de la recarga que lo gastó; null si sigue sin usarse. */
    recarga_fecha: string | null
  }
  isPending: boolean
  error: string | null
  onSubmit: (payload: ValeGasolinaPayload) => void
  onCancel: () => void
}) {
  const hoy = todayIso()
  const { user } = useAuth()
  const conQuery = useConductores()
  const conData = conQuery.data
  const esAlta = initial === undefined

  // A nombre de quién queda el vale. Por omisión, quien captura; pero a veces
  // el papel lo entregó otra persona y se lo pasa para que lo registre, y
  // entonces tiene que quedar a nombre de ella. Solo al dar de alta: después
  // `creado_por` ya no se edita.
  const cuentasQuery = useCuentasVale(esAlta)
  const miCorreo = user?.userDetails ?? ''
  const [creadoPor, setCreadoPor] = useState<string | null>(null)
  const creadorElegido = creadoPor ?? miCorreo
  const cuentas = useMemo(() => {
    const opts = (cuentasQuery.data?.data ?? [])
      .filter((c) => c.email.toLowerCase() !== miCorreo.toLowerCase())
      .map((c) => ({ value: c.email, label: c.nombre ? `${c.nombre} · ${c.email}` : c.email }))
    return miCorreo ? [{ value: miCorreo, label: `Yo · ${miCorreo}` }, ...opts] : opts
  }, [cuentasQuery.data, miCorreo])

  // Quien está acotado a una sucursal no la elige: el vale se entrega ahí y la
  // API se la pone aunque el cliente mande otra. Al editar tampoco la cambia.
  // Mientras no se sabe, el campo espera en vez de ofrecer una lista que
  // luego se ignoraría.
  const usuarioQuery = useUsuarioActual()
  const sucursalPropia = usuarioQuery.data?.data.sucursal_id ?? null
  const eligeSucursal = !usuarioQuery.isLoading && sucursalPropia == null
  const sucQuery = useSucursales()
  const sucursales = (sucQuery.data?.data ?? []).map((s) => ({
    value: String(s.id),
    label: s.nombre,
  }))
  const nombreSucursal = (id: number | null) =>
    sucQuery.data?.data.find((s) => s.id === id)?.nombre ?? (sucQuery.isLoading ? 'Cargando…' : '—')

  // Alta de chofer sin salir de aquí: el catálogo está en otra pantalla y salir
  // a darlo de alta costaba perder el vale a medio capturar.
  const [nuevoChoferOpen, setNuevoChoferOpen] = useState(false)

  // La flota puede pasar de los 100 vehículos que devuelve una página, así que
  // el Select busca contra la API en vez de filtrar una lista completa.
  const [vehiculoSearch, setVehiculoSearch] = useState('')
  const [debouncedSearch] = useDebouncedValue(vehiculoSearch, 300)
  const { data: vehData, isLoading: loadingVehiculos } =
    useVehiculos(1, debouncedSearch, undefined, undefined, 20)

  // Al elegir una opción, Mantine copia su etiqueta al texto de búsqueda, lo
  // que lanza otra consulta que normalmente ya no devuelve ese vehículo. Por
  // eso se guarda su etiqueta al momento de seleccionarlo: sin esto, la opción
  // de respaldo se quedaba sin nombre y el campo mostraba el id.
  const [etiquetaSeleccionado, setEtiquetaSeleccionado] =
    useState(initial?.vehiculo_label ?? '')

  const form = useForm<ValeFormValues>({
    initialValues: initial ?? {
      folio: '', conductor_id: '', vehiculo_id: '', sucursal_id: '', fecha: hoy,
    },
    validate: {
      folio: (v) => {
        if (!v.trim()) return 'Folio requerido'
        if (!CODIGO.test(v)) return 'Solo mayúsculas, números y guiones'
        // Un vale de antes de la regla puede quedarse con su folio; si se
        // escribe uno nuevo, ya va con el formato del talonario.
        if (v !== initial?.folio && !FOLIO_VALE.test(v)) return FOLIO_VALE_MENSAJE
        return null
      },
      conductor_id: (v) => (!v ? 'Chofer requerido' : null),
      vehiculo_id:  (v) => (!v ? 'Vehículo requerido' : null),
      // Al editar puede quedarse vacía: es un vale ANTIGUO al que nadie le
      // sabe la sucursal.
      sucursal_id:  (v) => (esAlta && eligeSucursal && !v ? 'Sucursal requerida' : null),
      fecha: (v) => {
        if (!v) return 'Fecha requerida'
        if (v > hoy) return 'No puede ser una fecha futura'
        return null
      },
    },
  })

  const conductores = (conData?.data ?? []).map((c) => ({
    value: String(c.id),
    label: c.nombre,
  }))

  // El vehículo seleccionado se conserva en las opciones aunque la búsqueda
  // activa ya no lo devuelva; si no, el Select se quedaría en blanco.
  const vehiculos = useMemo(() => {
    const opts = (vehData?.data ?? []).map(opcionVehiculo)
    const seleccionado = form.values.vehiculo_id
    if (seleccionado && !opts.some((o) => o.value === seleccionado)) {
      opts.unshift({ value: seleccionado, label: etiquetaSeleccionado })
    }
    return opts
  }, [vehData, form.values.vehiculo_id, etiquetaSeleccionado])

  function seleccionarVehiculo(id: string | null) {
    form.setFieldValue('vehiculo_id', id ?? '')
    const elegido = (vehData?.data ?? []).find((v) => String(v.id) === id)
    setEtiquetaSeleccionado(elegido ? vehiculoLabelCorto(elegido) : '')
  }

  // El chofer recién dado de alta queda seleccionado, que es para lo que se
  // abrió el alta desde aquí.
  function choferCreado(conductor: Conductor) {
    form.setFieldValue('conductor_id', String(conductor.id))
  }

  // ── Lo leído de la foto del vale ──
  //
  // Solo LLENA lo que sigue vacío; quien captura revisa contra el papel y
  // guarda. Chofer, unidad y sucursal solo vienen si la API encontró UNO en el
  // catálogo; si no, se dice qué decía el vale para buscarlo a mano.
  const [lectura, setLectura] = useState<{ avisos: string[]; error: string | null } | null>(null)

  function aplicarLectura(l: LecturaTicket) {
    if (l.contenido === 'ticket') {
      setLectura({ avisos: [], error: 'Esa es la foto del ticket de la bomba; para el vale, elige la foto del vale.' })
      return
    }
    const avisos = [...l.avisos]
    if (l.vale_folio && !form.values.folio) {
      // Con las letras tapadas solo se ve el número: no se completa el prefijo
      // a ciegas, porque cada sucursal tiene el suyo.
      if (FOLIO_VALE.test(l.vale_folio)) form.setFieldValue('folio', l.vale_folio)
      else avisos.push(`En el vale se lee el número ${l.vale_folio}, sin las letras: escribe el folio completo.`)
    }
    if (!form.values.conductor_id) {
      if (l.conductor_id != null) form.setFieldValue('conductor_id', String(l.conductor_id))
      else if (l.vale_chofer) avisos.push(`Chofer en el vale: ${l.vale_chofer}. Búscalo o dalo de alta.`)
    }
    if (!form.values.vehiculo_id) {
      if (l.vehiculo_id != null) {
        form.setFieldValue('vehiculo_id', String(l.vehiculo_id))
        setEtiquetaSeleccionado(l.vehiculo_label ?? '')
      } else {
        avisos.push('No se encontró la unidad por las placas o la serie del vale: elígela a mano.')
      }
    }
    if (eligeSucursal && !form.values.sucursal_id && l.sucursal_id != null) {
      form.setFieldValue('sucursal_id', String(l.sucursal_id))
    }
    const fecha = l.vale_fecha ?? l.fecha
    if (fecha && esAlta && form.values.fecha === hoy) form.setFieldValue('fecha', fecha)
    setLectura({ avisos, error: null })
  }

  return (
    <>
      <form
        onSubmit={form.onSubmit((v) => onSubmit({
          folio:        v.folio.trim(),
          conductor_id: parseInt(v.conductor_id, 10),
          vehiculo_id:  parseInt(v.vehiculo_id, 10),
          ...(eligeSucursal && v.sucursal_id ? { sucursal_id: parseInt(v.sucursal_id, 10) } : {}),
          fecha:        v.fecha,
          ...(esAlta && creadorElegido && creadorElegido !== miCorreo ? { creado_por: creadorElegido } : {}),
        }))}
      >
        <Stack gap="sm">
          {esAlta && (
            <Group justify="flex-end">
              <LeerTicketBoton
                label="Leer foto del vale"
                onLeido={aplicarLectura}
                onError={(m) => setLectura({ avisos: [], error: m })}
              />
            </Group>
          )}
          {lectura?.error && (
            <Alert color="red" p="xs" withCloseButton onClose={() => setLectura(null)}>
              <Text size="xs">{lectura.error}</Text>
            </Alert>
          )}
          {lectura && !lectura.error && (
            <Alert color={lectura.avisos.length ? 'yellow' : 'blue'} p="xs" withCloseButton onClose={() => setLectura(null)}>
              <Text size="xs">Se llenó con lo leído del vale. Revísalo contra el papel antes de guardar.</Text>
              {lectura.avisos.map((a, k) => <Text key={k} size="xs">• {a}</Text>)}
            </Alert>
          )}
          {/* El folio es el número impreso en el vale de papel: se captura, no
              se genera, y no se repite entre vales. */}
          <TextInput
            label="Folio"
            placeholder="Ej. TN-0001"
            description="Dos letras, guion y el número impreso en el vale"
            required
            value={form.values.folio}
            onChange={(e) => form.setFieldValue('folio', limpiarFolioVale(e.currentTarget.value, FOLIO_MAX))}
            error={form.errors.folio as string}
          />
          {esAlta ? (
            <Select
              label="Creado por"
              data={cuentas}
              value={creadorElegido || null}
              onChange={(v) => setCreadoPor(v ?? miCorreo)}
              allowDeselect={false}
              searchable
              nothingFoundMessage="Sin cuentas"
              disabled={cuentasQuery.isLoading}
              description={creadorElegido && creadorElegido !== miCorreo
                ? 'El vale queda a nombre de esa cuenta; la bitácora guarda que lo capturaste tú.'
                : 'Si te pasaron el vale de otra persona, elige su cuenta.'}
            />
          ) : (
            <TextInput
              label="Creado por"
              value={initial.creado_por}
              disabled
              description="Quien entregó el vale. No se edita."
            />
          )}
          <div>
            <SelectCatalogo
              estado={conQuery}
              nombre="choferes"
              label="Chofer"
              placeholder={conductores.length ? 'Selecciona un chofer' : 'No hay choferes registrados'}
              data={conductores}
              required
              nothingFoundMessage='Sin coincidencias: usa "Nuevo chofer"'
              {...form.getInputProps('conductor_id')}
            />
            {/* Todo el que entrega vales puede dar de alta al chofer que no
                está, el responsable incluido: si no, el vale se queda sin
                capturar hasta que alguien de oficina lo registre. */}
            <Button
              variant="subtle" size="compact-xs" mt={4} leftSection={<IconPlus size={12} />}
              onClick={() => setNuevoChoferOpen(true)}
            >
              Nuevo chofer
            </Button>
          </div>
          <Select
            label="Vehículo"
            placeholder="Busca por marca, modelo, serie o placas"
            data={vehiculos}
            searchable
            filter={sinFiltroLocal}
            renderOption={renderOpcionVehiculo}
            required
            searchValue={vehiculoSearch}
            onSearchChange={setVehiculoSearch}
            rightSection={loadingVehiculos ? <Loader size="xs" /> : undefined}
            nothingFoundMessage={loadingVehiculos ? 'Buscando…' : 'Sin resultados'}
            {...form.getInputProps('vehiculo_id')}
            onChange={seleccionarVehiculo}
          />
          {eligeSucursal ? (
            <SelectCatalogo
              estado={sucQuery}
              nombre="sucursales"
              label="Sucursal"
              placeholder={esAlta ? 'Selecciona la sucursal' : SIN_SUCURSAL}
              data={sucursales}
              required={esAlta}
              clearable={!esAlta}
              {...form.getInputProps('sucursal_id')}
            />
          ) : (
            <TextInput
              label="Sucursal"
              disabled
              value={
                usuarioQuery.isLoading ? 'Cargando…'
                  : esAlta ? nombreSucursal(sucursalPropia)
                  : initial.sucursal_label
              }
              description={esAlta ? 'Se asigna automáticamente con tu sucursal' : undefined}
            />
          )}
          <FechaInput
            label="Fecha"
            required
            maxDate={hoy}
            value={form.values.fecha}
            onChange={(d) => form.setFieldValue('fecha', d)}
            error={form.errors.fecha as string}
          />
          {/* Corregir un vale ya gastado corrige también su recarga: que no
              tome por sorpresa a quien solo quería arreglar el papel. */}
          {initial?.recarga_fecha && (
            <Alert color="blue" variant="light">
              <Text size="sm">
                Este vale ya se usó en la recarga del {formatFecha(initial.recarga_fecha)}.
                Si cambias el chofer o el vehículo, también se corrigen en esa recarga.
              </Text>
            </Alert>
          )}
          {error && <Alert color="red" title="Error">{error}</Alert>}
          <Group justify="flex-end" mt="xs">
            <Button variant="default" onClick={onCancel} disabled={isPending}>
              Cancelar
            </Button>
            <Button type="submit" loading={isPending}>
              Guardar
            </Button>
          </Group>
        </Stack>
      </form>

      {/* Fuera del <form>: el formulario del chofer es otro <form>, y anidarlos
          no es HTML válido — el submit de adentro dispararía el de afuera. */}
      <NuevoConductorModal
        opened={nuevoChoferOpen}
        onClose={() => setNuevoChoferOpen(false)}
        onCreated={choferCreado}
      />
    </>
  )
}

// ── Tabla de los vales de un vehículo ─────────────────────────────────────────

// Ni la persona ni el vehículo se repiten como columnas: ya los dice el
// encabezado del grupo que contiene esta tabla.
function ValesTabla({
  items, onEdit, onArchivar, onNavigateConductor,
}: {
  items: ValeGasolina[]
  onEdit: (v: ValeGasolina) => void
  onArchivar: (v: ValeGasolina) => void
  onNavigateConductor?: (id: number) => void
}) {
  // El vale se captura una vez; darlo por perdido es cosa de un editor, o del
  // responsable con los suyos. Corregirlo también es del editor, salvo el
  // practicante con los que él capturó.
  const { esAdmin, puedeArchivarVale, puedeCorregirCaptura } = usePermisos()
  const restaurarMut = useArchivarVale()

  return (
    <Table highlightOnHover verticalSpacing="xs">
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Folio</Table.Th>
          <Table.Th>Fecha</Table.Th>
          <Table.Th>Chofer</Table.Th>
          <Table.Th>Sucursal</Table.Th>
          <Table.Th>Qué pasó</Table.Th>
          <Table.Th style={{ width: 80 }} />
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {items.map((v) => {
          const est = ESTADO_VALE[v.estado]
          return (
            <Table.Tr key={v.id}>
              <Table.Td fw={500}>{v.folio}</Table.Td>
              <Table.Td>{formatFecha(v.fecha)}</Table.Td>
              <Table.Td fw={500}>
                {onNavigateConductor ? (
                  // Botón y no <a>: la navegación es por estado, no hay URL a la
                  // que apuntar, y así entra en el orden de tabulación.
                  <Anchor component="button" type="button" size="sm" fw={500}
                    onClick={() => onNavigateConductor(v.conductor_id)}>
                    {v.conductor}
                  </Anchor>
                ) : v.conductor}
              </Table.Td>
              <Table.Td>
                {v.sucursal ?? (
                  <Tooltip label="Registrado antes de que el vale llevara sucursal">
                    <Badge size="xs" variant="outline" color="gray">{SIN_SUCURSAL}</Badge>
                  </Tooltip>
                )}
              </Table.Td>
              <Table.Td>
                <Badge size="xs" variant="light" color={est.color}>{est.label}</Badge>
                {v.desde_factura_folio && (
                  <Tooltip label="El encargado no lo registró: se capturó al cuadrar la factura de la gasolinera">
                    <Badge size="xs" variant="light" color="grape" ml={4}>
                      Desde factura {v.desde_factura_folio}
                    </Badge>
                  </Tooltip>
                )}
                {/* Debajo, lo que la etiqueta no alcanza a decir: dónde se gastó,
                    cuánto lleva esperando, o por qué se canceló. */}
                {v.estado === 'usado' && v.recarga_fecha && (
                  <Text size="xs" c="dimmed">
                    {formatFecha(v.recarga_fecha)}
                    {v.recarga_gasolinera ? ` · ${v.recarga_gasolinera}` : ''}
                    {v.recarga_litros != null ? ` · ${v.recarga_litros} L` : ''}
                  </Text>
                )}
                {(v.estado === 'perdido' || v.estado === 'creado') && v.dias_sin_usar != null && (
                  <Text size="xs" c={v.estado === 'perdido' ? 'red' : 'dimmed'}>
                    {v.dias_sin_usar === 0
                      ? 'Entregado hoy'
                      : `${v.dias_sin_usar} día${v.dias_sin_usar === 1 ? '' : 's'} sin usarse`}
                  </Text>
                )}
                {v.estado === 'archivado' && (
                  <Text size="xs" c="dimmed">
                    {v.archivado_motivo ?? 'Sin motivo'}
                  </Text>
                )}
              </Table.Td>
              <Table.Td>
                <Group gap={4} justify="flex-end" wrap="nowrap">
                  {puedeCorregirCaptura(v.capturado_por) && v.estado !== 'archivado' && (
                    <ActionIcon variant="subtle" color="blue" size="sm"
                      aria-label="Editar" onClick={() => onEdit(v)}>
                      <IconPencil size={14} />
                    </ActionIcon>
                  )}
                  {/* Cancelar es para lo que se perdió: un vale usado no se
                      perdió, se gastó. Uno sin usar todavía puede aparecer esta
                      tarde, así que adelantarse a los tres días es del admin
                      (la API también lo impone). */}
                  {((puedeArchivarVale(v) && v.estado === 'perdido') || (esAdmin && v.estado === 'creado')) && (
                    <Tooltip label="Cancelar vale">
                      <ActionIcon variant="subtle" color="gray" size="sm"
                        aria-label={`Cancelar el vale ${v.folio}`}
                        onClick={() => onArchivar(v)}>
                        <IconArchive size={14} />
                      </ActionIcon>
                    </Tooltip>
                  )}
                  {puedeArchivarVale(v) && v.estado === 'archivado' && (
                    <Tooltip label="Apareció: quitar la cancelación">
                      <ActionIcon variant="subtle" color="teal" size="sm"
                        aria-label={`Quitar la cancelación del vale ${v.folio}`}
                        loading={restaurarMut.isPending && restaurarMut.variables?.id === v.id}
                        onClick={() => restaurarMut.mutate({ id: v.id, accion: 'restaurar' })}>
                        <IconArchiveOff size={14} />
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

// Encabezado de un grupo: nombre a la izquierda, conteo de vales a la derecha.
function ResumenGrupo({
  label, detalle, total, fw, onLabelClick,
}: {
  label:   string
  detalle: string
  total:   number
  fw:      number
  // Cuando se pasa, el nombre del grupo lleva a su ficha. El click no debe
  // llegar al Accordion.Control que lo contiene: ahí abriría o cerraría el
  // grupo además de navegar.
  onLabelClick?: () => void
}) {
  return (
    <Group justify="space-between" wrap="nowrap" pr="sm">
      <div>
        {onLabelClick ? (
          <Anchor component="button" type="button" size="sm" fw={fw}
            onClick={(e) => { e.stopPropagation(); onLabelClick() }}>
            {label}
          </Anchor>
        ) : (
          <Text size="sm" fw={fw}>{label}</Text>
        )}
        <Text size="xs" c="dimmed">{detalle}</Text>
      </div>
      <Badge variant="light" color="gray">
        {total} vale{total !== 1 ? 's' : ''}
      </Badge>
    </Group>
  )
}

// ── Página ────────────────────────────────────────────────────────────────────

export default function ValesGasolina({
  onNavigateVehiculo, onNavigateConductor,
}: {
  onNavigateVehiculo?: (id: number) => void
  onNavigateConductor?: (id: number) => void
}) {
  const [createOpen, setCreateOpen] = useState(false)
  const [reporteOpen, setReporteOpen] = useState(false)
  const [editVale, setEditVale]     = useState<ValeGasolina | null>(null)
  // El vale que se está dando por perdido. Se pregunta el motivo: dentro de un
  // mes, "archivado" a secas no le dice nada a nadie.
  const [archivando, setArchivando] = useState<ValeGasolina | null>(null)
  const [motivoArchivo, setMotivoArchivo] = useState('')
  const [busqueda, setBusqueda] = useState('')
  // Qué estados mostrar. Vacío = todos los vigentes, que es como se entra.
  //
  // Los archivados no se filtran, se PIDEN: la API no los manda salvo que se
  // le digan, porque son los que ya no hay que perseguir y dejarlos en la
  // lista de todos los días hace que la lista deje de mirarse. Por eso marcar
  // ese chip cambia la consulta y no solo el filtro.
  const [estados, setEstados] = useState<string[]>([])
  const verArchivados = estados.includes('archivado')

  const { data, isLoading, isError } = useValesGasolina(verArchivados)

  // La bandeja de fotos: la ven los que pueden subir fotos (la API se lo niega
  // al lector). El contador va en la pestaña para que se note sin abrirla.
  const { rol } = usePermisos()
  const veCapturas = ['admin', 'editor', 'practicante', 'responsable'].includes(rol ?? '')
  const capturasQuery = useCapturas(veCapturas)
  const capturasPendientes = capturasQuery.data?.length ?? 0

  const archivarMut = useArchivarVale()
  const createMut = useCreateValeGasolina()
  const updateMut = useUpdateValeGasolina()

  const todos = useMemo(() => data?.data ?? [], [data])

  // El filtro se aplica ANTES de agrupar: si se aplicara después quedarían
  // personas y vehículos con cero vales dentro, que es un encabezado que no
  // lleva a ninguna parte.
  const vales = useMemo(() => {
    const q = busqueda.trim().toLowerCase()
    return todos.filter((v) => {
      if (estados.length > 0 && !estados.includes(v.estado)) return false
      if (!q) return true
      return [
        v.folio, v.conductor, v.creado_por, v.placas,
        `${v.marca} ${v.modelo}`, v.serie, v.sucursal ?? SIN_SUCURSAL,
      ].some((t) => t?.toLowerCase().includes(q))
    })
  }, [todos, busqueda, estados])

  const personas = useMemo(() => agrupar(vales), [vales])
  // Los contadores cuentan sobre TODO lo traído y no sobre lo filtrado: son
  // para decidir qué filtrar, así que moverse con el filtro los volvería un
  // espejo de lo que ya se está viendo.
  const perdidos = todos.filter((v) => v.estado === 'perdido').length
  const sinUsar  = todos.filter((v) => v.estado === 'creado').length

  // Al entrar viene abierta la primera persona y su primer vehículo, para no
  // dejar la pantalla en puros encabezados cerrados.
  // `undefined` es "nadie lo ha tocado" y `null` es "lo cerraron a propósito":
  // si el null también cayera al primero, el grupo que viene abierto no se
  // podría cerrar y, cuando es el único, el click no hacía nada.
  const [personaAbierta, setPersonaAbierta] = useState<string | null | undefined>(undefined)
  const [vehiculoAbierto, setVehiculoAbierto] = useState<string | null | undefined>(undefined)
  // Si lo que estaba abierto se cae del filtro, se abre lo primero que sí
  // quedó: sin esto, filtrar dejaba la pantalla en puros encabezados cerrados
  // justo después de que alguien buscó algo.
  const persona = personaAbierta === null
    ? undefined
    : personas.find((p) => p.key === personaAbierta) ?? personas[0]
  const personaVisible = persona?.key ?? null
  const vehiculoVisible = vehiculoAbierto === null
    ? null
    : persona?.vehiculos.find((g) => g.key === vehiculoAbierto)?.key
      ?? persona?.vehiculos[0]?.key
      ?? null

  return (
    <>
      <Stack gap="md">
        <div>
          <Text size="xl" fw={600}>Vales de gasolina</Text>
          <Text size="sm" c="dimmed">Vales entregados a los choferes y las recargas hechas con ellos</Text>
        </div>

        <Tabs defaultValue="vales" keepMounted={false}>
          <Tabs.List>
            <Tabs.Tab value="vales">Vales</Tabs.Tab>
            <Tabs.Tab value="recargas">Recargas</Tabs.Tab>
            {veCapturas && (
              <Tabs.Tab
                value="pendientes"
                rightSection={capturasPendientes ? <Badge size="xs" circle>{capturasPendientes}</Badge> : undefined}
              >
                Fotos pendientes
              </Tabs.Tab>
            )}
          </Tabs.List>

          <Tabs.Panel value="vales" pt="md">
        <Stack gap="md">
        <Group justify="space-between" align="flex-end">
          {/* Lo perdido primero y en rojo: es lo único de esta pantalla que
              alguien tiene que salir a preguntar hoy. */}
          <Group gap="xs">
            {perdidos > 0 && (
              <Badge color="red" variant="filled" size="sm">
                {perdidos} perdido{perdidos === 1 ? '' : 's'}
              </Badge>
            )}
            {sinUsar > 0 && (
              <Badge color="blue" variant="light" size="sm">{sinUsar} sin usar</Badge>
            )}
            {vales.length > 0 && (
              <Text size="sm" c="dimmed">{vales.length} en total</Text>
            )}
          </Group>
          <Group gap="sm">
            <Button
              variant="light"
              leftSection={<IconReportAnalytics size={16} />}
              onClick={() => setReporteOpen(true)}
            >
              Reporte de sin usar
            </Button>
            <Button
              leftSection={<IconPlus size={16} />}
              onClick={() => setCreateOpen(true)}
            >
              Nuevo vale
            </Button>
          </Group>
        </Group>

        <Group gap="sm" align="center" wrap="wrap">
          <TextInput
            placeholder="Busca folio, chofer, vehículo, placas o sucursal"
            leftSection={<IconSearch size={14} />}
            value={busqueda}
            onChange={(e) => setBusqueda(e.currentTarget.value)}
            style={{ flex: 1, minWidth: 240, maxWidth: 380 }}
          />
          {/* Chips y no un Select: son cuatro, caben, y así se ve de un vistazo
              qué está filtrado sin desplegar nada. Múltiple porque "sin usar y
              perdidos" —todo lo que sigue debiendo gasolina— es una pregunta
              real. */}
          <Chip.Group multiple value={estados} onChange={setEstados}>
            <Group gap={6}>
              {ESTADOS_FILTRO.map((e) => (
                <Chip key={e} value={e} size="xs" variant="light"
                  color={ESTADO_VALE[e].color}>
                  {ESTADO_VALE[e].label}
                </Chip>
              ))}
            </Group>
          </Chip.Group>
          {(busqueda || estados.length > 0) && (
            <Button
              variant="subtle" size="compact-xs"
              onClick={() => { setBusqueda(''); setEstados([]) }}
            >
              Limpiar
            </Button>
          )}
        </Group>

        {isLoading ? (
          <Center py="xl"><Loader /></Center>
        ) : isError ? (
          <Alert color="red" title="Error al cargar">
            No se pudieron obtener los vales. Verifica la conexión.
          </Alert>
        ) : vales.length === 0 ? (
          <Center py="xl">
            <Text c="dimmed">
              {todos.length === 0
                ? 'No hay vales registrados.'
                : 'Ningún vale coincide con la búsqueda.'}
            </Text>
          </Center>
        ) : (
          <Accordion variant="separated" value={personaVisible}
            onChange={(v) => { setPersonaAbierta(v); setVehiculoAbierto(undefined) }}>
            {personas.map((p) => (
              <Accordion.Item key={p.key} value={p.key}>
                <Accordion.Control>
                  <ResumenGrupo
                    label={p.label}
                    detalle={`${p.vehiculos.length} vehículo${p.vehiculos.length !== 1 ? 's' : ''}`}
                    total={p.total}
                    fw={600}
                  />
                </Accordion.Control>
                <Accordion.Panel>
                  <Accordion variant="contained" value={vehiculoVisible} onChange={setVehiculoAbierto}>
                    {p.vehiculos.map((g) => (
                      <Accordion.Item key={g.key} value={g.key}>
                        <Accordion.Control>
                          <ResumenGrupo
                            label={g.label}
                            detalle={g.placas ?? 'Sin placas'}
                            total={g.items.length}
                            fw={500}
                            onLabelClick={onNavigateVehiculo
                              ? () => onNavigateVehiculo(g.vehiculoId)
                              : undefined}
                          />
                        </Accordion.Control>
                        <Accordion.Panel>
                          <ValesTabla
                            items={g.items}
                            onEdit={setEditVale}
                            onArchivar={(v) => {
                              setMotivoArchivo('')
                              archivarMut.reset()
                              setArchivando(v)
                            }}
                            onNavigateConductor={onNavigateConductor}
                          />
                        </Accordion.Panel>
                      </Accordion.Item>
                    ))}
                  </Accordion>
                </Accordion.Panel>
              </Accordion.Item>
            ))}
          </Accordion>
        )}
        </Stack>
          </Tabs.Panel>

          <Tabs.Panel value="recargas" pt="md">
            <RecargasFlota onNavigateVehiculo={onNavigateVehiculo} />
          </Tabs.Panel>

          {veCapturas && (
            <Tabs.Panel value="pendientes" pt="md">
              <CapturasPendientes />
            </Tabs.Panel>
          )}
        </Tabs>
      </Stack>

      <ReporteValesSinUsarModal opened={reporteOpen} onClose={() => setReporteOpen(false)} />

      {/* Cancelar el vale ("Dar por perdido" se confundía con el estado Perdido,
          que es solo el plazo vencido). Se pregunta el motivo porque es una
          decisión, no un hecho: dentro de un mes, quien lea "cancelado" a secas no va a saber
          si el papel se extravió, se mojó o el chofer lo tiró. */}
      <Modal
        opened={archivando !== null}
        onClose={() => setArchivando(null)}
        title="Cancelar el vale"
        centered
      >
        {archivando && (
          <Stack gap="sm">
            <Text size="sm">
              El vale <Text component="span" fw={600}>{archivando.folio}</Text>{' '}
              {archivando.dias_sin_usar === 0
                ? 'se entregó hoy'
                : `lleva ${archivando.dias_sin_usar} día${archivando.dias_sin_usar === 1 ? '' : 's'} sin usarse`}.
            </Text>
            {archivando.estado === 'creado' && (
              <Alert color="yellow" variant="light">
                Todavía está en plazo: el chofer aún puede cargarlo. Cancélalo solo si sabes que
                no se va a usar.
              </Alert>
            )}
            <Text size="xs" c="dimmed">
              No se borra: el folio se sigue resolviendo y la decisión queda firmada.
              Sale de la lista y deja de ofrecerse al capturar una recarga. Si aparece,
              se le quita la cancelación.
            </Text>
            <Textarea
              label="¿Qué pasó?"
              placeholder="Se extravió en la unidad, el chofer lo perdió…"
              data-autofocus
              rows={2}
              maxLength={200}
              value={motivoArchivo}
              onChange={(e) => setMotivoArchivo(e.currentTarget.value)}
            />
            {archivarMut.error && (
              <Alert color="red" title="Error">{(archivarMut.error as Error).message}</Alert>
            )}
            <Group justify="flex-end">
              <Button variant="default" onClick={() => setArchivando(null)}>Volver</Button>
              <Button
                color="orange"
                loading={archivarMut.isPending}
                onClick={() => archivarMut.mutate(
                  {
                    id: archivando.id,
                    accion: 'archivar',
                    ...(motivoArchivo.trim() ? { motivo: motivoArchivo.trim() } : {}),
                  },
                  { onSuccess: () => setArchivando(null) },
                )}
              >
                Cancelar vale
              </Button>
            </Group>
          </Stack>
        )}
      </Modal>

      {/* Modal: nuevo vale */}
      <Modal
        opened={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Nuevo vale de gasolina"
        centered
        size="md"
      >
        <ValeForm
          isPending={createMut.isPending}
          error={createMut.error ? (createMut.error as Error).message : null}
          onSubmit={(payload) =>
            createMut.mutate(payload, { onSuccess: () => setCreateOpen(false) })
          }
          onCancel={() => setCreateOpen(false)}
        />
      </Modal>

      {/* Modal: editar vale */}
      <Modal
        opened={editVale !== null}
        onClose={() => setEditVale(null)}
        title="Editar vale de gasolina"
        centered
        size="md"
      >
        {editVale && (
          <ValeForm
            initial={{
              folio:          editVale.folio,
              conductor_id:   String(editVale.conductor_id),
              vehiculo_id:    String(editVale.vehiculo_id),
              sucursal_id:    editVale.sucursal_id != null ? String(editVale.sucursal_id) : '',
              fecha:          editVale.fecha.split('T')[0],
              vehiculo_label: vehiculoLabelCorto(editVale),
              sucursal_label: editVale.sucursal ?? SIN_SUCURSAL,
              creado_por:     editVale.creado_por,
              recarga_fecha:  editVale.recarga_fecha,
            }}
            isPending={updateMut.isPending}
            error={updateMut.error ? (updateMut.error as Error).message : null}
            onSubmit={(payload) =>
              updateMut.mutate(
                { id: editVale.id, payload },
                { onSuccess: () => setEditVale(null) }
              )
            }
            onCancel={() => setEditVale(null)}
          />
        )}
      </Modal>
    </>
  )
}
