// Bandeja de capturas de recarga: la pestaña "Pendientes" de Vales de gasolina.
//
// Las fotos de ticket y vale entran aquí antes de ser recarga, porque el vale
// puede no estar registrado todavía (el encargado tarda un día, rara vez dos).
// Cada foto se lee al subirla y se liga sola a su vale por el número, también
// cuando el vale se registra después. Las de un mismo vale se revisan juntas y
// se aprueban como UNA recarga, por el formulario de siempre.
//
// Suben fotos los que registran recargas; aprueban, corrigen y descartan el
// editor, el responsable y el admin.
import { useMemo, useRef, useState } from 'react'
import {
  Stack, Group, Text, Card, Badge, Button, Alert, Loader, Center, Modal, Image,
  SimpleGrid, TextInput, ActionIcon, Tooltip, Progress, Select, NumberInput, Divider,
} from '@mantine/core'
import {
  IconCamera, IconClipboard, IconPencil, IconTrash, IconCheck, IconX, IconEdit,
} from '@tabler/icons-react'
import {
  useCapturas, useSubirCaptura, useCorregirCaptura, useDescartarCaptura, useAprobarCapturas,
  lecturaEfectiva, urlFotoCaptura, DIAS_ALERTA_SIN_VALE, esRepetida,
  type Captura, type CorreccionCaptura,
} from '../hooks/useCapturas'
import { useValesGasolina } from '../hooks/useValesGasolina'
import { useVehiculo } from '../hooks/useVehiculos'
import { usePermisos } from '../hooks/usePermisos'
import { useConductores } from '../hooks/useConductores'
import { RecargaForm } from './RecargasSection'
import {
  imagenesDelPortapapeles, puedeLeerPortapapeles, reducirFoto, usePegarImagenes,
} from '../lib/fotos'
import { formatMXN, formatLitros } from '../lib/formato'
import { numeroDeVale } from '../lib/vales'

const ROLES_APRUEBAN = ['admin', 'editor', 'responsable']

// Nombres legibles de lo que se puede corregir, para enseñar qué cambió.
const CAMPOS: Record<keyof CorreccionCaptura, string> = {
  litros: 'Litros', importe: 'Importe', kilometraje: 'Km', despacho: 'Despacho',
  fecha: 'Fecha', hora: 'Hora', producto: 'Producto', vale_folio: 'Vale', conductor_id: 'Chofer', nota: 'Nota',
}

function texto(v: unknown): string {
  if (v == null || v === '') return '—'
  return String(v)
}

/** Lo que cambió respecto a lo leído: "Km: 205803 → 205830". */
function cambios(c: Captura, chofer: (id: number | null | undefined) => string): string[] {
  const k = c.correccion
  if (!k) return []
  return (Object.keys(k) as (keyof CorreccionCaptura)[]).map((campo) => {
    if (campo === 'nota') return `Nota: ${texto(k.nota)}`
    if (campo === 'conductor_id') return `Chofer: ${chofer(k.conductor_id)}`
    const antes = (c.lectura as unknown as Record<string, unknown>)[campo]
    return `${CAMPOS[campo]}: ${texto(antes)} → ${texto(k[campo])}`
  })
}

/** El nombre de un chofer por su id, para enseñar lo corregido. */
function useNombreChofer(): (id: number | null | undefined) => string {
  const { data } = useConductores(true)
  return (id) => (id == null ? '—' : data?.data.find((c) => c.id === id)?.nombre ?? `#${id}`)
}

/** Una línea con lo que trae la foto. */
function resumen(c: Captura): string {
  const l = lecturaEfectiva(c)
  const partes: string[] = []
  if (l.contenido === 'vale') partes.push('Foto del vale')
  if (l.contenido === 'tablero') partes.push(c.tiene_foto ? 'Foto del tablero' : 'Km escrito por el chofer')
  if (l.litros != null) partes.push(formatLitros(l.litros) + ' L')
  if (l.importe != null) partes.push(formatMXN(l.importe))
  if (l.fecha) partes.push(l.fecha + (l.hora ? ` ${l.hora}` : ''))
  if (l.estacion) partes.push(l.estacion)
  if (l.kilometraje != null) partes.push(`${l.kilometraje.toLocaleString('es-MX')} km`)
  if (l.despacho) partes.push(`desp. ${l.despacho}`)
  return partes.join(' · ') || 'Sin datos leídos'
}

// ── Subir fotos ─────────────────────────────────────────────────────────────

function SubirFotos() {
  const input = useRef<HTMLInputElement>(null)
  const subir = useSubirCaptura()
  const [progreso, setProgreso] = useState<{ hechas: number; total: number } | null>(null)
  const [errores, setErrores] = useState<string[]>([])

  // De una en una: cada foto es una llamada que tarda unos segundos, y en
  // paralelo se toparía con el límite de peticiones de la API.
  async function procesar(imgs: Blob[]) {
    if (!imgs.length || progreso) return
    setErrores([])
    setProgreso({ hechas: 0, total: imgs.length })
    const fallas: string[] = []
    for (let i = 0; i < imgs.length; i++) {
      try {
        await subir.mutateAsync(await reducirFoto(imgs[i]))
      } catch (err) {
        fallas.push(`Foto ${i + 1}: ${err instanceof Error ? err.message : 'no se pudo leer'}`)
      }
      setProgreso({ hechas: i + 1, total: imgs.length })
    }
    setErrores(fallas)
    setProgreso(null)
  }

  usePegarImagenes((imgs) => { void procesar(imgs) })

  async function pegarConBoton() {
    try {
      const imgs = await imagenesDelPortapapeles()
      if (imgs.length) await procesar(imgs)
      else setErrores(['No hay una imagen copiada. En WhatsApp: clic derecho en la foto → Copiar imagen.'])
    } catch {
      setErrores(['El navegador no dejó leer lo copiado. Pega con Ctrl+V o elige las fotos.'])
    }
  }

  return (
    <Stack gap={6}>
      <input
        ref={input} type="file" accept="image/*" multiple hidden
        onChange={async (e) => {
          const files = Array.from(e.currentTarget.files ?? [])
          e.currentTarget.value = ''
          await procesar(files)
        }}
      />
      <Group gap="xs">
        <Button leftSection={<IconCamera size={16} />} onClick={() => input.current?.click()} disabled={!!progreso}>
          Subir fotos
        </Button>
        {puedeLeerPortapapeles && (
          <Button variant="light" leftSection={<IconClipboard size={16} />} onClick={pegarConBoton} disabled={!!progreso}>
            Pegar
          </Button>
        )}
        <Text size="xs" c="dimmed">Tickets o vales, varias a la vez. También con Ctrl+V.</Text>
      </Group>
      {progreso && (
        <Stack gap={2}>
          <Text size="xs">Leyendo foto {Math.min(progreso.hechas + 1, progreso.total)} de {progreso.total}…</Text>
          <Progress value={(progreso.hechas / progreso.total) * 100} size="sm" animated />
        </Stack>
      )}
      {errores.length > 0 && (
        <Alert color="red" p="xs" withCloseButton onClose={() => setErrores([])}>
          {errores.map((e, i) => <Text key={i} size="xs">{e}</Text>)}
        </Alert>
      )}
    </Stack>
  )
}

// ── Una captura dentro de su tarjeta ────────────────────────────────────────

function FilaCaptura({ c, puedeAprobar }: { c: Captura; puedeAprobar: boolean }) {
  const descartar = useDescartarCaptura()
  const corregir = useCorregirCaptura()
  const [editandoVale, setEditandoVale] = useState(false)
  const [vale, setVale] = useState(c.vale_numero ?? '')
  const [verFoto, setVerFoto] = useState(false)
  const nombreChofer = useNombreChofer()
  const lista = cambios(c, nombreChofer)
  const repetida = c.alertas.find(esRepetida)

  return (
    <Group align="flex-start" wrap="nowrap" gap="sm">
      {c.tiene_foto && (
        <Image
          src={urlFotoCaptura(c.id)} w={64} h={64} radius="sm" fit="cover"
          style={{ cursor: 'zoom-in', flexShrink: 0 }} onClick={() => setVerFoto(true)}
          alt="Foto del ticket o vale"
        />
      )}
      <Stack gap={2} style={{ flex: 1, minWidth: 0 }}>
        <Text size="sm">{resumen(c)}</Text>
        {lista.length > 0 && (
          <Text size="xs" c="orange.8" fw={500}>
            {c.origen === 'whatsapp' ? 'Corregido por el chofer' : 'Corregido'}: {lista.join(' · ')}
          </Text>
        )}
        {/* Lo que puede estar repetido o mal leído va primero y en color: es
            lo que hay que mirar antes de aprobar. */}
        {c.alertas.map((a, i) => (
          <Text key={`a${i}`} size="xs" c={a.grave ? 'red.7' : 'orange.8'} fw={500}>⚠ {a.mensaje}</Text>
        ))}
        {repetida && puedeAprobar && (
          <Button
            size="compact-xs" variant="light" color="red" w="fit-content" loading={descartar.isPending}
            onClick={() => descartar.mutate({ id: c.id, motivo: repetida.mensaje.slice(0, 200) })}
          >
            Descartar: ya está registrada
          </Button>
        )}
        {c.lectura.avisos.map((a, i) => <Text key={i} size="xs" c="dimmed">• {a}</Text>)}
        {editandoVale ? (
          <Group gap={4}>
            <TextInput
              size="xs" w={140} placeholder="Ej. SV-0020 o 0020" value={vale}
              onChange={(e) => setVale(e.currentTarget.value.toUpperCase())}
            />
            <ActionIcon
              size="sm" color="green" variant="light" loading={corregir.isPending}
              onClick={async () => {
                await corregir.mutateAsync({ id: c.id, cambios: { vale_folio: vale.trim() || null } })
                setEditandoVale(false)
              }}
              aria-label="Guardar número de vale"
            >
              <IconCheck size={14} />
            </ActionIcon>
            <ActionIcon size="sm" variant="subtle" color="gray" onClick={() => setEditandoVale(false)} aria-label="Cancelar">
              <IconX size={14} />
            </ActionIcon>
          </Group>
        ) : (
          <Text size="xs" c="dimmed">
            Subida por {c.origen === 'whatsapp' ? `WhatsApp ${c.telefono ?? ''}` : c.creado_por}
            {c.dias > 0 ? ` · hace ${c.dias} día(s)` : ' · hoy'}
          </Text>
        )}
        {corregir.error && <Text size="xs" c="red">{(corregir.error as Error).message}</Text>}
      </Stack>
      {puedeAprobar && !editandoVale && (
        <Group gap={2} wrap="nowrap">
          <Tooltip label="Corregir el número de vale">
            <ActionIcon variant="subtle" onClick={() => { setVale(c.vale_numero ?? ''); setEditandoVale(true) }} aria-label="Corregir vale">
              <IconPencil size={16} />
            </ActionIcon>
          </Tooltip>
          <Tooltip label="Descartar (repetida, no es ticket, ya se capturó)">
            <ActionIcon
              variant="subtle" color="red" loading={descartar.isPending}
              onClick={() => { if (confirm('¿Descartar esta captura? La foto se borra.')) descartar.mutate({ id: c.id }) }}
              aria-label="Descartar captura"
            >
              <IconTrash size={16} />
            </ActionIcon>
          </Tooltip>
        </Group>
      )}
      <Modal opened={verFoto} onClose={() => setVerFoto(false)} size="lg" title="Foto" centered>
        <Image src={urlFotoCaptura(c.id)} alt="Foto del ticket o vale" />
      </Modal>
    </Group>
  )
}

// ── Revisar y aprobar las capturas de un vale ───────────────────────────────

function RevisarModal({ capturas, onClose }: { capturas: Captura[]; onClose: () => void }) {
  const valeId = capturas[0].vale_id!
  const valesQuery = useValesGasolina()
  const vale = valesQuery.data?.data.find((v) => v.id === valeId)
  const vehQuery = useVehiculo(vale?.vehiculo_id)
  const vehiculo = vehQuery.data?.data
  const aprobar = useAprobarCapturas()
  // Calculadas una vez: el formulario las aplica al abrirse y no deben cambiar
  // mientras se revisa.
  // Los tickets primero: el formulario toma el primer km que encuentra, y el
  // del ticket (o el que le puso el tablero) vale más que el escrito a mano en
  // el vale.
  const lecturas = useMemo(() => {
    const ls = capturas.map(lecturaEfectiva)
    const esTicket = (l: (typeof ls)[number]) => l.litros != null || l.importe != null
    return [...ls.filter(esTicket), ...ls.filter((l) => !esTicket(l))]
  }, [capturas])
  const notas = capturas.flatMap((c) => c.correccion?.nota ? [c.correccion.nota] : [])
  // El chofer que la oficina corrigió mientras esperaba el vale manda sobre el del vale.
  const conductorCorregido = capturas.map((c) => c.correccion?.conductor_id).find((x) => x != null) ?? null
  const alertas = capturas.flatMap((c) => c.alertas)

  return (
    <Modal opened onClose={onClose} size="xl" title={`Revisar vale ${vale?.folio ?? ''}`}>
      <Stack gap="md">
        <SimpleGrid cols={{ base: 2, sm: Math.min(capturas.length, 3) }} spacing="xs">
          {capturas.filter((c) => c.tiene_foto).map((c) => (
            <a key={c.id} href={urlFotoCaptura(c.id)} target="_blank" rel="noreferrer">
              <Image src={urlFotoCaptura(c.id)} radius="sm" mah={320} fit="contain" alt="Foto" />
            </a>
          ))}
        </SimpleGrid>
        {alertas.length > 0 && (
          <Alert
            color={alertas.some((a) => a.grave) ? 'red' : 'yellow'} p="xs"
            title={alertas.some((a) => a.grave) ? 'Antes de aprobar: puede estar repetida o mal leída' : 'Revisa'}
          >
            {alertas.map((a, i) => <Text key={i} size="sm">• {a.mensaje}</Text>)}
          </Alert>
        )}
        {notas.length > 0 && (
          <Alert color="orange" p="xs" title="El chofer dijo">
            {notas.map((n, i) => <Text key={i} size="sm">{n}</Text>)}
          </Alert>
        )}
        {!vale || vehQuery.isLoading ? (
          valesQuery.isLoading || vehQuery.isLoading
            ? <Center py="md"><Loader size="sm" /></Center>
            : <Alert color="red">El vale ya no está disponible (se usó o se archivó). Descarta la captura.</Alert>
        ) : vehiculo ? (
          <RecargaForm
            vehiculoId={vehiculo.id}
            kmVehiculo={vehiculo.kilometraje}
            combustibleVehiculo={vehiculo.combustible}
            valesUsados={new Set()}
            vale={vale}
            lecturasIniciales={lecturas}
            conductorInicial={conductorCorregido}
            isPending={aprobar.isPending}
            error={aprobar.error ? (aprobar.error as Error).message : null}
            onSubmit={async (payload) => {
              await aprobar.mutateAsync({
                captura_ids: capturas.map((c) => c.id), vehiculo_id: vehiculo.id, recarga: payload,
              })
              onClose()
            }}
            onCancel={onClose}
          />
        ) : (
          <Alert color="red">No se pudo cargar la unidad del vale.</Alert>
        )}
      </Stack>
    </Modal>
  )
}

// ── Esperando vale, por carga ───────────────────────────────────────────────

const letras = (folio: string) => {
  const l = folio.toUpperCase().replace(/[^A-Z]/g, '')
  return l.length >= 2 ? l : ''
}

/**
 * Las que esperan vale, juntas por carga: el mismo número de vale ("0119" y
 * "TN-0119" son el mismo), y el tablero sin número con el ticket al que está
 * atado. Sin número ni ticket, cada una va sola. Si el número llega con
 * letras distintas (TN-0119 y GT-0119), son dos vales y van aparte; la que no
 * trae letras va con el único que sí, si hay solo uno.
 */
function agruparEsperando(capturas: Captura[]): Captura[][] {
  const grupos = new Map<string, Captura[]>()
  const clave = new Map<number, string>()
  const meter = (k: string, c: Captura) => {
    if (!grupos.has(k)) grupos.set(k, [])
    grupos.get(k)!.push(c)
    clave.set(c.id, k)
  }
  const conNumero = capturas.filter((c) => c.vale_numero && numeroDeVale(c.vale_numero))
  // Primero las que traen letras: definen los vales posibles de cada número.
  for (const c of conNumero) {
    if (letras(c.vale_numero!)) meter(`${numeroDeVale(c.vale_numero!)}|${letras(c.vale_numero!)}`, c)
  }
  for (const c of conNumero) {
    if (letras(c.vale_numero!)) continue
    const n = numeroDeVale(c.vale_numero!)
    const conLetras = [...grupos.keys()].filter((k) => k.startsWith(`${n}|`))
    meter(conLetras.length === 1 ? conLetras[0] : `${n}|`, c)
  }
  for (const c of capturas) {
    if (clave.has(c.id)) continue
    const k = c.lectura.junto_a != null ? clave.get(c.lectura.junto_a) : undefined
    meter(k ?? `sola|${c.id}`, c)
  }
  return [...grupos.values()].map((g) => g.sort((a, b) => a.id - b.id))
}

/** El título de una tarjeta de "Esperando vale". */
function tituloEsperando(grupo: Captura[]): string {
  const conNumero = grupo.find((c) => c.vale_numero && letras(c.vale_numero)) ?? grupo.find((c) => c.vale_numero)
  if (conNumero) return `Vale ${conNumero.vale_numero}`
  const c = grupo[0]
  if (c.lectura.contenido === 'tablero') {
    return c.lectura.junto_a != null
      ? 'Km del tablero: va con su ticket en cuanto tenga vale'
      : 'Km del tablero: esperando su ticket'
  }
  return 'Sin número de vale'
}

// ── Corregir una carga que espera vale ──────────────────────────────────────
//
// Mientras el encargado registra el vale, la oficina puede ir dejando lista la
// carga: el número de vale, el chofer, el km y los datos de cada ticket. Todo
// se guarda como corrección (aparte de lo leído) y, al aprobar, el formulario
// de recarga ya sale con eso.

const esTicketC = (c: Captura) => {
  const l = lecturaEfectiva(c)
  return l.litros != null || l.importe != null
}

interface TicketEditable {
  id: number
  litros: number | string
  importe: number | string
  despacho: string
  fecha: string
  hora: string
}

const PRODUCTOS = ['Diesel', 'Magna', 'Premium'] as const

function CorregirCargaModal({ grupo, onClose }: { grupo: Captura[]; onClose: () => void }) {
  const corregir = useCorregirCaptura()
  const conductoresQuery = useConductores()
  const choferes = (conductoresQuery.data?.data ?? []).map((c) => ({ value: String(c.id), label: c.nombre }))
  const tickets = grupo.filter(esTicketC)
  // El km y el producto van a los tickets; si aún no llega ninguno, a las demás fotos.
  const destinoCarga = tickets.length ? tickets : grupo.filter((c) => c.lectura.contenido !== 'tablero')
  const choferDe = (c: Captura) => c.correccion?.conductor_id ?? c.conductor_id

  const [vale, setVale] = useState(
    grupo.find((c) => c.vale_numero && /[A-Z]{2}/i.test(c.vale_numero))?.vale_numero
      ?? grupo.find((c) => c.vale_numero)?.vale_numero ?? '')
  const chofer0 = grupo.map(choferDe).find((x) => x != null)
  const [chofer, setChofer] = useState<string | null>(chofer0 != null ? String(chofer0) : null)
  const km0 = destinoCarga.map((c) => lecturaEfectiva(c).kilometraje).find((x) => x != null)
    ?? grupo.map((c) => lecturaEfectiva(c).kilometraje).find((x) => x != null)
  const [km, setKm] = useState<number | string>(km0 ?? '')
  const prod0 = destinoCarga.map((c) => lecturaEfectiva(c).producto).find(Boolean) ?? null
  const [producto, setProducto] = useState<string | null>(prod0)
  const [filas, setFilas] = useState<TicketEditable[]>(() => tickets.map((c) => {
    const l = lecturaEfectiva(c)
    return {
      id: c.id, litros: l.litros ?? '', importe: l.importe ?? '',
      despacho: l.despacho ?? '', fecha: l.fecha ?? '', hora: l.hora ?? '',
    }
  }))
  const [error, setError] = useState<string | null>(null)
  const [guardando, setGuardando] = useState(false)

  const cambiarFila = (i: number, campo: keyof TicketEditable, v: number | string) =>
    setFilas((fs) => fs.map((f, j) => (j === i ? { ...f, [campo]: v } : f)))

  /** Solo lo que cambió de cada foto: lo demás se queda como se leyó. */
  function cambiosDe(c: Captura): CorreccionCaptura {
    const l = lecturaEfectiva(c)
    const k: CorreccionCaptura = {}
    const valeNuevo = vale.trim().toUpperCase()
    if (valeNuevo !== (c.vale_numero ?? '')) k.vale_folio = valeNuevo || null
    if (chofer && Number(chofer) !== choferDe(c)) k.conductor_id = Number(chofer)
    if (destinoCarga.includes(c)) {
      if (km !== '' && Number(km) !== l.kilometraje) k.kilometraje = Number(km)
      if (producto && producto !== l.producto) k.producto = producto as CorreccionCaptura['producto']
    }
    const f = filas.find((x) => x.id === c.id)
    if (f) {
      const num = (v: number | string) => (v === '' ? null : Number(v))
      const txt = (v: string) => v.trim() || null
      if (num(f.litros) !== l.litros) k.litros = num(f.litros)
      if (num(f.importe) !== l.importe) k.importe = num(f.importe)
      if (txt(f.despacho) !== (l.despacho ?? null)) k.despacho = txt(f.despacho)
      if (txt(f.fecha) !== (l.fecha ?? null)) k.fecha = txt(f.fecha)
      if (txt(f.hora) !== (l.hora ?? null)) k.hora = txt(f.hora)
    }
    return k
  }

  async function guardar() {
    setError(null)
    setGuardando(true)
    try {
      // De una en una: cada corrección del vale vuelve a buscar con quién juntarse.
      for (const c of grupo) {
        const k = cambiosDe(c)
        if (Object.keys(k).length) await corregir.mutateAsync({ id: c.id, cambios: k })
      }
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo guardar')
    } finally {
      setGuardando(false)
    }
  }

  return (
    <Modal opened onClose={onClose} size="lg" title="Corregir la carga">
      <Stack gap="sm">
        <Text size="xs" c="dimmed">
          Se guarda aparte de lo leído; al aprobar, el formulario de recarga ya sale con estos datos.
          Al cambiar el número de vale se vuelve a buscar el vale.
        </Text>
        <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs">
          <TextInput
            label="Vale" placeholder="Ej. TN-0119" value={vale}
            onChange={(e) => setVale(e.currentTarget.value.toUpperCase())}
          />
          <Select
            label="Chofer" placeholder="Elige el chofer" data={choferes} value={chofer}
            onChange={setChofer} searchable nothingFoundMessage="Sin coincidencias"
          />
          <NumberInput label="Km" value={km} onChange={setKm} min={0} thousandSeparator="," decimalScale={1} />
          <Select
            label="Producto" placeholder="—" data={[...PRODUCTOS]} value={producto}
            onChange={setProducto} clearable
          />
        </SimpleGrid>
        {filas.map((f, i) => (
          <Stack key={f.id} gap={6}>
            <Divider label={filas.length > 1 ? `Ticket ${i + 1}` : 'Ticket'} labelPosition="left" />
            <Group align="flex-start" wrap="nowrap" gap="sm">
              {grupo.find((c) => c.id === f.id)?.tiene_foto && (
                <a href={urlFotoCaptura(f.id)} target="_blank" rel="noreferrer">
                  <Image src={urlFotoCaptura(f.id)} w={64} h={64} radius="sm" fit="cover" alt="Ticket" />
                </a>
              )}
              <SimpleGrid cols={{ base: 2, sm: 3 }} spacing="xs" style={{ flex: 1 }}>
                <NumberInput label="Litros" value={f.litros} onChange={(v) => cambiarFila(i, 'litros', v)} min={0} decimalScale={3} />
                <NumberInput label="Importe" value={f.importe} onChange={(v) => cambiarFila(i, 'importe', v)} min={0} decimalScale={2} prefix="$" />
                <TextInput label="Despacho" value={f.despacho} onChange={(e) => cambiarFila(i, 'despacho', e.currentTarget.value)} />
                <TextInput label="Fecha" type="date" value={f.fecha} onChange={(e) => cambiarFila(i, 'fecha', e.currentTarget.value)} />
                <TextInput label="Hora" placeholder="HH:MM" value={f.hora} onChange={(e) => cambiarFila(i, 'hora', e.currentTarget.value)} />
              </SimpleGrid>
            </Group>
          </Stack>
        ))}
        {!filas.length && (
          <Text size="xs" c="orange.8">Aún no llega la foto del ticket: los litros e importe se corrigen cuando llegue.</Text>
        )}
        {error && <Alert color="red" p="xs">{error}</Alert>}
        <Group justify="flex-end" gap="xs">
          <Button variant="default" onClick={onClose} disabled={guardando}>Cancelar</Button>
          <Button onClick={guardar} loading={guardando}>Guardar</Button>
        </Group>
      </Stack>
    </Modal>
  )
}

// ── La bandeja ──────────────────────────────────────────────────────────────

export default function CapturasPendientes() {
  const { rol } = usePermisos()
  const puedeAprobar = ROLES_APRUEBAN.includes(rol ?? '')
  const { data, isLoading, error } = useCapturas()
  const [revisando, setRevisando] = useState<Captura[] | null>(null)
  const [corrigiendo, setCorrigiendo] = useState<Captura[] | null>(null)

  const { listas, esperando } = useMemo(() => {
    const porVale = new Map<number, Captura[]>()
    const sinVale: Captura[] = []
    for (const c of data ?? []) {
      if (c.vale_id == null) { sinVale.push(c); continue }
      if (!porVale.has(c.vale_id)) porVale.set(c.vale_id, [])
      porVale.get(c.vale_id)!.push(c)
    }
    return { listas: [...porVale.values()], esperando: agruparEsperando(sinVale) }
  }, [data])

  return (
    <Stack gap="md">
      <SubirFotos />

      {isLoading ? <Center py="lg"><Loader /></Center>
        : error ? <Alert color="red">{(error as Error).message}</Alert>
        : (
          <>
            <Stack gap="xs">
              <Group gap="xs">
                <Text fw={600}>Listas para revisar</Text>
                <Badge variant="light">{listas.length}</Badge>
              </Group>
              {listas.length === 0 && <Text size="sm" c="dimmed">Nada por revisar.</Text>}
              {listas.map((grupo) => {
                const c0 = grupo[0]
                const usado = grupo.some((c) => c.vale_usado)
                const grave = grupo.some((c) => c.alertas.some((a) => a.grave))
                // Un trailer: un ticket por tanque, cada uno en su foto.
                const tickets = grupo.filter((c) => {
                  const l = lecturaEfectiva(c)
                  return l.litros != null || l.importe != null
                }).length
                const sinTicket = !grupo.some((c) => {
                  const l = lecturaEfectiva(c)
                  return l.litros != null || l.importe != null
                })
                return (
                  <Card key={c0.vale_id} withBorder padding="sm">
                    <Stack gap="xs">
                      <Group justify="space-between" wrap="nowrap">
                        <Stack gap={0}>
                          <Group gap={6}>
                            <Text fw={600}>Vale {c0.vale_folio}</Text>
                            {tickets > 1 && <Badge size="sm" variant="light">{tickets} tickets</Badge>}
                          </Group>
                          <Text size="sm" c="dimmed">{c0.vehiculo ?? '—'} · {c0.conductor ?? '—'}</Text>
                        </Stack>
                        {puedeAprobar && !usado && (
                          <Button size="xs" color={grave ? 'orange' : undefined} onClick={() => setRevisando(grupo)}>
                            {grave ? 'Revisar con cuidado' : 'Revisar y aprobar'}
                          </Button>
                        )}
                      </Group>
                      {usado && (
                        <Alert color="yellow" p="xs">
                          <Text size="xs">Este vale ya se usó en una recarga capturada a mano. Si es la misma carga, descarta estas fotos.</Text>
                        </Alert>
                      )}
                      {sinTicket && !usado && (
                        <Text size="xs" c="orange.8">Solo llegó la foto del vale: falta la del ticket de la bomba.</Text>
                      )}
                      {grupo.map((c) => <FilaCaptura key={c.id} c={c} puedeAprobar={puedeAprobar} />)}
                    </Stack>
                  </Card>
                )
              })}
            </Stack>

            <Stack gap="xs">
              <Group gap="xs">
                <Text fw={600}>Esperando vale</Text>
                <Badge variant="light" color="gray">{esperando.length}</Badge>
              </Group>
              <Text size="xs" c="dimmed">
                Se ligan solas en cuanto el encargado registra el vale. Los tickets de otro tanque se juntan solos
                con la foto de su misma carga que trae el vale (misma bomba, despachos seguidos o minutos de
                diferencia). Si no se juntaron, o el número se leyó mal, escríbelo con el lápiz.
              </Text>
              {esperando.length === 0 && <Text size="sm" c="dimmed">Ninguna.</Text>}
              {esperando.map((grupo) => {
                const dias = Math.max(...grupo.map((c) => c.dias))
                const tarde = dias >= DIAS_ALERTA_SIN_VALE
                const tickets = grupo.filter((c) => {
                  const l = lecturaEfectiva(c)
                  return l.litros != null || l.importe != null
                }).length
                return (
                  <Card key={grupo[0].id} withBorder padding="sm" style={tarde ? { borderColor: 'var(--mantine-color-red-5)' } : undefined}>
                    <Stack gap="xs">
                      <Group justify="space-between" wrap="nowrap" align="flex-start">
                        <Stack gap={0}>
                          <Group gap="xs">
                            <Text fw={600}>{tituloEsperando(grupo)}</Text>
                            {grupo.length > 1 && <Badge size="sm" variant="light" color="gray">{grupo.length} fotos</Badge>}
                            {tickets > 1 && <Badge size="sm" variant="light">{tickets} tickets</Badge>}
                            {tarde && <Badge color="red" variant="light">{dias} días sin registrarse el vale</Badge>}
                          </Group>
                          {grupo.find((c) => c.conductor)?.conductor && (
                            <Text size="sm" c="dimmed">{grupo.find((c) => c.conductor)!.conductor}</Text>
                          )}
                        </Stack>
                        {puedeAprobar && (
                          <Button size="xs" variant="light" leftSection={<IconEdit size={14} />} onClick={() => setCorrigiendo(grupo)}>
                            Corregir carga
                          </Button>
                        )}
                      </Group>
                      {grupo.map((c) => <FilaCaptura key={c.id} c={c} puedeAprobar={puedeAprobar} />)}
                    </Stack>
                  </Card>
                )
              })}
            </Stack>
          </>
        )}

      {revisando && <RevisarModal capturas={revisando} onClose={() => setRevisando(null)} />}
      {corrigiendo && <CorregirCargaModal grupo={corrigiendo} onClose={() => setCorrigiendo(null)} />}
    </Stack>
  )
}
