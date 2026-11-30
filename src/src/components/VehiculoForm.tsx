// Formulario de alta/edición de vehículos: los campos visibles y requeridos
// dependen del tipo (p. ej. ruta para tractocamiones, sucursal para camiones,
// pies para cajas de trailer). En edición el tipo no puede cambiarse.
import { useState, useEffect } from 'react'
import { useForm } from '@mantine/form'
import SelectCatalogo from './SelectCatalogo'
import {
  Stack, Grid, TextInput, NumberInput, Select, Divider,
  Badge, Text, Button, Group, Alert, Modal, Switch,
} from '@mantine/core'
import { FechaInput } from './FechaInput'
import type { TipoVehiculo, VehiculoRow, VehiculoCreatePayload, VehiculoUpdatePayload } from '../hooks/useVehiculos'
import { useCategoriasVehiculo } from '../hooks/useVehiculos'
import { useModelos } from '../hooks/useModelos'
import { useSucursales } from '../hooks/useSucursales'
import { useRutas } from '../hooks/useRutas'
import { useSeguros } from '../hooks/useSeguros'
import { usePermisosCirculacion } from '../hooks/usePermisosCirculacion'
import { CODIGO, limpiarCodigo, limpiarTextoSimple, KM_MAX, validarKm } from '../lib/validaciones'
import { useOpcionesTexto } from '../hooks/useOpcionesTexto'
import { hoyIso } from '../lib/fechas'
import { llevaPermiso, llevaSeguro } from '../lib/tipoVehiculo'

const TIPO_META: Record<TipoVehiculo, { label: string; color: string }> = {
  camion:       { label: 'Unidad de reparto', color: 'blue'   },
  tractocamion: { label: 'Unidad de translado', color: 'violet' },
  caja_trailer: { label: 'Caja de trailer',  color: 'orange' },
  utilitario:   { label: 'Vehículo utilitario',color: 'teal'   },
  montacargas:  { label: 'Montacargas',      color: 'yellow' },
}

const TIPOS_OPTIONS = Object.entries(TIPO_META).map(([v, m]) => ({ value: v, label: m.label }))

// Los únicos tipos que pagan tenencia. Tractocamiones, cajas de trailer y
// montacargas no, por eso el bloque no se les muestra. Espeja TIPOS_CON_TENENCIA
// del backend, que es quien lo rechaza si se manda de todos modos.
const TIPOS_CON_TENENCIA: TipoVehiculo[] = ['camion', 'utilitario']

const COMBUSTIBLES = ['Diesel', 'Gasolina', 'Gas LP', 'Gas Natural', 'Eléctrico'].map((c) => ({ value: c, label: c }))
const STATUSES     = ['Activo', 'Inactivo', 'Taller', 'Baja'].map((s) => ({ value: s, label: s }))

// La opción de "sucursal" de las unidades que rotan entre patios. No es una
// sucursal del catálogo —ver la migración 068—: viaja como `sucursal_multiple`
// y la unidad se queda sin sucursal.
const SUCURSAL_MULTIPLE = 'multiple'

type FormVals = {
  tipo:         TipoVehiculo | ''
  modelo_id:    string
  serie:        string
  placas:       string
  categoria:    string
  uso_personal: boolean
  combustible:  string
  kilometraje:  number | string
  status:       string
  ubicacion:    string
  sucursal_id:  string
  tonelaje:     number | string
  tenencia_expiracion: string
  ruta_id:      string
  pies:         number | string
  fecha_compra: string
  seguro_id:    string
  permiso_id:   string
}

function init(v?: VehiculoRow): FormVals {
  return {
    tipo:         v?.tipo        ?? '',
    modelo_id:    v?.modelo_id   != null ? String(v.modelo_id)   : '',
    serie:        v?.serie       ?? '',
    placas:       v?.placas      ?? '',
    categoria:    v?.categoria   ?? '',
    uso_personal: v?.uso_personal ?? false,
    combustible:  v?.combustible ?? '',
    kilometraje:  v?.kilometraje ?? '',
    status:       v?.status      ?? '',
    ubicacion:    v?.ubicacion   ?? '',
    sucursal_id:  v?.sucursal_multiple ? SUCURSAL_MULTIPLE
                : v?.sucursal_id != null ? String(v.sucursal_id) : '',
    tonelaje:     v?.tonelaje    ?? '',
    tenencia_expiracion: v?.tenencia_expiracion ? v.tenencia_expiracion.split('T')[0] : '',
    ruta_id:      v?.ruta_id     != null ? String(v.ruta_id)     : '',
    pies:         v?.pies        ?? '',
    fecha_compra: v?.fecha_compra ? v.fecha_compra.split('T')[0] : '',
    seguro_id:    v?.seguro_id   != null ? String(v.seguro_id)   : '',
    permiso_id:   v?.permiso_id  != null ? String(v.permiso_id)  : '',
  }
}

function needsField(tipo: TipoVehiculo | '', check: 'combustible' | 'status' | 'km' | 'sucursal' | 'ruta' | 'tonelaje' | 'pies' | 'ubicacion' | 'placas' | 'seguro' | 'permiso') {
  const t = tipo
  if (check === 'seguro')      return t !== '' && llevaSeguro(t)
  if (check === 'permiso')     return t !== '' && llevaPermiso(t)
  if (check === 'placas')      return t !== '' && t !== 'montacargas'
  if (check === 'combustible') return t === 'camion' || t === 'tractocamion' || t === 'utilitario' || t === 'montacargas'
  if (check === 'status')      return t === 'camion' || t === 'tractocamion' || t === 'caja_trailer' || t === 'utilitario' || t === 'montacargas'
  if (check === 'km')          return t === 'camion' || t === 'tractocamion' || t === 'utilitario'
  if (check === 'sucursal')    return t === 'camion' || t === 'montacargas' || t === 'utilitario'
  if (check === 'ruta')        return t === 'tractocamion' || t === 'caja_trailer'
  if (check === 'tonelaje')    return t === 'tractocamion'
  if (check === 'pies')        return t === 'caja_trailer'
  // El utilitario ya no: su lugar es la sucursal (migración 068).
  if (check === 'ubicacion')   return t === 'camion' || t === 'montacargas'
  return false
}

export interface VehiculoFormProps {
  initial?:   VehiculoRow
  isPending:  boolean
  error:      string | null
  onSubmit:   (payload: VehiculoCreatePayload | VehiculoUpdatePayload, tipo: TipoVehiculo) => void
  onCancel:   () => void
  // Al crear desde la ficha de un modelo: el modelo viene fijado y no se puede cambiar.
  lockedModeloId?: number
}

export function VehiculoForm({ initial, isPending, error, onSubmit, onCancel, lockedModeloId }: VehiculoFormProps) {
  const isEdit = !!initial
  // De los catálogos se guarda el resultado entero, no solo `data`: con
  // internet lento hace falta poder decir si la lista viene en camino o si se
  // cayó, porque las dos cosas se ven igual —el selector vacío—.
  const modelosQuery    = useModelos()
  const sucursalesQuery = useSucursales()
  const rutasQuery      = useRutas()
  const segurosQuery    = useSeguros()
  const permisosQuery   = usePermisosCirculacion()
  const categoriasQuery = useCategoriasVehiculo()
  const categoriasData = categoriasQuery.data
  const modelosData    = modelosQuery.data
  const sucursalesData = sucursalesQuery.data
  const rutasData      = rutasQuery.data
  const segurosData    = segurosQuery.data
  const permisosData   = permisosQuery.data

  const modelosOpts   = (modelosData?.data   ?? []).map((m) => ({ value: String(m.id), label: `${m.marca} ${m.nombre}${m.anio ? ` ${m.anio}` : ''}` }))
  const sucursalesOpts = [
    ...(sucursalesData?.data ?? []).map((s) => ({ value: String(s.id), label: s.nombre })),
    { value: SUCURSAL_MULTIPLE, label: 'Múltiple (rota entre sucursales)' },
  ]
  const rutasOpts      = (rutasData?.data      ?? []).map((r) => ({ value: String(r.id), label: r.nombre }))
  // Las pólizas terminadas no se ofrecen: se archivaron porque ya no cubren a
  // nadie, y asignar una dejaría a la unidad con un seguro que no asegura. La
  // que ya trae puesta sí se conserva en la lista, o al abrir el formulario el
  // selector saldría vacío y guardar le borraría el dato sin avisar.
  const segurosOpts    = (segurosData?.data ?? [])
    .filter((s) => s.terminado_en == null || s.id === initial?.seguro_id)
    .map((s) => ({ value: String(s.id), label: `${s.poliza} — ${s.compania}` }))
  const permisosOpts   = (permisosData?.data   ?? []).map((p) => ({ value: String(p.id), label: `${p.zona_circulacion} (expira ${p.fecha_expiracion})` }))

  const form = useForm<FormVals>({
    initialValues: {
      ...init(initial),
      ...(lockedModeloId != null ? { modelo_id: String(lockedModeloId) } : {}),
    },
    validate: {
      tipo:        (v) => !isEdit && !v ? 'Requerido' : null,
      modelo_id:   (v) => !v ? 'Requerido' : null,
      serie: (v) =>
        !v.trim() ? 'Requerido' :
        v.length > 20 ? 'Máximo 20 caracteres' :
        !CODIGO.test(v.trim()) ? 'Solo mayúsculas, números y guiones' : null,
      placas: (v, vals) =>
        needsField(vals.tipo, 'placas') && !v.trim() ? 'Requerido' :
        !v.trim() ? null :
        v.length > 10 ? 'Máximo 10 caracteres' :
        !CODIGO.test(v.trim()) ? 'Solo mayúsculas, números y guiones' : null,
      fecha_compra: (v) => !v ? 'Requerido' : null,
      combustible: (v, vals) => needsField(vals.tipo, 'combustible') && !v ? 'Requerido' : null,
      status:      (v, vals) => needsField(vals.tipo, 'status')      && !v ? 'Requerido' : null,
      sucursal_id: (v, vals) => needsField(vals.tipo, 'sucursal')    && !v ? 'Requerido' : null,
      ruta_id:     (v, vals) => needsField(vals.tipo, 'ruta')        && !v ? 'Requerido' : null,
      tonelaje:    (v, vals) => needsField(vals.tipo, 'tonelaje')    && (v === '' || v === null) ? 'Requerido' : null,
      pies:        (v, vals) => needsField(vals.tipo, 'pies')        && (v === '' || v === null) ? 'Requerido' : null,
      // Al dar de alta es opcional: una unidad nueva arranca en cero, y exigir
      // el dato solo lograba que se tecleara cualquier cosa con tal de guardar.
      // Al editar es obligatorio solo si la unidad ya traía lectura: ahí el
      // campo tiene el odómetro real y vaciarlo lo regresaría a cero sin que
      // nadie lo pidiera. Si no traía ninguna, vacío se guarda como 0.
      kilometraje: (v, vals) =>
        isEdit && initial!.kilometraje != null && needsField(vals.tipo, 'km') && (v === '' || v === null) ? 'Requerido' :
        validarKm(v),
    },
  })

  // El modelo puede restringir qué tipos de vehículo genera. Vacío = todos.
  const selectedModeloId = lockedModeloId != null
    ? lockedModeloId
    : (form.values.modelo_id ? parseInt(form.values.modelo_id) : null)
  const selectedModelo = modelosData?.data.find((m) => m.id === selectedModeloId)

  // Las categorías ya escritas en la flota más la que se esté tecleando,
  // ofrecida para crearla al vuelo. Mismo mecanismo que la compañía de un
  // seguro o la categoría de una incidencia.
  const { options: categoriaOptions, setSearch: setCategoriaSearch } =
    useOpcionesTexto(
      categoriasData?.data, form.values.categoria, initial?.categoria,
      (v) => `+ Crear categoría "${v}"`,
    )
  const tiposPermitidos = selectedModelo?.tipos_permitidos ?? []
  const tiposOptions = tiposPermitidos.length > 0
    ? TIPOS_OPTIONS.filter((o) => tiposPermitidos.includes(o.value as TipoVehiculo))
    : TIPOS_OPTIONS

  // Si al cambiar de modelo el tipo elegido deja de estar permitido, se limpia.
  useEffect(() => {
    if (isEdit) return
    if (tiposPermitidos.length > 0 && form.values.tipo && !tiposPermitidos.includes(form.values.tipo as TipoVehiculo)) {
      form.setFieldValue('tipo', '')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedModeloId, tiposPermitidos.join(',')])

  const tipo = (isEdit ? initial!.tipo : form.values.tipo) as TipoVehiculo | ''

  // Editar el vehículo puede bajar el kilometraje (igual que un chequeo; el
  // resto pasa por avanzarKilometraje en la API, que solo sube), así que se
  // confirma.
  const [pendingVals, setPendingVals] = useState<FormVals | null>(null)
  const kmPrevio = isEdit && needsField(tipo, 'km') && initial!.kilometraje != null
    ? Number(initial!.kilometraje)
    : null

  function handleSubmit(vals: FormVals) {
    const kmNuevo = Number(vals.kilometraje)
    if (kmPrevio != null && !isNaN(kmNuevo) && kmNuevo < kmPrevio) {
      setPendingVals(vals)
      return
    }
    submit(vals)
  }

  function submit(vals: FormVals) {
    const t = (isEdit ? initial!.tipo : vals.tipo) as TipoVehiculo

    // Vacío es "no lo capturaron" y se manda 0: una unidad sin lectura arranca
    // en cero. Al editar una que ya tenía lectura no llega vacío, porque ahí la
    // validación lo exige.
    //
    // Al editar, solo viaja si cambió: el odómetro lo mueven las recargas, los
    // servicios y los chequeos mientras el formulario está abierto, y mandar el
    // valor con el que se abrió lo regresaría sin que nadie lo pidiera (y sin
    // pasar por la confirmación de baja, que compara contra ese mismo valor).
    const kmCapturado = vals.kilometraje === '' || vals.kilometraje === null
      ? 0
      : Number(vals.kilometraje)
    const kmSinCambio = isEdit && kmCapturado === Number(initial!.kilometraje ?? 0)
    const km = kmSinCambio ? {} : { kilometraje: kmCapturado }
    // El seguro y el permiso solo viajan para los tipos que los llevan: si
    // alguien eligió una póliza y luego cambió el tipo a caja de trailer, el
    // valor sigue en el formulario pero no debe mandarse — la API lo rechaza.
    const base = {
      modelo_id:    parseInt(vals.modelo_id),
      serie:        vals.serie,
      placas:       vals.placas.trim() || null,
      categoria:    vals.categoria.trim() || null,
      uso_personal: vals.uso_personal,
      fecha_compra: vals.fecha_compra || null,
      ...(llevaSeguro(t)  ? { seguro_id:  vals.seguro_id  ? parseInt(vals.seguro_id)  : null } : {}),
      ...(llevaPermiso(t) ? { permiso_id: vals.permiso_id ? parseInt(vals.permiso_id) : null } : {}),
    }

    // Una sucursal, o ninguna porque rota entre todas. Se manda la marca en los
    // dos casos: al editar, elegir una sucursal le quita lo múltiple.
    const sucursal = vals.sucursal_id === SUCURSAL_MULTIPLE
      ? { sucursal_multiple: true }
      : { sucursal_id: parseInt(vals.sucursal_id), sucursal_multiple: false }

    // Campos que aplican según el tipo de vehículo (el else final cubre 'utilitario')
    let extra: Record<string, unknown>
    if (t === 'camion') {
      extra = {
        combustible: vals.combustible,
        ...km,
        status:      vals.status,
        ubicacion:   vals.ubicacion || null,
        ...sucursal,
        tenencia_expiracion: vals.tenencia_expiracion || null,
      }
    } else if (t === 'tractocamion') {
      extra = {
        tonelaje:    Number(vals.tonelaje),
        combustible: vals.combustible,
        ...km,
        status:      vals.status,
        ruta_id:     parseInt(vals.ruta_id),
      }
    } else if (t === 'caja_trailer') {
      extra = {
        pies:    Number(vals.pies),
        status:  vals.status,
        ruta_id: parseInt(vals.ruta_id),
      }
    } else if (t === 'montacargas') {
      extra = {
        combustible: vals.combustible,
        ubicacion:   vals.ubicacion || null,
        status:      vals.status,
        ...sucursal,
      }
    } else {
      // Sin `ubicacion`: el utilitario ya no la captura, y mandarla vacía
      // borraría la que traía de antes.
      extra = {
        combustible: vals.combustible,
        ...sucursal,
        status:      vals.status,
        ...km,
        tenencia_expiracion: vals.tenencia_expiracion || null,
      }
    }

    if (isEdit) {
      onSubmit({ ...base, ...extra } as VehiculoUpdatePayload, t)
    } else {
      onSubmit({ tipo: t, ...base, ...extra } as VehiculoCreatePayload, t)
    }
  }

  const tipoMeta = tipo ? TIPO_META[tipo] : null

  // Al crear, el formulario arranca solo con el modelo: es lo que decide qué
  // tipos de vehículo se pueden elegir después, así que pedirlo primero evita
  // presentar de golpe campos que todavía no aplican. Al editar (o si el modelo
  // viene fijado desde su ficha) ya hay modelo y se muestra todo.
  const mostrarResto = isEdit || !!form.values.modelo_id

  return (
    <form onSubmit={form.onSubmit(handleSubmit)}>
      <Stack gap="sm">
        {error && <Alert color="red" title="Error">{error}</Alert>}

        <SelectCatalogo
          estado={modelosQuery}
          nombre="modelos"
          label="Marca / Modelo"
          placeholder="Selecciona un modelo"
          data={modelosOpts}
          searchable={lockedModeloId == null}
          disabled={lockedModeloId != null}
          description={lockedModeloId != null ? 'Fijado por el modelo desde el que se está creando.' : undefined}
          required
          nothingFoundMessage="Sin resultados"
          {...form.getInputProps('modelo_id')}
        />

        {!mostrarResto && (
          <Text size="sm" c="dimmed">
            Elige el modelo para capturar el resto de los datos.
          </Text>
        )}

        {mostrarResto && (
        <>
        {/* Tipo */}
        {isEdit ? (
          <Group gap="xs" align="center">
            <Text size="sm" fw={500} c="dimmed">Tipo:</Text>
            <Badge color={tipoMeta?.color} variant="light">{tipoMeta?.label}</Badge>
          </Group>
        ) : (
          <Select
            label="Tipo de vehículo"
            placeholder="Selecciona un tipo"
            data={tiposOptions}
            description={tiposPermitidos.length > 0 ? 'Limitado por los tipos permitidos del modelo.' : undefined}
            required
            {...form.getInputProps('tipo')}
          />
        )}

        {/* Campos comunes */}
        <Grid>
          <Grid.Col span={tipo === 'montacargas' ? 12 : 6}>
            <TextInput
              label="No. de serie" placeholder="Serie" required
              maxLength={20} spellCheck={false}
              styles={{ input: { textTransform: 'uppercase' } }}
              {...form.getInputProps('serie')}
              onChange={(e) => form.setFieldValue('serie', limpiarCodigo(e.currentTarget.value, 20))}
            />
          </Grid.Col>
          {tipo !== 'montacargas' && (
            <Grid.Col span={6}>
              <TextInput
                label="Placas" placeholder="Ej. ABC-123-A" required
                maxLength={10} spellCheck={false}
                styles={{ input: { textTransform: 'uppercase' } }}
                {...form.getInputProps('placas')}
                onChange={(e) => form.setFieldValue('placas', limpiarCodigo(e.currentTarget.value, 10))}
              />
            </Grid.Col>
          )}
        </Grid>

        {/* Informativa: no cambia ninguna regla, solo nombra a la unidad como
            se le dice en el patio. Sin catálogo detrás —se escribe y queda
            disponible para la siguiente—, igual que la compañía de un seguro. */}
        <SelectCatalogo
          estado={categoriasQuery}
          nombre="categorías"
          creable
          label="Categoría"
          placeholder="Opcional — ej. torton, rabon, camioneta"
          description="Cómo se le dice a esta unidad. No afecta seguros ni mantenimiento."
          data={categoriaOptions}
          clearable
          nothingFoundMessage="Escribe para crear una categoría"
          onSearchChange={(v) => setCategoriaSearch(limpiarTextoSimple(v, 60))}
          value={form.values.categoria || null}
          onChange={(v) => { form.setFieldValue('categoria', v ?? ''); setCategoriaSearch('') }}
        />

        {/* Autos personales a los que la empresa les paga la gasolina: están
            para que sus recargas cuadren con las facturas, y nada más. */}
        <Switch
          label="Vehículo personal (no es de la flotilla)"
          description="Se registran sus recargas y vales para cuadrar las facturas de gasolina, pero no entra en gráficos, análisis de costos ni costo por gasolinera, y no se le piden seguro, tenencia, chequeos ni servicios."
          {...form.getInputProps('uso_personal', { type: 'checkbox' })}
        />

        <FechaInput
          label="Fecha de compra"
          required
          maxDate={hoyIso()}
          value={form.values.fecha_compra}
          onChange={(d) => form.setFieldValue('fecha_compra', d)}
          error={form.errors.fecha_compra}
        />

        {/* Las cajas de trailer no se aseguran, y el permiso de circulación solo
            lo llevan reparto y utilitarios: donde no aplica, el campo no existe
            (tampoco la columna en la base). */}
        {needsField(tipo, 'seguro') && (
          <SelectCatalogo
            estado={segurosQuery}
            nombre="seguros"
            label="Seguro"
            placeholder="Sin seguro asignado"
            data={segurosOpts}
            clearable
            nothingFoundMessage="No hay seguros — regístralos en Catálogos → Seguros"
            {...form.getInputProps('seguro_id')}
          />
        )}

        {needsField(tipo, 'permiso') && (
          <SelectCatalogo
            estado={permisosQuery}
            nombre="permisos"
            label="Permiso de circulación"
            placeholder="Sin permiso asignado"
            data={permisosOpts}
            clearable
            nothingFoundMessage="No hay permisos — regístralos en Catálogos → Permisos"
            {...form.getInputProps('permiso_id')}
          />
        )}

        {/* Campos condicionales — camion */}
        {(tipo === 'camion') && (
          <>
            <Divider label="Datos de la unidad de reparto" labelPosition="left" />
            <Grid>
              <Grid.Col span={6}>
                <Select label="Combustible" data={COMBUSTIBLES} placeholder="Tipo" required {...form.getInputProps('combustible')} />
              </Grid.Col>
              <Grid.Col span={6}>
                <Select label="Status" data={STATUSES} placeholder="Estado" required {...form.getInputProps('status')} />
              </Grid.Col>
              <Grid.Col span={6}>
                <NumberInput decimalScale={1}
                  label="Kilometraje" placeholder="0" min={0} max={KM_MAX} required={isEdit && initial!.kilometraje != null}
                  description={isEdit && initial!.kilometraje != null ? undefined : 'Opcional. Si lo dejas vacío, se guarda 0.'}
                  thousandSeparator="," allowNegative={false} clampBehavior="strict"
                  {...form.getInputProps('kilometraje')}
                />
              </Grid.Col>
              <Grid.Col span={6}>
                <SelectCatalogo estado={sucursalesQuery} nombre="sucursales" label="Sucursal" data={sucursalesOpts} placeholder="Sucursal" required nothingFoundMessage="Sin resultados" description={form.values.sucursal_id === SUCURSAL_MULTIPLE ? 'La ve cualquier responsable y no sale en el recorrido de ninguna sucursal: se busca y se agrega.' : undefined} {...form.getInputProps('sucursal_id')} />
              </Grid.Col>
              <Grid.Col span={12}>
                <TextInput label="Ubicación" placeholder="Ubicación actual (opcional)" {...form.getInputProps('ubicacion')} />
              </Grid.Col>
            </Grid>
          </>
        )}

        {/* Campos condicionales — tractocamion */}
        {(tipo === 'tractocamion') && (
          <>
            <Divider label="Datos de la unidad de translado" labelPosition="left" />
            <Grid>
              <Grid.Col span={4}>
                <NumberInput label="Tonelaje" placeholder="Ej. 20" min={1} required {...form.getInputProps('tonelaje')} />
              </Grid.Col>
              <Grid.Col span={4}>
                <Select label="Combustible" data={COMBUSTIBLES} placeholder="Tipo" required {...form.getInputProps('combustible')} />
              </Grid.Col>
              <Grid.Col span={4}>
                <Select label="Status" data={STATUSES} placeholder="Estado" required {...form.getInputProps('status')} />
              </Grid.Col>
              <Grid.Col span={6}>
                <NumberInput decimalScale={1}
                  label="Kilometraje" placeholder="0" min={0} max={KM_MAX} required={isEdit && initial!.kilometraje != null}
                  description={isEdit && initial!.kilometraje != null ? undefined : 'Opcional. Si lo dejas vacío, se guarda 0.'}
                  thousandSeparator="," allowNegative={false} clampBehavior="strict"
                  {...form.getInputProps('kilometraje')}
                />
              </Grid.Col>
              <Grid.Col span={6}>
                <SelectCatalogo estado={rutasQuery} nombre="traslados" label="Translado" data={rutasOpts} placeholder="Translado asignado" required nothingFoundMessage="Sin resultados" {...form.getInputProps('ruta_id')} />
              </Grid.Col>
            </Grid>
          </>
        )}

        {/* Campos condicionales — caja_trailer */}
        {(tipo === 'caja_trailer') && (
          <>
            <Divider label="Datos de la caja" labelPosition="left" />
            <Grid>
              <Grid.Col span={6}>
                <NumberInput label="Capacidad (pies)" placeholder="Ej. 53" min={1} required {...form.getInputProps('pies')} />
              </Grid.Col>
              <Grid.Col span={6}>
                <Select label="Status" data={STATUSES} placeholder="Estado" required {...form.getInputProps('status')} />
              </Grid.Col>
              <Grid.Col span={12}>
                <SelectCatalogo estado={rutasQuery} nombre="traslados" label="Translado" data={rutasOpts} placeholder="Translado asignado" required nothingFoundMessage="Sin resultados" {...form.getInputProps('ruta_id')} />
              </Grid.Col>
            </Grid>
          </>
        )}

        {/* Campos condicionales — montacargas */}
        {(tipo === 'montacargas') && (
          <>
            <Divider label="Datos del montacargas" labelPosition="left" />
            <Grid>
              <Grid.Col span={6}>
                <Select label="Combustible" data={COMBUSTIBLES} placeholder="Tipo" required {...form.getInputProps('combustible')} />
              </Grid.Col>
              <Grid.Col span={6}>
                <Select label="Status" data={STATUSES} placeholder="Estado" required {...form.getInputProps('status')} />
              </Grid.Col>
              <Grid.Col span={6}>
                <SelectCatalogo estado={sucursalesQuery} nombre="sucursales" label="Sucursal" data={sucursalesOpts} placeholder="Sucursal" required nothingFoundMessage="Sin resultados" description={form.values.sucursal_id === SUCURSAL_MULTIPLE ? 'La ve cualquier responsable y no sale en el recorrido de ninguna sucursal: se busca y se agrega.' : undefined} {...form.getInputProps('sucursal_id')} />
              </Grid.Col>
              <Grid.Col span={6}>
                <TextInput label="Ubicación" placeholder="Ubicación actual (opcional)" {...form.getInputProps('ubicacion')} />
              </Grid.Col>
            </Grid>
          </>
        )}

        {/* Campos condicionales — utilitario */}
        {(tipo === 'utilitario') && (
          <>
            <Divider label="Datos del vehículo" labelPosition="left" />
            <Grid>
              <Grid.Col span={6}>
                <Select label="Combustible" data={COMBUSTIBLES} placeholder="Tipo" required {...form.getInputProps('combustible')} />
              </Grid.Col>
              <Grid.Col span={6}>
                <Select label="Status" data={STATUSES} placeholder="Estado" required {...form.getInputProps('status')} />
              </Grid.Col>
              <Grid.Col span={6}>
                <NumberInput decimalScale={1}
                  label="Kilometraje" placeholder="0" min={0} max={KM_MAX} required={isEdit && initial!.kilometraje != null}
                  description={isEdit && initial!.kilometraje != null ? undefined : 'Opcional. Si lo dejas vacío, se guarda 0.'}
                  thousandSeparator="," allowNegative={false} clampBehavior="strict"
                  {...form.getInputProps('kilometraje')}
                />
              </Grid.Col>
              <Grid.Col span={6}>
                <SelectCatalogo estado={sucursalesQuery} nombre="sucursales" label="Sucursal" data={sucursalesOpts} placeholder="Sucursal" required nothingFoundMessage="Sin resultados" description={form.values.sucursal_id === SUCURSAL_MULTIPLE ? 'La ve cualquier responsable y no sale en el recorrido de ninguna sucursal: se busca y se agrega.' : undefined} {...form.getInputProps('sucursal_id')} />
              </Grid.Col>
            </Grid>
          </>
        )}

        {/* Tenencia: un solo bloque para los dos tipos que la pagan, en vez de
            repetir el campo en cada rama. Solo la fecha: no tiene folio. */}
        {tipo && TIPOS_CON_TENENCIA.includes(tipo) && (
          <>
            <Divider label="Tenencia" labelPosition="left" />
            <Grid>
              <Grid.Col span={6}>
                <FechaInput
                  label="Expira"
                  clearable
                  value={form.values.tenencia_expiracion}
                  onChange={(d) => form.setFieldValue('tenencia_expiracion', d)}
                  error={form.errors.tenencia_expiracion as string}
                />
              </Grid.Col>
            </Grid>
          </>
        )}

        </>
        )}

        <Group justify="flex-end" mt="xs">
          <Button variant="default" onClick={onCancel} disabled={isPending}>Cancelar</Button>
          <Button type="submit" loading={isPending} disabled={!tipo}>
            {isEdit ? 'Guardar cambios' : 'Crear vehículo'}
          </Button>
        </Group>
      </Stack>

      <Modal
        opened={pendingVals !== null}
        onClose={() => setPendingVals(null)}
        title="¿Disminuir el kilometraje?"
        centered
      >
        <Stack gap="md">
          <Text size="sm">
            El kilometraje registrado es{' '}
            <Text span fw={700}>{kmPrevio?.toLocaleString('es-MX')} km</Text> y lo estás
            bajando a{' '}
            <Text span fw={700}>{Number(pendingVals?.kilometraje ?? 0).toLocaleString('es-MX')} km</Text>.
          </Text>
          <Text size="sm" c="dimmed">
            El kilometraje normalmente solo avanza. Corrígelo solo si el valor anterior
            se capturó por error.
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setPendingVals(null)} disabled={isPending}>
              Cancelar
            </Button>
            <Button
              color="orange"
              loading={isPending}
              onClick={() => {
                const vals = pendingVals!
                setPendingVals(null)
                submit(vals)
              }}
            >
              Sí, disminuir
            </Button>
          </Group>
        </Stack>
      </Modal>
    </form>
  )
}
