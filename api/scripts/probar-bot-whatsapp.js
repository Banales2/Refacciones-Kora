// Prueba las conversaciones del bot de WhatsApp de choferes, de punta a punta,
// sin base de datos, sin Meta y sin IA: los tres se simulan en memoria.
//
//   cd api
//   npm run build
//   npm test
//
// Lo leído de cada foto se inventa aquí: no prueba la lectura (para eso está
// probar-lectura-tickets.js) ni el SQL de los repositorios.
const assert = require('assert')
const D = require('path').join(__dirname, '..', 'dist', 'src')
const R=n=>require(D+'/'+n)
process.env.WHATSAPP_GRAPH_VERSION = ''
Object.assign(process.env,{WHATSAPP_TOKEN:'x',WHATSAPP_PHONE_NUMBER_ID:'1',ANTHROPIC_API_KEY:'x'})
const st=global.setTimeout; global.setTimeout=(f,ms,...a)=>st(f,Math.min(ms/50,200),...a)
const cr=R('repositories/capturasRepo'),wr=R('repositories/whatsappRepo'),vr=R('repositories/valesGasolinaRepo')
const lt=R('services/lecturaTicketService'),cs=R('services/conductoresService'),sv=R('services/seriesVales')
const db=R('shared/db'); db.getPool=async()=>{throw Error('BASE REAL: no permitido')}
let caps,msgs,enviados,eventos,pregunta,vales,modeloResp,fotos
const copy=x=>JSON.parse(JSON.stringify(x))
const get=id=>caps.find(c=>c.id===id)
const view=c=>({...copy(c),vale_folio:vales.find(v=>v.id===c.vale_id)?.folio??null})
const pend=c=>c&&c.estado==='pendiente'
Object.assign(cr,{
 findPendientes:async()=>caps.filter(pend).map(view), findById:async i=>get(i)?view(get(i)):null,
 findByIds:async is=>caps.filter(c=>is.includes(c.id)).map(view),
 findEsperandoVale:async()=>caps.filter(c=>pend(c)&&c.vale_id==null&&c.vale_numero).map(view),
 create:async d=>{const id=caps.length+1;caps.push({id,creado_en:new Date().toISOString(),origen:d.origen,telefono:d.telefono,conductor_id:d.conductorId,sucursal_id:d.sucursalId,lectura:d.lectura,correccion:null,vale_numero:d.valeNumero,vale_id:null,tiene_foto:!!d.foto,estado:'pendiente',hash:d.fotoHash});return id},
 ligarVale:async(i,v)=>{const c=get(i);if(!pend(c)||c.vale_id!=null)return false;c.vale_id=v;return true},
 corregir:async(i,k,n,s)=>{const c=get(i);if(!pend(c))return false;c.correccion=k;c.vale_numero=n;if(s)c.vale_id=null;return true},
 guardarCorreccion:async(i,k)=>{get(i).correccion=k;return true}, asignarSucursal:async()=>{},
 descartar:async(i,m)=>{const c=get(i);if(!pend(c))return false;c.estado='descartada';c.motivo=m;return true},
 findPorHuella:async h=>caps.find(c=>c.hash===h&&c.estado!=='descartada')??null,
 heredarVale:async(i,n,v,l)=>{const c=get(i);if(!pend(c)||c.vale_numero||c.vale_id!=null)return false;Object.assign(c,{vale_numero:n,vale_id:v,lectura:copy(l)});return true},
 actualizarLectura:async(i,l)=>{get(i).lectura=copy(l)},
 findUltimaDeTelefono:async t=>{const c=caps.filter(c=>pend(c)&&c.telefono===t&&c.lectura.contenido!=='tablero').pop();return c?view(c):null}})
Object.assign(wr,{
 anotarLlegada:async(mid,tel,tipo)=>{const o=msgs.find(m=>m.mid===mid);if(o)return{id:o.id,estado:'atendido'};const m={id:msgs.length+1,mid,tel,tipo};msgs.push(m);return{id:m.id,estado:'nuevo'}},
 anotarFin:async(i,c,n)=>Object.assign(msgs.find(m=>m.id===i),{fin:1,cap:c,nota:n}),
 reclamarTanda:async t=>{const f=msgs.filter(m=>m.tel===t&&m.tipo==='foto'&&!m.resp);if(f.some(m=>!m.fin))return[];f.forEach(m=>m.resp=f[0]?.id);return f.map(m=>({captura_id:m.cap,nota:m.nota}))},
 telefonosConTandaAbierta:async()=>new Set(msgs.filter(m=>m.tipo==='foto'&&!m.resp).map(m=>m.tel)),
 anotarPie:async(mid,tel,x)=>msgs.push({id:msgs.length+1,mid:'pie'+mid,tel,tipo:'pie',nota:x}),
 tomarPies:async t=>msgs.filter(m=>m.tel===t&&m.tipo==='pie'&&!m.resp).map(m=>(m.resp=1,m.nota)),
 capturasDeSuTanda:async(t,c)=>{const m=msgs.find(m=>m.cap===c);return m?msgs.filter(o=>o.resp===m.resp&&o.cap).map(o=>o.cap):[]},
 anotarPreguntaKm:async()=>{pregunta=true},tomarPreguntaKm:async()=>{const p=pregunta;pregunta=false;return p},
 tomarTurnoAyuda:async()=>true,llegoFotoDesde:async()=>false,anotarEvento:async(t,d)=>{eventos.push(t+': '+d)}})
vr.findAll=async()=>vales.map(copy); sv.cargarSeries=async()=>sv.calcularSeries([],[],[])
cs.porTelefono=async()=>({id:7})
const base={contenido:'ticket',tickets_en_foto:1,fecha:null,hora:null,litros:null,importe:null,producto:null,despacho:null,kilometraje:null,placas:null,estacion:null,permiso_cre:null,gasolinera_id:null,vale_folio:null,vale_fecha:null,vale_chofer:null,vale_placas:null,vale_sucursal:null,conductor_id:null,vehiculo_id:null,vehiculo_label:null,sucursal_id:null,avisos:[]}
const T={...base,fecha:'2026-12-28',hora:'10:00',litros:116.3,importe:2900,despacho:'8471268',gasolinera_id:1}
const V={...base,contenido:'vale',tickets_en_foto:0,vale_folio:'TN-0020',vale_fecha:'2026-12-28',vale_chofer:'Juan Perez'}
const K={...base,contenido:'tablero',tickets_en_foto:0,kilometraje:205830}
lt.leerTicket=async b=>copy(fotos[Buffer.from(b,'base64').toString()])
const vacio={litros:null,importe:null,kilometraje:null,despacho:'',fecha:'',hora:'',producto:'',vale_folio:'',ticket:0,nota:''}
lt.anthropic=()=>({messages:{parse:async()=>({stop_reason:'end_turn',parsed_output:{intencion:'correccion',...vacio,...modeloResp}})}})
global.fetch=async(u,i)=>{u=String(u);if(u.endsWith('/messages')){enviados.push(JSON.parse(i.body).text.body);return new Response('{}')}
 if(u.startsWith('http://f/'))return new Response(u.slice(9));return Response.json({url:'http://f/'+u.split('/').pop(),mime_type:'image/jpeg'})}
const wa=R('services/whatsappService'); let n=0
const foto=(k,caption)=>({id:'m'+ ++n,from:'5213312345678',type:'image',image:{id:k,caption}})
const txt=b=>({id:'m'+ ++n,from:'5213312345678',type:'text',text:{body:b}})
const av=(ms,extra={})=>({entry:[{changes:[{value:{messages:ms,...extra}}]}]})
const reset=()=>{caps=[];msgs=[];enviados=[];eventos=[];pregunta=false;modeloResp={};fotos={T:copy(T),V:copy(V),K:copy(K),K0:{...K,kilometraje:null}};vales=[{id:1,folio:'TN-0020',estado:'creado',conductor_id:7,vehiculo_id:3,sucursal_id:1}]}
const viejas=min=>caps.forEach(c=>c.creado_en=new Date(Date.parse(c.creado_en)-min*60000).toISOString())

const rs = R('services/recargasService')
const capturas = R('services/capturasService')
let creadas = 0
rs.create = async () => ({ id: ++creadas })
cr.aprobar = async (ids) => { ids.forEach((i) => { get(i).estado = 'aprobada' }); return ids.length }

const manda = (...ms) => wa.procesarAviso(av(ms))
const km = (c) => c.correccion?.kilometraje ?? c.lectura.kilometraje
const ultimo = () => enviados[enviados.length - 1]
const casos = {
  'carga completa: un mensaje, km y vale puestos': async () => {
    await manda(foto('V'), foto('T'), foto('K'))
    assert.equal(enviados.length, 1)
    assert.equal(km(caps[1]), 205830)
    assert(caps.every((c) => c.vale_id === 1))
    assert(!ultimo().includes('Falta'))
  },
  'tablero ilegible con el km escrito: lo guarda': async () => {
    modeloResp = { kilometraje: 205830 }
    await manda(foto('K0', 'km 205830'))
    assert(!ultimo().includes('No pude guardar'), ultimo())
    assert.equal(km(caps[0]), 205830)
    assert.equal(pregunta, false)
    await manda(foto('T'))
    assert.equal(km(caps[1]), 205830)
  },
  'tablero ilegible con el número solo': async () => {
    await manda(foto('K0', '205830'))
    assert.equal(km(caps[0]), 205830)
  },
  'tablero legible con el mismo km: sin quejas': async () => {
    modeloResp = { kilometraje: 205830 }
    await manda(foto('K', 'km 205830'))
    assert(!ultimo().includes('No pude') && ultimo().includes('205,830'), ultimo())
  },
  'tablero mal leído: manda el km escrito': async () => {
    await manda(foto('K', '205930'))
    assert.equal(km(caps[0]), 205930)
    assert(ultimo().includes('dejé el que escribiste'))
  },
  'tablero ya junto a un ticket anterior: corrige ese ticket': async () => {
    await manda(foto('T'))
    await manda(foto('K', '205930'))
    assert.equal(km(caps[0]), 205930)
  },
  'pie con km y vale en el tablero: pide lo demás': async () => {
    modeloResp = { kilometraje: 205830, vale_folio: '0020' }
    await manda(foto('K0', 'km 205830 vale 0020'))
    assert.equal(km(caps[0]), 205830)
    assert(ultimo().includes('Lo demás'))
  },
  'vale primero y ticket 30 min después: se juntan': async () => {
    await manda(foto('V')); viejas(30); await manda(foto('T'))
    assert.equal(caps[1].vale_id, 1)
    assert(ultimo().includes('TN-0020') && !ultimo().includes('foto del vale'), ultimo())
  },
  'ticket primero y vale 30 min después: se juntan': async () => {
    await manda(foto('T')); viejas(30); await manda(foto('V'))
    assert.equal(caps[0].vale_id, 1)
  },
  'vale primero, dos tanques después: los dos se juntan': async () => {
    fotos.T2 = { ...T, litros: 200, importe: 5000, despacho: '8471280', hora: '10:06' }
    await manda(foto('V')); viejas(30); await manda(foto('T'), foto('T2'))
    assert.deepEqual(caps.map((c) => c.vale_id), [1, 1, 1])
  },
  'vale de hace más de 48 h: no se junta': async () => {
    await manda(foto('V')); viejas(49 * 60); await manda(foto('T'))
    assert.equal(caps[1].vale_numero, null)
  },
  'dos vales sin ticket: no se adivina': async () => {
    fotos.V2 = { ...V, vale_folio: 'TN-0021' }
    await manda(foto('V')); viejas(30); await manda(foto('V2')); viejas(30); await manda(foto('T'))
    assert.equal(caps[2].vale_numero, null)
  },
  'vale ya gastado: no se junta': async () => {
    await manda(foto('V')); viejas(30); caps[0].vale_usado = true; await manda(foto('T'))
    assert.equal(caps[1].vale_numero, null)
  },
  'km del vale y del ticket distintos: no se juntan': async () => {
    fotos.V.kilometraje = 100000; fotos.T.kilometraje = 205830
    await manda(foto('V')); viejas(30); await manda(foto('T'))
    assert.equal(caps[1].vale_numero, null)
  },
  'fecha del ticket anterior al vale: no se juntan': async () => {
    fotos.T.fecha = '2026-12-20'
    await manda(foto('V')); viejas(30); await manda(foto('T'))
    assert.equal(caps[1].vale_numero, null)
  },
  '"siguiente km": no toca la carga anterior y va al ticket que sigue': async () => {
    await manda(foto('T'), foto('V'))
    modeloResp = { kilometraje: 99111 }
    await manda(txt('siguiente km 99111'))
    assert.equal(km(caps[0]), null)
    assert(ultimo().includes('ticket que me mandes'), ultimo())
    fotos.T2 = { ...T, litros: 50, importe: 1250, despacho: '9000001', hora: '18:00' }
    viejas(20)
    await manda(foto('T2'))
    assert.equal(km(caps[3]), 99111)
    assert.equal(km(caps[0]), null)
  },
  '"km" sin "siguiente": sí va a la carga que le falta': async () => {
    await manda(foto('T'), foto('V'))
    modeloResp = { kilometraje: 99111 }
    await manda(txt('km 99111'))
    assert.equal(km(caps[0]), 99111)
  },
  'aprobar: rechaza si cambió algo desde que se abrió': async () => {
    await manda(foto('T'), foto('V'))
    const ids = caps.map((c) => c.id), recarga = { vale_id: 1 }, alcance = { sucursalId: null }
    const vistas = () => Object.fromEntries(caps.map((c) => [c.id, c.corregida_en ?? null]))
    const antes = vistas()
    const aprobar = (v, cuales = ids) => capturas.aprobar(cuales, 3, recarga, 'x', alcance, v)
    caps[0].corregida_en = '2026-12-29T18:00:00.000Z'
    creadas = 0
    await assert.rejects(aprobar(antes), /corrigió esta carga/)
    await assert.rejects(aprobar(vistas(), [ids[0]]), /Llegó otra foto/)
    assert.equal(creadas, 0)
    await aprobar(vistas())
    assert.equal(creadas, 1)
    assert(caps.every((c) => c.estado === 'aprobada'))
  },
  'aprobar desde una pantalla vieja (sin corregidas): sigue funcionando': async () => {
    await manda(foto('T'), foto('V'))
    await capturas.aprobar(caps.map((c) => c.id), 3, { vale_id: 1 }, 'x', { sucursalId: null })
    assert(caps.every((c) => c.estado === 'aprobada'))
  },
}

;(async () => {
  let fallas = 0
  for (const [nombre, caso] of Object.entries(casos)) {
    reset()
    try {
      await caso()
      const errores = eventos.filter((e) => e.startsWith('error'))
      assert.deepEqual(errores, [])
      console.log('ok    ' + nombre)
    } catch (err) {
      fallas++
      console.log('FALLA ' + nombre + '\n      ' + String(err.message).replace(/\n/g, '\n      '))
    }
  }
  console.log(fallas ? fallas + ' fallaron' : 'Todo bien: ' + Object.keys(casos).length + ' casos')
  process.exit(fallas ? 1 : 0)
})()
