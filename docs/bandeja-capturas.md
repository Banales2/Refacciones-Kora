# Bandeja de fotos pendientes

Las fotos del ticket y del vale llegan antes de que el encargado registre el
vale: tarda un día, rara vez dos. La recarga exige un vale dado de alta, así que
lo leído de la foto no tenía dónde quedarse. La bandeja lo guarda mientras
tanto (migración **083**, `capturas_recarga`).

Está en **Vales de gasolina → Fotos pendientes**, con un contador en la
pestaña.

```
foto ─► se lee (lecturaTicketService) ─► captura pendiente
                                            │
            ¿existe un vale libre con ese número?
              sí ─► "Lista para revisar"      no ─► "Esperando vale"
                          │                            │ el encargado registra el vale
                          │                            └──► se liga sola
                          ▼
        Revisar y aprobar (editor, responsable, admin)
        ─► formulario de recarga de siempre ─► recarga
```

## Reglas

- **Cada foto es una captura.** Se suben varias a la vez (botón, "Pegar" o
  Ctrl+V desde WhatsApp Web), de una en una contra la API.
- **Se liga al vale por su NÚMERO** (`capturasLigado.ts`), igual que en el
  formulario. Si dos vales libres comparten número, desempatan las letras si se
  leyeron, la sucursal de la captura y la unidad reconocida por las placas. Si
  aun así hay dos, se queda esperando y alguien corrige el número con el lápiz.
- **Al registrar o corregir un vale**, las capturas que lo esperaban se ligan
  solas (`valesGasolinaService.create/update` → `alRegistrarVale`). Si eso
  falla, el alta del vale no falla: las capturas siguen esperando.
- **"Esperando vale" se agrupa por carga**: una tarjeta por número de vale
  ("0119" y "TN-0119" juntas; TN-0119 y GT-0119 aparte), con el tablero junto
  a su ticket. Sin número ni ticket, cada foto va sola. La tarjeta va en
  corto (unidad, chofer, litros, importe, km, fecha y cuántos avisos); las
  fotos y todo lo demás se ven con el **lápiz**.
- **A los 2 días sin vale se marca en rojo**: alguien cargó con un vale que nadie
  registró.
- **Las capturas de un mismo vale se aprueban juntas como UNA recarga**: la foto
  del vale aparte, los tanques de un trailer. Cada foto con ticket llena su
  ticket en el formulario.
- **Aprobar pasa por `recargasService.create`**, con todas sus validaciones. La
  bandeja no se salta nada; solo guarda lo leído. Si dos personas aprueban a la
  vez, el índice de un vale por recarga detiene la segunda.
- **Si el vale ya se usó** en una recarga capturada a mano, la tarjeta lo avisa
  y se descarta.
- **La foto se guarda solo mientras está pendiente.** Al aprobar o descartar se
  borra (NULL): solo sirve para revisar.

## Varios tickets (trailers)

Un trailer carga cada tanque aparte: un ticket por tanque, casi siempre en
fotos separadas, y casi siempre solo una trae el vale.

- Las capturas del mismo vale se juntan en una tarjeta ("3 tickets") y se
  aprueban como **una** recarga, cada ticket en su renglón (máximo 3).
- **La foto del tanque sin vale se junta sola** con la de su misma carga que sí
  lo trae (`capturasLigado.juntarTanques`):
  - **Otro tanque** (`mismosTanques`): misma fecha y gasolinera, placas que no
    se contradigan, 90 min o menos, y además el mismo chofer (WhatsApp), las
    mismas placas o despachos seguidos. Los despachos NO tienen que ser
    seguidos: en Vázquez la secuencia es de toda la estación (8471268 y 8471280
    fueron dos tanques del mismo trailer).
  - **La foto del vale mandada aparte** (`deEsteVale`): no trae fecha de ticket
    ni gasolinera, así que se ata por el mismo chofer (WhatsApp, fotos con 7 min o menos de diferencia: con 2 h, el ticket de una
    carga nueva se juntaba con el vale de la anterior aún pendiente), el
    **mismo km** en vale y ticket (±50) o la misma unidad por placas.
  - **Lo leído no veta cuando hay una prueba fuerte** (mismo chofer o mismo km).
    Cada carga que se partió en la bandeja fue un dato leído que dijo "no son
    la misma" mientras todo lo demás coincidía:

    | Caso | Dato que vetó |
    |---|---|
    | Vázquez, TN-0109 | Placa del vale escrita a mano leída "95AT95" por "95AT9S" |
    | Dakota, GT-0006 | Fecha del vale "01/12/26" leída como 1 de noviembre |
    | Vázquez, TN-0115 | El ticket trae las placas de la **tarjeta de crédito** (PA8165B), no las de la unidad (PD-8791-C); km 75684 igual en ticket, vale y tablero |

    Con prueba fuerte, placas y fecha que no cuadran solo dejan un **aviso**
    en el ticket. Sin prueba fuerte (fotos sueltas desde la oficina) sí vetan,
    con placas comparadas tolerando S/5, O/0, I/1, B/8, Z/2, G/6 y un carácter.
  - El km del tablero va a **todos** los tanques de la carga, también al que
    llega después de que el tablero ya se le puso a otro tanque.
  - **La foto del tablero se queda con sus tickets** como evidencia del km. Si
    el ticket ya tiene vale, entra a su grupo; si no, se ata al ticket
    (`lectura.junto_a`) y entra en cuanto el ticket tenga vale
    (`capturasLigado.arrastrarTableros`). Si su ticket se resuelve sin ella,
    se descarta. Solo si todas las candidatas apuntan al mismo vale;
  si no, se queda esperando y alguien escribe el número con el lápiz. Corre al
  subir cada foto y al corregir un número de vale, así que da igual cuál llegue
  primero.
- Dos tanques por monto fijo dan los mismos litros, importe y minuto: con
  despachos distintos **no** se marcan como repetidos.
- **Dos tickets en una sola foto**: solo se lee uno, y la captura avisa
  ("la foto trae 2 tickets y solo se leyó uno") para subirlos por separado o
  capturar el otro a mano.

## Repetidas y lecturas dudosas

Avisos en la tarjeta (`capturasAlertas.ts`). En rojo los graves, que traen el
botón **"Descartar: ya está registrada"**; en naranja los que solo hay que
mirar. También salen arriba del formulario al revisar.

**Evidencia repetida (error humano)**

| Caso | Cómo se reconoce | |
|---|---|---|
| La misma foto otra vez | Huella SHA-256 de los bytes (migración **084**). Se rechaza al subirla, **antes de leerla**: no se paga la lectura | bloquea |
| Otra toma del mismo ticket, sin duda | Mismo despacho en la misma gasolinera **y** mismos litros e importe (sin fecha ni vale que se contradigan) | **se junta sola** (`capturasLigado.fusionarRepetidas`): queda la que trae el vale en la foto (si no, la más vieja), hereda el km y el vale que le falten y los tableros atados a la otra; la otra se descarta |
| Otra toma del mismo ticket en la bandeja | Mismo despacho, o mismos litros + importe + fecha + hora | grave |
| Ya registrada como recarga | Mismo despacho en la gasolinera; o despacho casi igual con litros/importe que cuadran; o mismos litros + importe + día **en la misma unidad** | grave |
| Mismos litros e importe ese día, otra unidad | Las cargas de $1,000 se repiten entre unidades | aviso |

**Lectura dudosa (error de la IA)**

| Caso | Cómo se reconoce | |
|---|---|---|
| Vale mal leído → ligada al vale de otra unidad | Las placas de la foto son de otra unidad que la del vale. Solo aviso: Servigaso imprime las placas de la cuenta | aviso |
| Ticket anterior al vale | No se puede cargar antes de recibir el vale | grave |
| Ticket muy posterior al vale (más de 7 días) | | aviso |
| Vale de otra gasolinera | Las letras del vale no son las que se cargan ahí (`seriesVales.ts`) | aviso |
| Precio por litro fuera de $15 a $40 | Litros o importe mal leídos | aviso |

Las alertas se calculan con todas las pendientes, también las de otras
sucursales: una foto repetida sigue siéndolo aunque la haya subido otro patio.

**Candado en la API**: un despacho no se registra dos veces en la misma
gasolinera (`recargasService.validarDespachos`), venga la recarga de la bandeja,
del formulario o de una corrección. Ni dos tickets de la misma recarga con el
mismo despacho.

## Correcciones

`correccion` (JSON) guarda lo que se corrigió, aparte de lo leído, para que
quien aprueba vea qué cambió ("Km: 205803 → 205830"). Una corrección en `null`
borra el dato leído.

- **El chofer** corregirá por WhatsApp cuando exista el bot (llamará a
  `capturasService.corregir`). Es opcional: si no corrige nada, se aprueba lo
  leído.
- **La oficina** puede dejar lista la carga mientras espera vale: el **lápiz**
  de la tarjeta de "Esperando vale" abre sus fotos (con avisos y el botón de
  descartar cada una) y cambia de una vez el número de vale y la unidad (a
  todas sus fotos), el chofer, el km y el producto (a sus tickets) y los
  litros, importe, despacho, fecha y hora de cada ticket. Solo se manda lo que
  cambió; la unidad, solo si se tocó (el ticket puede traer las placas de la
  tarjeta de crédito). Al aprobar, el formulario de recarga sale con eso. El
  chofer corregido (`correccion.conductor_id`, también en la columna) y la
  unidad corregida (`correccion.vehiculo_id`) mandan sobre los del vale; si la
  unidad no es la del vale, se avisa y al guardar se le corrige al vale. Sin
  permiso de corregir, el botón es un ojo: solo ver.
- **Al revisar y aprobar** también se puede cambiar la unidad, si el vale se
  registró con otra. La recarga queda en la unidad elegida y, al guardar, el
  vale se corrige a esa misma (`corregir_vale`), con su registro en la bitácora.
- Cambiar el número de vale suelta la captura de su vale y la vuelve a buscar.
- **El vale está cancelado**: la tarjeta lo dice y ahí mismo se le quita la
  cancelación (`ValeCancelado`), sin ir a la pestaña de vales. Al regresarlo, sus
  fotos se ligan solas. Lo mismo al elegir un vale cancelado para una recarga en
  la flota, en la ficha de la unidad o desde la factura. Solo quien puede
  cancelar ese vale puede regresarlo; a los demás se les dice a quién pedírselo.

## Permisos

| | admin | editor | responsable | practicante |
|---|---|---|---|---|
| Ver y subir fotos | ✓ | ✓ | ✓ (su sucursal) | ✓ |
| Corregir, descartar, aprobar | ✓ | ✓ | ✓ (su sucursal) | — |

La sucursal de una captura es la de quien la subió, o la del vale al ligarse.
El responsable solo ve las de su sucursal.

## API

| | |
|---|---|
| `POST /api/capturas` | `{ imagen, media_type }` → lee y guarda |
| `GET /api/capturas` | pendientes |
| `GET /api/capturas/{id}/foto` | la foto |
| `POST /api/capturas/{id}/correccion` | campos que cambian |
| `POST /api/capturas/{id}/descartar` | `{ motivo? }` |
| `POST /api/capturas/aprobar` | `{ captura_ids, vehiculo_id, recarga, corregidas? }` |
