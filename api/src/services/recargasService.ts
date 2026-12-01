import * as repo from '../repositories/recargasRepo'
import * as vehiculosRepo from '../repositories/vehiculosRepo'
import * as capturasRepo from '../repositories/capturasRepo'
import { normalizarDespacho } from '../shared/despacho'
import * as facturasGasolinaRepo from '../repositories/facturasGasolinaRepo'
import type { RecargaConGasolinera, RecargaConVehiculo } from '../repositories/recargasRepo'
import type { Alcance } from '../shared/alcance'
import type { RecargaCreate, RecargaEmergencia, RecargaUpdate, TicketRecarga } from '../schemas/recargaSchema'
import { AppError, NotFoundError, ValidationError, ConflictError, esLlaveDuplicada } from '../shared/errors'
import { familiaCombustible, type ProductoRecarga } from '../shared/combustible'

// Qué se cargó, según el combustible de la unidad. A la de Diesel no se le
// pregunta: es Diesel. A la de gasolina se le pregunta Magna o Premium, y si no
// viene (la PWA que no se ha recargado) queda sin saberse, como las de antes.
// Las de gas o eléctricas no llevan producto. Ver la migración 063.
export async function productoPara(
  vehiculoId: number, pedido: 'Magna' | 'Premium' | undefined,
): Promise<ProductoRecarga | null> {
  const combustible = await repo.combustibleDelVehiculo(vehiculoId)
  if (combustible === undefined) throw new NotFoundError('Vehículo')
  const familia = familiaCombustible(combustible)
  if (pedido && familia !== 'gasolina') {
    throw new ValidationError(
      `Esta unidad usa ${combustible ?? 'otro combustible'}: Magna o Premium solo se elige en las de gasolina`
    )
  }
  if (familia === 'diesel') return 'Diesel'
  if (familia === 'gasolina') return pedido ?? null
  return null
}

// El vale tiene que existir, haber sido emitido para el mismo vehículo que se
// está recargando (si no, la recarga quedaría amarrada al vale de otra unidad)
// y no haberse usado antes: cada vale sirve para una sola recarga.
//
// `corregirVehiculo`: al registrar, quien captura dijo que el vale se emitió
// para la unidad equivocada. Entonces el vale de otra unidad se acepta y
// devuelve true: hay que pasarlo a la de la recarga.
async function validarVale(
  valeId: number, vehiculoId: number, recargaId?: number, corregirVehiculo = false,
): Promise<boolean> {
  const vehiculoDelVale = await repo.valeVehiculo(valeId)
  if (vehiculoDelVale === null) throw new NotFoundError('Vale')
  const otroVehiculo = vehiculoDelVale !== vehiculoId
  if (otroVehiculo && !corregirVehiculo) {
    throw new ValidationError('El vale corresponde a otro vehículo')
  }
  if (await repo.valeUsado(valeId, recargaId)) {
    throw new ConflictError('Ese vale ya se usó en otra recarga')
  }
  if (await repo.valeArchivado(valeId)) {
    throw new ConflictError(
      'Ese vale está cancelado. Si apareció, quítale la cancelación en ' +
      'Vales de gasolina y vuelve a intentarlo.'
    )
  }
  return otroVehiculo
}

export async function getById(id: number): Promise<RecargaConGasolinera> {
  const recarga = await repo.findById(id)
  if (!recarga) throw new NotFoundError('Recarga')
  return recarga
}

// `archivadas`: solo las archivadas, para poder restaurarlas. Sin él, solo las
// que cuentan. Ver `findByVehiculo`.
export async function getAll(alcance: Alcance, archivadas = false): Promise<RecargaConVehiculo[]> {
  return repo.findAll(alcance, archivadas)
}

export async function getByVehiculo(vehiculoId: number, archivadas = false): Promise<RecargaConGasolinera[]> {
  return repo.findByVehiculo(vehiculoId, archivadas)
}

// Cargar gasolina es, igual que un mantenimiento, una ocasión en que se lee el
// odómetro: el kilometraje reportado pasa a ser el del vehículo.
// `avanzarKilometraje` solo sube (una recarga capturada tarde, con un km menor
// al ya registrado, no hace retroceder el odómetro) e ignora los tipos que no
// llevan. Al frontend se le avisa antes de guardar: ver ConfirmarAvanceKm.
export async function create(
  vehiculoId: number, data: RecargaCreate, capturadoPor: string,
): Promise<RecargaConGasolinera> {
  await validarKmPorFecha(vehiculoId, data.fecha, data.kilometraje)
  await validarDespachos(data.gasolinera_id, data.tickets)
  const producto = await productoPara(vehiculoId, data.producto)
  const corregirVale = await validarVale(data.vale_id, vehiculoId, undefined, data.corregir_vale)
  let recarga: RecargaConGasolinera
  try {
    recarga = await repo.create(vehiculoId, data, producto, capturadoPor, corregirVale)
  } catch (err) {
    // `validarVale` corre fuera de la transacción: si otra recarga lo gastó
    // entre tanto, el índice lo detiene (migración 079).
    if (esLlaveDuplicada(err, 'UQ_recargas_vale')) throw new ConflictError('Ese vale ya se usó en otra recarga')
    throw err
  }
  if (data.kilometraje > 0) {
    await vehiculosRepo.avanzarKilometraje(vehiculoId, data.kilometraje)
  }
  return recarga
}

// La recarga de emergencia no lleva vale ni avanza el odómetro: no hay
// kilometraje que tomar.
export async function createEmergencia(
  vehiculoId: number, data: RecargaEmergencia, capturadoPor: string,
): Promise<RecargaConGasolinera> {
  const producto = await productoPara(vehiculoId, data.producto)
  return repo.createEmergencia(vehiculoId, data, producto, capturadoPor)
}

// `esAdmin`: las de emergencia solo las registra el admin, y corregirlas
// también es suyo; si no, un editor podría inflar después el costo de una
// carga que nadie respalda con vale.
export async function update(
  id: number, data: RecargaUpdate, esAdmin: boolean
): Promise<RecargaConGasolinera> {
  const actual = await repo.findById(id)
  if (!actual) throw new NotFoundError('Recarga')
  // Corregirla archivada sería tocar algo que no cuenta, y al restaurarla
  // volvería distinta de lo que se archivó.
  if (actual.archivado_en != null) {
    throw new ConflictError('La recarga está archivada: restáurala primero para corregirla')
  }

  if (actual.emergencia) {
    if (!esAdmin) {
      throw new AppError('Solo un admin puede corregir una recarga de emergencia', 403, 'FORBIDDEN')
    }
    // Ponerle gasolinera o vale la volvería una recarga normal a medias; el
    // CHECK de la tabla lo rechazaría con un error ilegible.
    if (data.gasolinera_id !== undefined || data.vale_id !== undefined || data.kilometraje !== undefined) {
      throw new ValidationError('Una recarga de emergencia no lleva gasolinera, vale ni kilometraje')
    }
  }

  const tickets = resolverTickets(actual, data)
  await protegerCuadre(actual, data, tickets)
  if (data.tickets && !actual.emergencia) {
    await validarDespachos(data.gasolinera_id ?? actual.gasolinera_id, data.tickets, id)
  }
  // Solo si cambia la lectura o la fecha: corregir el costo de una recarga
  // vieja que ya estaba chueca no tiene por qué exigir arreglar el kilometraje.
  // Se compara contra lo guardado y no contra lo que viene, porque el
  // formulario manda siempre los dos aunque no se hayan tocado.
  const fechaNueva = (data.fecha ?? diaDe(actual.fecha)).slice(0, 10)
  const kmNuevo    = data.kilometraje ?? actual.kilometraje
  if (fechaNueva !== diaDe(actual.fecha) || Number(kmNuevo ?? 0) !== Number(actual.kilometraje ?? 0)) {
    await validarKmPorFecha(actual.vehiculo_id, fechaNueva, kmNuevo, id)
  }

  if (data.vale_id !== undefined) {
    await validarVale(data.vale_id, actual.vehiculo_id, id)
  }
  // Solo cuando se manda: corregir el kilometraje no debe borrar el producto.
  const producto = data.producto !== undefined
    ? await productoPara(actual.vehiculo_id, data.producto)
    : undefined
  const { litros: _l, costo: _c, producto: _p, ...cambios } = data
  const result = await repo.update(id, { ...cambios, tickets, producto })
  if (!result) throw new NotFoundError('Recarga')
  // Corregir la lectura mueve el odómetro como lo movió registrarla: si sube,
  // avanza; si baja y era ella la que lo tenía arriba, baja con ella.
  if (data.kilometraje !== undefined) {
    await vehiculosRepo.ajustarPorCorreccion(
      actual.vehiculo_id, fechaNueva, actual.kilometraje, data.kilometraje,
    )
  }
  return result
}

/**
 * Un número de despacho es una sola carga en su gasolinera: registrarlo dos
 * veces es la misma carga capturada dos veces (la foto que llegó por dos
 * lados, o la recarga que alguien ya había tecleado). Se compara sin ceros a la
 * izquierda ni sufijo (`normalizarDespacho`). `excluir`: al corregir, la propia
 * recarga no choca consigo.
 */
async function validarDespachos(
  gasolineraId: number | null, tickets: TicketRecarga[], excluir?: number,
): Promise<void> {
  if (gasolineraId == null) return
  const propios = tickets.map((t) => normalizarDespacho(t.despacho)).filter((d): d is string => !!d)
  if (new Set(propios).size !== propios.length) {
    throw new ValidationError('Dos tickets de esta recarga traen el mismo número de despacho.')
  }
  for (const d of propios) {
    const choque = (await capturasRepo.ticketsConDespacho(gasolineraId, d))
      .find((t) => normalizarDespacho(t.despacho) === d && t.recarga_id !== excluir)
    if (choque) {
      throw new ConflictError(
        `El despacho ${d} ya está registrado en la recarga del ${choque.fecha} de ${choque.vehiculo}. `
        + 'Si es la misma carga, no la registres otra vez; si es otra, revisa el número.')
    }
  }
}

// Los tickets que deben quedar, o undefined si la edición no los toca.
//
// `litros`/`costo` sueltos son de la pantalla de emergencia y de la PWA vieja:
// corrigen el único ticket. Con varios no se sabe a cuál se refieren, y adivinar
// descuadraría una factura.
function resolverTickets(
  actual: RecargaConGasolinera, data: RecargaUpdate,
): TicketRecarga[] | undefined {
  if (data.tickets) {
    const propios = new Set(actual.tickets.map((t) => t.id))
    if (data.tickets.some((t) => t.id !== undefined && !propios.has(t.id))) {
      throw new ValidationError('Uno de los tickets no es de esta recarga')
    }
    if (actual.emergencia && data.tickets.length > 1) {
      throw new ValidationError('Una recarga de emergencia lleva un solo ticket')
    }
    return data.tickets
  }
  if (data.litros === undefined && data.costo === undefined) return undefined
  if (actual.tickets.length > 1) {
    throw new ValidationError('Esta recarga tiene varios tickets: corrige cada uno por separado')
  }
  const [unico] = actual.tickets
  return [{
    id:     unico?.id,
    litros: data.litros ?? unico?.litros ?? actual.litros,
    costo:  data.costo  ?? unico?.costo  ?? actual.costo,
  }]
}

/** `2026-10-03` + 3 → `2026-10-06`. En UTC para que el horario de verano no mueva el día. */
function sumarDias(fecha: string, dias: number): string {
  const d = new Date(`${fecha}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + dias)
  return d.toISOString().slice(0, 10)
}

/** Las cantidades se comparan en milésimas: es lo que guarda la columna. */
function mismaCantidad(a: number, b: number): boolean {
  return Math.round(a * 1000) === Math.round(b * 1000)
}

// Un ticket que ya entró en una factura conciliada no puede cambiar de litros
// ni desaparecer: el renglón del papel se casó con él porque despacharon esa
// misma cantidad, y el cuadre dejaría de ser cierto sin que nadie se enterara.
// La gasolinera tampoco, aunque no lo parezca: decide si la recarga era siquiera
// candidata de esa factura. La fecha, solo si la saca del corte: corregir la
// carga del sábado que se registró el lunes es justo lo que tiene que poder
// hacerse, y mientras quede dentro de la fecha de la factura más los días de
// gracia, seguía siendo candidata y el cuadre sigue siendo cierto.
//
// Lo demás —chofer, vale, kilometraje, costo, y tickets nuevos o que nadie ha
// conciliado— no toca el cuadre y se sigue corrigiendo: son datos de la
// operación, no del papel de la gasolinera. Para lo otro hay que reabrir la
// factura, volver a cuadrarla y sellarla.
async function protegerCuadre(
  actual: RecargaConGasolinera, data: RecargaUpdate, tickets: TicketRecarga[] | undefined,
): Promise<void> {
  // Contra lo guardado: el formulario manda siempre la gasolinera, y mandar la
  // misma no es cambiarla. Sin esto, corregir el chofer o el costo de una
  // recarga conciliada salía como 409.
  const tocaGasolinera = data.gasolinera_id !== undefined && data.gasolinera_id !== actual.gasolinera_id
  if (!tocaGasolinera && data.fecha === undefined && !tickets) return

  const conciliados = await facturasGasolinaRepo.ticketsConciliados(actual.id)
  const roto = conciliados.find((c) => {
    if (tocaGasolinera) return true
    const corte = sumarDias(c.fecha_factura, facturasGasolinaRepo.DIAS_DE_GRACIA)
    if (data.fecha !== undefined && data.fecha.slice(0, 10) > corte) return true
    if (!tickets) return false
    const nuevo = tickets!.find((t) => t.id === c.ticket_id)
    return !nuevo || !mismaCantidad(nuevo.litros, c.litros)
  })
  if (roto) {
    throw new AppError(
      `Esta recarga ya está conciliada en la factura ${roto.folio}. ` +
      'Reábrela para poder corregir los litros de ese ticket, la gasolinera o una fecha ' +
      'que quede después de la factura más los días de gracia.',
      409, 'RECARGA_CONCILIADA',
    )
  }
}

// `fecha` llega de la base como Date aunque el tipo diga string (columna DATE,
// medianoche UTC): se normaliza al día.
function diaDe(f: string | Date): string {
  return f instanceof Date ? f.toISOString().slice(0, 10) : String(f).slice(0, 10)
}

/** `2026-10-03` → `03/10/2026`, como se lee en pantalla. */
function fechaLegible(iso: string): string {
  const [a, m, d] = iso.slice(0, 10).split('-')
  return `${d}/${m}/${a}`
}

/**
 * El odómetro no retrocede: una recarga no puede marcar menos kilómetros que
 * una de días anteriores, ni más que una de días posteriores. Pasa sobre todo
 * al capturar una carga atrasada: se pone la fecha de hoy en lugar de la del
 * ticket, o se teclea mal un dígito. Se rechaza en lugar de avisar porque una
 * lectura así tumba el rendimiento de los dos tramos que toca y deja la carga
 * marcada como "odómetro inconsistente" en el tablero.
 *
 * Solo contra la recarga más cercana de cada lado (ver `repo.kmVecinos`): una
 * lectura mal tecleada hace meses no debe trabar todo lo que vino después. Y en
 * kilómetros de vida, para que un reinicio de odómetro no cuente como retroceso.
 *
 * Sin lectura (0 o null) no hay nada que comparar.
 */
export async function validarKmPorFecha(
  vehiculoId: number, fecha: string, km: number | null | undefined, excluir?: number,
): Promise<void> {
  if (km == null || !(km > 0)) return
  const { anterior, siguiente } = await repo.kmVecinos(vehiculoId, fecha.slice(0, 10), excluir)
  const fmt = (n: number) => n.toLocaleString('es-MX')
  if (anterior && km < anterior.km_comparable) {
    throw new ValidationError(
      `El kilometraje (${fmt(km)} km) es menor que el de la recarga del ${fechaLegible(anterior.fecha)} ` +
      `(${fmt(anterior.kilometraje)} km). Revisa el kilometraje y la fecha de esta recarga.`,
      { kilometraje: km, anterior, siguiente },
    )
  }
  if (siguiente && km > siguiente.km_comparable) {
    throw new ValidationError(
      `El kilometraje (${fmt(km)} km) es mayor que el de la recarga del ${fechaLegible(siguiente.fecha)} ` +
      `(${fmt(siguiente.kilometraje)} km), que es posterior. Revisa el kilometraje y la fecha de esta recarga.`,
      { kilometraje: km, anterior, siguiente },
    )
  }
}

/** Para avisar en el formulario mientras se captura, antes de guardar. */
export async function kmVecinos(vehiculoId: number, fecha: string, excluir?: number) {
  return repo.kmVecinos(vehiculoId, fecha, excluir)
}

// ─── Archivar (migración 081) ───────────────────────────────────────────────
//
// Para la recarga que se capturó de más —el mismo papel dos veces, con el
// folio mal tecleado— y no se quiere borrar: es historia. Archivada deja de
// contar en todo y su vale queda libre, para cancelarlo si era el que no
// existía. La de emergencia, igual que corregirla, es solo del admin.

export async function archivar(id: number, motivo: string, esAdmin: boolean): Promise<void> {
  const actual = await repo.findById(id)
  if (!actual) throw new NotFoundError('Recarga')
  if (actual.emergencia && !esAdmin) {
    throw new AppError('Solo un admin puede archivar una recarga de emergencia', 403, 'FORBIDDEN')
  }
  const r = await repo.archivar(id, motivo)
  switch (r.estado) {
    case 'archivada':    return
    case 'no_existe':    throw new NotFoundError('Recarga')
    case 'ya_archivada': throw new ConflictError('La recarga ya estaba archivada')
    case 'en_factura':
      throw new ConflictError(
        `La recarga está cuadrada en la factura ${r.folios}. Reabre la factura y suelta ` +
        'el renglón (o pásalo a la recarga buena) antes de archivarla.'
      )
  }
}

export async function restaurar(id: number, esAdmin: boolean): Promise<void> {
  const actual = await repo.findById(id)
  if (!actual) throw new NotFoundError('Recarga')
  if (actual.emergencia && !esAdmin) {
    throw new AppError('Solo un admin puede restaurar una recarga de emergencia', 403, 'FORBIDDEN')
  }
  let r: repo.ResultadoRestaurar
  try {
    r = await repo.restaurar(id)
  } catch (err) {
    // Lo revisa el repo bajo candado; el índice es la última palabra.
    if (esLlaveDuplicada(err, 'UQ_recargas_vale')) throw new ConflictError('Su vale ya lo usa otra recarga')
    throw err
  }
  switch (r.estado) {
    case 'restaurada':   return
    case 'no_existe':    throw new NotFoundError('Recarga')
    case 'no_archivada': throw new ConflictError('La recarga no estaba archivada')
    case 'vale_usado':
      throw new ConflictError(
        `El vale ${r.folio} ya lo usa otra recarga (la ${r.recarga_id}): restaurarla dejaría ` +
        'dos recargas con el mismo vale. Archiva primero esa otra.'
      )
    case 'vale_cancelado':
      throw new ConflictError(`El vale ${r.folio} está cancelado. Quítale la cancelación primero.`)
  }
}
