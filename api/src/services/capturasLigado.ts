import * as capturasRepo from '../repositories/capturasRepo'
import * as valesRepo from '../repositories/valesGasolinaRepo'
import type { Captura } from '../repositories/capturasRepo'
import type { ValeGasolina } from '../repositories/valesGasolinaRepo'
import { letrasDeVale, numeroDeVale } from '../shared/vales'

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
