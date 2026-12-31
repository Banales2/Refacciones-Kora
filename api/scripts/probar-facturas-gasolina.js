// Prueba la verificación de facturas de gasolina sin base de datos: qué ticket
// se propone, folios repetidos, sumas al centavo, qué despacho se corrige al
// sellar, y que un vale regresado ligue las fotos que lo esperaban.
//
//   cd api
//   npm run build
//   npm test
//
// No prueba el SQL: las consultas se contestan en memoria.
const assert = require('assert')
const R = (n) => require(require('path').join(__dirname, '..', 'dist', 'src', n))
const db = R('shared/db')
const sinBase = async () => { throw Error('BASE REAL: no permitido') }
db.getPool = sinBase
const repo = R('repositories/facturasGasolinaRepo'), gas = R('repositories/gasolinerasRepo')
const s = R('services/facturasGasolinaService')
const { mismoFolio } = R('shared/folioFactura')
const { RFC_EMPRESA } = R('shared/empresa')

let renglones, tickets, facturas
const guardarYSellar = repo.guardarYSellar
Object.assign(repo, {
  findById: async () => ({ id: 1, conciliada_en: null }),
  renglones: async () => renglones, candidatas: async () => tickets,
  ticketsEnOtraGasolinera: async () => [], findByUuid: async () => null,
  findByFolioEquivalente: async (_g, f) => facturas.filter((x) => mismoFolio(x.folio, f)),
  crear: async () => 2, crearImportada: async () => 3,
})
gas.findByPermiso = async () => ({ id: 1, nombre: 'Vázquez' })

const ren = (o) => ({ id: 1, cantidad: 40, importe_con_iva: 1000, iva_estimado: false, ticket_id: null, despacho: null, ...o })
const tic = (o) => ({ litros: 40, costo: 1000, despacho: null, dias_despues: 0, ...o })
async function propuesta(rs, ts) {
  renglones = rs; tickets = ts
  return (await s.candidatas(1)).renglones.map((r) => [r.sugerido_ticket_id, r.sugerido_por])
}
const xml = (subtotal, importe, o = {}) => ({
  uuid: 'U', serie: 'G', folio: '44703', fecha: '2026-12-20', permiso_cre: 'PL/1', emisor_rfc: 'X',
  receptor_rfc: RFC_EMPRESA, subtotal, iva: 0, total: subtotal,
  renglones: [{ descripcion: 'Diesel', cantidad: 1, importe, iva: 0, despacho: null }], ...o,
})
const aMano = (folio) => s.crear({ gasolinera_id: 1, folio, renglones: [] }, 'x')

/** Corre `guardarYSellar` de verdad con una base de mentiras; devuelve los despachos que escribió. */
async function sellar(pares, confirmarSinCasar, sinCasar = 0) {
  const escritos = {}
  const request = () => {
    const p = {}
    const q = {
      input: (k, _t, v) => { p[k] = v; return q },
      query: async (sqlTexto) => {
        if (/SELECT conciliada_en/.test(sqlTexto)) return { recordset: [{ conciliada_en: null }] }
        if (/COUNT\(\*\) AS n/.test(sqlTexto)) return { recordset: [{ n: sinCasar }] }
        if (/t\.despacho AS ticket/.test(sqlTexto)) return { recordset: pares }
        if (/SET despacho/.test(sqlTexto)) { assert(p.tid, 'despacho sin ticket'); escritos[p.tid] = p.despacho }
        return { recordset: [], rowsAffected: [1] }
      },
    }
    return q
  }
  db.getPool = async () => ({ transaction: () => ({ begin: async () => {}, commit: async () => {}, rollback: async () => {}, request }) })
  try {
    const r = await guardarYSellar(1, [], { confirmarSinCasar, quien: 'x', nota: null })
    return { estado: r.estado, escritos }
  } finally { db.getPool = sinBase }
}

const casos = {
  'litros iguales se proponen': async () =>
    assert.deepEqual(await propuesta([ren()], [tic({ id: 10 })]), [[10, 'cantidad']]),
  'otro despacho no se propone, ni por litros ni por importe': async () => {
    assert.deepEqual(await propuesta([ren({ despacho: '576356-0' })], [tic({ id: 10, despacho: '812999' })]), [[null, null]])
    assert.deepEqual(await propuesta([ren({ despacho: '576356' })], [tic({ id: 10, litros: 40.05, despacho: '812999' })]), [[null, null]])
  },
  'mismo despacho, un dígito mal, o ticket sin despacho sí': async () => {
    assert.deepEqual(await propuesta([ren({ despacho: '576356-0' })], [tic({ id: 10, despacho: '0576356' })]), [[10, 'despacho']])
    assert.deepEqual(await propuesta([ren({ despacho: '576356' })], [tic({ id: 10, despacho: '576358' })]), [[10, 'despacho_aprox']])
    assert.deepEqual(await propuesta([ren({ despacho: '576356' })], [tic({ id: 10 })]), [[10, 'cantidad']])
  },
  'con los mismos litros gana el que cuesta lo mismo': async () => {
    const ts = [tic({ id: 10, costo: 950 }), tic({ id: 11 })]
    assert.deepEqual(await propuesta([ren()], ts), [[11, 'cantidad']])
    // Y un renglón no le quita a otro el suyo exacto.
    assert.deepEqual(await propuesta([ren({ importe_con_iva: 900 }), ren({ id: 2 })], ts), [[10, 'cantidad'], [11, 'cantidad']])
  },
  'mismo dinero y litros casi iguales sigue saliendo por importe': async () =>
    assert.deepEqual(await propuesta([ren()], [tic({ id: 10, litros: 40.05 })]), [[10, 'importe']]),
  'folio repetido escrito de otra forma': async () => {
    facturas = [{ folio: 'G-44703', fecha: '2026-12-20', importada: true }]
    for (const f of ['G-44703', 'G44703', 'g 44703', '44703', '044703']) await assert.rejects(aMano(f), /ya tiene la factura/, f)
    for (const f of ['CF-44703', '4703', 'G-144703']) await aMano(f)
  },
  'importar: choca con la de mano, no con otra serie importada': async () => {
    for (const f of ['G-44703', 'G44703', '44703']) {
      facturas = [{ folio: f, fecha: '2026-12-20', importada: false }]
      await assert.rejects(s.importar(xml(100, 100), 'x'), /capturada a mano/, f)
    }
    facturas = [{ folio: 'G-44703', fecha: '2026-12-20', importada: true }]
    await s.importar(xml(100, 100, { serie: null }), 'x')
  },
  'un centavo de redondeo pasa siempre; dos, nunca': async () => {
    facturas = []
    for (let c = 100000; c < 120000; c += 7) {
      await s.importar(xml(c / 100, (c + 1) / 100), 'x')
      await assert.rejects(s.importar(xml(c / 100, (c + 2) / 100), 'x'), /No se importó/)
    }
  },
  'al sellar solo se corrige el despacho vacío o con un dígito mal': async () => {
    const pares = [
      { id: 1, ticket: null, renglon: '576356' }, { id: 2, ticket: '576358', renglon: '576356' },
      { id: 3, ticket: '812999', renglon: '576356' }, { id: 4, ticket: '576356', renglon: '576356' },
    ]
    assert.deepEqual(await sellar(pares, true), { estado: 'sellada', escritos: { 1: '576356', 2: '576356' } })
    assert.deepEqual(await sellar(pares, false, 1), { estado: 'sin_casar', escritos: {} })
  },
  'regresar un vale cancelado liga la foto que lo esperaba': async () => {
    const vr = R('repositories/valesGasolinaRepo'), ar = R('repositories/archivadoRepo'), cr = R('repositories/capturasRepo')
    const vale = { id: 7, folio: 'TN-0119', estado: 'archivado', creado_por: 'a', capturado_por: 'a', conductor_id: 1, vehiculo_id: 1 }
    const foto = { id: 5, vale_id: null, vale_numero: 'TN-0119', lectura: {}, conductor_id: 1 }
    let ligada = null
    vr.findById = async () => ({ ...vale }); vr.findAll = async () => [vale]
    ar.restaurar = async () => { vale.estado = 'perdido'; return true }
    cr.findEsperandoVale = async () => [foto]; cr.findPendientes = async () => [foto]
    cr.ligarVale = async (c, v) => { ligada = [c, v]; return true }
    await assert.rejects(R('services/valesGasolinaService').restaurar(7, 'otro'), /Solo puedes/)
    assert.equal(ligada, null)
    await R('services/valesGasolinaService').restaurar(7)
    assert.deepEqual(ligada, [5, 7])
  },
}

;(async () => {
  let mal = 0
  for (const [nombre, f] of Object.entries(casos)) {
    try { await f(); console.log('ok   ', nombre) } catch (e) { mal++; console.log('FALLA', nombre, '\n     ', e.message) }
  }
  console.log(mal ? `${mal} caso(s) fallaron` : `Todo bien: ${Object.keys(casos).length} casos`)
  process.exit(mal ? 1 : 0)
})()
