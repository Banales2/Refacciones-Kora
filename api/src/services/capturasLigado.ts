import * as capturasRepo from '../repositories/capturasRepo'
import * as valesRepo from '../repositories/valesGasolinaRepo'
import type { Captura } from '../repositories/capturasRepo'
import type { ValeGasolina } from '../repositories/valesGasolinaRepo'
import { letrasDeVale, numeroDeVale } from '../shared/vales'
import { normalizarDespacho } from '../shared/despacho'
import { lecturaEfectiva } from './capturasAlertas'

/**
 * Ligar capturas de la bandeja con su vale, por el NÚMERO del folio.
 *
 * Vive aparte de `capturasService` para que el alta de vales pueda llamarlo
 * sin traerse el servicio de recargas (y su ciclo de imports).
 *
 * Solo liga cuando hay UN vale posible. Dos sucursales pueden repetir número
 * con distintas letras (SV-0020 y TN-0020); para desempatar se usan, en orden,
 * las letras si se leyeron, la sucursal de la captura y la unidad que se
 * reconoció por las placas de la foto. Si aun así hay dos, se queda esperando
 * y lo resuelve una persona corrigiendo el número.
 */

/** ¿Este vale puede ser el de esta captura? Por número, y por letras si las hay. */
function corresponde(c: Captura, v: ValeGasolina): boolean {
  const n = numeroDeVale(c.vale_numero)
  if (!n || numeroDeVale(v.folio) !== n) return false
  const letras = letrasDeVale(c.vale_numero)
  return !letras || letrasDeVale(v.folio) === letras
}

/** Quita candidatos con un criterio, solo si deja al menos uno. */
function acotar<T>(xs: T[], filtro: (x: T) => boolean): T[] {
  const ys = xs.filter(filtro)
  return ys.length ? ys : xs
}

/** Los vales que todavía se pueden gastar. */
async function valesLibres(): Promise<ValeGasolina[]> {
  return (await valesRepo.findAll()).filter((v) => v.estado === 'creado' || v.estado === 'perdido')
}

/** Busca el vale de una captura que todavía no lo tiene. Devuelve si la ligó. */
export async function ligarCaptura(c: Captura, libres?: ValeGasolina[]): Promise<boolean> {
  if (c.vale_id != null || !numeroDeVale(c.vale_numero)) return false
  let candidatos = (libres ?? await valesLibres()).filter((v) => corresponde(c, v))
  if (candidatos.length > 1 && c.sucursal_id != null) {
    candidatos = acotar(candidatos, (v) => v.sucursal_id === c.sucursal_id)
  }
  const vehiculo = c.lectura.vehiculo_id
  if (candidatos.length > 1 && vehiculo != null) {
    candidatos = acotar(candidatos, (v) => v.vehiculo_id === vehiculo)
  }
  if (candidatos.length !== 1) return false
  return capturasRepo.ligarVale(c.id, candidatos[0].id)
}

/**
 * Se acaba de registrar (o corregir) un vale: las capturas que lo esperaban se
 * ligan solas. Es lo que hace que la foto del lunes encuentre el vale que el
 * encargado registró el martes sin que nadie se acuerde de buscarla.
 *
 * Nunca hace fallar el alta del vale: si algo sale mal aquí, las capturas
 * siguen esperando y se pueden ligar corrigiendo el número.
 */
export async function alRegistrarVale(vale: ValeGasolina): Promise<void> {
  try {
    const esperando = await capturasRepo.findEsperandoVale()
    const libres = await valesLibres()
    for (const c of esperando) {
      // Solo las que podrían ser de este vale; `ligarCaptura` decide entre
      // todos los libres, por si el número también es de otro.
      if (corresponde(c, vale)) await ligarCaptura(c, libres)
    }
  } catch (err) {
    console.error('[capturas] no se pudieron ligar al registrar el vale', vale.id, err)
  }
}

// ── Varios tanques, varias fotos ────────────────────────────────────────────
//
// Un trailer carga cada tanque aparte y la bomba imprime un ticket por tanque.
// Llegan en fotos separadas, y casi siempre solo una trae el vale. La foto del
// otro tanque se quedaría sin número para siempre; aquí se junta sola con la
// que sí lo trae, por lo que comparten los tickets de una misma carga.

/** Despachos de la misma bomba con a lo más esta distancia: tanques seguidos. */
const DESPACHOS_SEGUIDOS = 5
/** Minutos entre tickets de la misma carga cuando no hay despacho que comparar. */
const MINUTOS_MISMA_CARGA = 30

function minutos(hora: string | null): number | null {
  const m = hora?.match(/^(\d{2}):(\d{2})$/)
  return m ? Number(m[1]) * 60 + Number(m[2]) : null
}

function placas(p: string | null): string | null {
  const s = p?.toUpperCase().replace(/[^A-Z0-9]/g, '') ?? ''
  return s.length >= 5 ? s : null
}

/**
 * ¿Son tickets de la misma carga? Misma fecha y misma gasolinera, y además:
 * despachos seguidos (tanque tras tanque en la misma bomba), o pocos minutos
 * de diferencia sin placas que se contradigan.
 */
function mismaCarga(a: Captura, b: Captura): boolean {
  const la = lecturaEfectiva(a), lb = lecturaEfectiva(b)
  if (!la.fecha || la.fecha !== lb.fecha) return false
  if (la.gasolinera_id == null || la.gasolinera_id !== lb.gasolinera_id) return false
  const da = Number(normalizarDespacho(la.despacho)), db = Number(normalizarDespacho(lb.despacho))
  if (da && db) return da !== db && Math.abs(da - db) <= DESPACHOS_SEGUIDOS
  const ma = minutos(la.hora), mb = minutos(lb.hora)
  if (ma == null || mb == null || Math.abs(ma - mb) > MINUTOS_MISMA_CARGA) return false
  const pa = placas(la.placas), pb = placas(lb.placas)
  return !(pa && pb && pa !== pb)
}

/**
 * Junta las fotos de ticket sin número de vale con la foto de su misma carga
 * que sí lo trae. Solo si todas las candidatas apuntan al MISMO vale: si dos
 * cargas distintas se parecen, no se adivina y alguien escribe el número.
 */
export async function juntarTanques(): Promise<void> {
  const pendientes = await capturasRepo.findPendientes()
  const sueltas = pendientes.filter((c) => c.vale_id == null && !numeroDeVale(c.vale_numero)
    && (c.lectura.litros != null || c.lectura.importe != null))
  const conVale = pendientes.filter((c) => numeroDeVale(c.vale_numero))
  for (const c of sueltas) {
    const hermanas = conVale.filter((o) => mismaCarga(c, o))
    const numeros = new Set(hermanas.map((o) => numeroDeVale(o.vale_numero)))
    if (numeros.size !== 1) continue
    const h = hermanas[0]
    const vales = new Set(hermanas.map((o) => o.vale_id))
    const valeId = vales.size === 1 ? h.vale_id : null
    const lectura = {
      ...c.lectura,
      avisos: [...c.lectura.avisos,
        `Se juntó con otra foto de la misma carga (otro tanque) que trae el vale ${h.vale_folio ?? h.vale_numero}.`],
    }
    await capturasRepo.heredarVale(c.id, h.vale_numero!, valeId, lectura)
  }
}
