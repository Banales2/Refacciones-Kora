// Prueba la clase que se le muestra a cada tag, sin base de datos (`npm test`).
// El filtro de cruces lo hace el SQL y aquí no se prueba.
const assert = require('assert')
const R = (n) => require(require('path').join(__dirname, '..', 'dist', 'src', n))
const repo = R('repositories/facturasCasetasRepo')
const f = (tag, caseta, clase, n, ultimo = '2026-12-01T10:00:00') => ({ tag, caseta, descripcion: caseta, clase, n, ultimo })

repo.tags = async () => ['TRAILER', 'EMPATE', 'POCOS', 'NUEVO', 'AUTO'].map((tag, id) => ({ id, tag }))
repo.clasesDeTags = async () => [
  f('TRAILER', '155', 9, 3, '2026-12-09T10:00:00'), f('TRAILER', '155', 5, 10), f('TRAILER', '156', 5, 20, '2026-12-05T10:00:00'),
  f('EMPATE', '155', 5, 6), f('EMPATE', '155', 6, 6),
  f('POCOS', '155', 3, 9), f('AUTO', '155', 1, 12),
]

R('services/facturasCasetasService').tags().then((ts) => {
  const t = Object.fromEntries(ts.map((x) => [x.tag, x]))
  const ver = (n) => [t[n].clases.map((c) => [c.clase, c.nombre, c.cruces]), t[n].clase_segura]
  assert.deepEqual(ver('TRAILER'), [[[5, 'camión 5 ejes', 30], [9, 'camión 9 ejes', 3]], true])
  assert.equal(t.TRAILER.clases[0].ultimo_cruce, '2026-12-05T10:00:00')
  assert.deepEqual(t.TRAILER.clases[0].casetas.map((c) => c.caseta), ['156', '155'])
  assert.deepEqual(ver('EMPATE'), [[[6, 'camión 6 ejes', 6], [5, 'camión 5 ejes', 6]], false])
  assert.deepEqual(ver('POCOS'), [[[3, 'autobús 3 ejes o camión 3 ejes', 9]], false])
  assert.deepEqual(ver('NUEVO'), [[], false])
  assert.deepEqual(ver('AUTO'), [[[1, 'automóvil', 12]], true])
  console.log('Todo bien: clases de tags')
  process.exit(0)
}).catch((e) => { console.log('FALLA', e.message); process.exit(1) })
