// Prueba la lectura de tickets con fotos reales, sin base de datos ni la app.
//
//   cd api
//   npm run build
//   $env:ANTHROPIC_API_KEY = "sk-ant-..."          (PowerShell)
//   $env:TICKET_MODEL = "claude-haiku-5-5"         (opcional; es el de omisión)
//   node scripts/probar-lectura-tickets.js "C:\Users\enriq\Downloads\tickets"
//
// Imprime lo leído de cada foto, para compararlo contra el papel. Cada foto es
// una llamada al API de Anthropic y se cobra (con Haiku, fracciones de centavo).
// No reduce la foto como la pantalla: las de WhatsApp ya vienen chicas.
const fs = require('fs')
const path = require('path')

// La clave puede venir del `.env` de la raíz del proyecto (ignorado por git):
// Node no lo carga solo. Lo que ya esté en el entorno manda sobre el archivo.
const ENV = path.join(__dirname, '..', '..', '.env')
if (fs.existsSync(ENV)) process.loadEnvFile(ENV)

const { leerTicket, SIN_CATALOGO } = require('../dist/src/services/lecturaTicketService')

const TIPOS = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' }

async function main() {
  const carpeta = process.argv[2]
  if (!carpeta) {
    console.error('Uso: node scripts/probar-lectura-tickets.js <carpeta con fotos>')
    process.exit(1)
  }
  const fotos = fs.readdirSync(carpeta).filter((f) => TIPOS[path.extname(f).toLowerCase()]).sort()
  console.log(`${fotos.length} fotos · modelo ${process.env.TICKET_MODEL || 'claude-haiku-5-5'}\n`)

  for (const f of fotos) {
    const datos = fs.readFileSync(path.join(carpeta, f)).toString('base64')
    const inicio = Date.now()
    try {
      // Sin catálogo: la gasolinera se reporta por permiso y nombre leídos.
      const l = await leerTicket(datos, TIPOS[path.extname(f).toLowerCase()], SIN_CATALOGO)
      const s = ((Date.now() - inicio) / 1000).toFixed(1)
      console.log(`── ${f}  (${s} s) · ${l.contenido}`)
      if (l.contenido !== 'ticket') {
        console.log(`   VALE ${l.vale_folio ?? '¿folio?'} · ${l.vale_fecha ?? '¿fecha?'} · suc. ${l.vale_sucursal ?? '—'} · chofer ${l.vale_chofer ?? '—'}`)
      }
      console.log(`   ${l.fecha ?? '¿fecha?'} ${l.hora ?? ''} · ${l.estacion ?? '¿estación?'} · permiso ${l.permiso_cre ?? '—'}`)
      console.log(`   ${l.producto ?? '¿producto?'} · ${l.litros ?? '¿?'} L · $${l.importe ?? '¿?'} · despacho ${l.despacho ?? '—'}`)
      console.log(`   km ${l.kilometraje ?? '—'} · placas ${l.placas ?? '—'} · vale ${l.vale_folio ?? '—'}`)
      for (const a of l.avisos) console.log(`   ! ${a}`)
    } catch (err) {
      console.log(`── ${f}\n   ERROR: ${err.message}`)
    }
    console.log()
  }
}

main()
