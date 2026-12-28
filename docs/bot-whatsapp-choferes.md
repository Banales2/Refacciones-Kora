# Bot de WhatsApp de choferes

El chofer le manda al número del bot la foto del ticket y del vale. El bot la
lee, la mete a la **bandeja de fotos pendientes** (la misma de la oficina, ver
`bandeja-capturas.md`) a su nombre, y le contesta lo leído. Si un dato está mal,
el chofer contesta con el correcto; corregir es opcional.

```
chofer ─► WhatsApp ─► Meta ─► POST /api/whatsapp/webhook
                                  │ firma válida (WHATSAPP_APP_SECRET)
                                  │ teléfono de un chofer dado de alta (085)
                    foto ─────────┼──► baja de Meta ─► bandeja ─► "Recibido ✅ …"
                    texto ────────┴──► corrección de su última carga ─► "Anotado ✏️ …"
```

## Una respuesta por tanda

El chofer manda el vale, los tickets de cada tanque y el tablero en fotos
seguidas (o en un álbum). Cada foto llega en su propia llamada al webhook y
Azure las reparte entre instancias, así que **la tanda se coordina en la base**
(`whatsapp_mensajes`, migración **086**):

- Cada foto se anota al llegar y al terminar de leerse.
- Al terminar, espera 2.5 s y trata de **reclamar la tanda** con un UPDATE
  atómico, que solo prospera si ya no hay fotos de ese chofer en proceso ni
  recién terminadas. La que termina última contesta **un solo mensaje** con la
  carga completa: un renglón por ticket, el km, el vale y lo que falta.
- La misma tabla ataja los reintentos de Meta (id de mensaje único), aunque
  caigan en otra instancia, y decide si un aviso "no soportado" era el de un
  álbum (llegó una foto en esos segundos) o una foto que de verdad no pasó.
- Prueba con 4 fotos reales (vale, 2 tanques, tablero), un segundo entre cada
  una y cada una en una instancia distinta: 1 mensaje, ~12 s desde la primera.
- **El km aparte vive en la base, no en memoria.** La foto del tablero (y el km
  escrito antes del ticket) se guarda como captura de tablero y se junta con su
  ticket en `capturasLigado.juntarTableros`: el ticket de ese chofer más
  cercano en el tiempo (2 h) **que no traiga km**. Esa condición evita que le
  caiga a la carga anterior, que ya tiene el suyo. Funciona aunque el tablero y
  el ticket caigan en instancias distintas o la API se reinicie en medio.
- **En una tanda, el km se junta al cerrarla**, no al leer cada foto. Al leer
  el tablero, los tickets de su propia tanda aún no estaban guardados y el
  único ticket sin km a la vista era el de la carga anterior: el tablero de
  TN-0203 le puso su km al ticket de TN-0133, mandado 37 s antes (diciembre de
  2026). Ahora, con la tanda completa, el tablero va con sus tickets y les da
  el km a los que no lo traen (`cerrarTablerosDeTanda`); después
  `juntarTableros` atiende el km que cruza de tanda (tablero mandado solo).
- **Varias cargas en una tanda** (más de un número de vale): cada tablero va solo
  con la carga que trae su mismo km, en el ticket o escrito en el vale; o, si
  queda un tablero y una carga sin km, con esa. Lo demás no se adivina
  (`sin_adivinar` en la lectura): lo acomoda la oficina. Antes el último km se
  les ponía a todas las cargas (diciembre de 2026). La respuesta da el km y el
  vale de cada ticket y pide mandar una carga a la vez. Si es una sola carga con
  dos tableros que no dicen lo mismo, se le pregunta el km.
- Un tablero sin ticket que le falte km, pero con el **mismo km** que un ticket
  reciente del chofer, se ata a ese ticket como evidencia en vez de quedarse
  suelto.
- El tablero juntado queda en el grupo de su vale, con su foto como evidencia
  del km.
- Un "tablero" con litros o importe leídos es un ticket tomado frente al
  tablero, y se trata como ticket.
- El aviso "no soportado" que Meta manda junto con un álbum no contesta nada.
  Espera hasta **30 s** a que lleguen fotos (revisando cada 5 s, y contando
  las de los 30 s anteriores) antes de decir "esa foto no me llegó". Con 8 s,
  un chofer con mala señal recibió ese aviso y luego sus 3 fotos entraron bien
  (diciembre de 2026). El tope es el límite de ~45 s de la función.
- **La tanda es una carga** (`capturasLigado.juntarTanda`). Al reclamarla, con
  todas sus fotos ya guardadas, si trae un solo número de vale, sus tickets,
  tableros y otras fotos del vale donde el folio no se ve lo toman (antes esa
  foto se quedaba sola como "Sin número de vale" aunque la recarga se
  registrara bien). Que lleguen juntas es la prueba más fuerte: placas o
  fecha que no cuadran solo dejan aviso. Con dos números (dos cargas seguidas)
  no se adivina y quedan las reglas de `juntarTanques`.
- Antes, la foto del vale y su ticket podían quedar partidos en la bandeja: se
  leen a la vez, y el ticket heredaba el número ("0112") de la foto del vale
  antes de que esta se ligara, así que se quedaba sin `vale_id` en "Esperando
  vale" (TN-0112, diciembre de 2026). Ahora, al final de cada junta,
  `ligarEsperando` vuelve a ligar las que tienen número y no vale, empezando
  por el vale de sus hermanas (mismo número y mismo chofer).
- Costo: contestarle a quien escribió primero, dentro de 24 h, no se cobra como
  plantilla (confirmar en los precios vigentes de Meta). Juntar respuestas es
  sobre todo para no llenarle el chat al chofer.

## Conversación

- **Foto** (como imagen, o como documento si es imagen): entra a la bandeja con
  `origen = whatsapp`, el teléfono y el chofer. Contesta litros, importe,
  despacho, fecha, km y vale leídos. Si la carga está completa (ticket, km y
  vale), cierra con ejemplos de cómo corregir ("km 205830", "litros 116.3",
  "importe 2450.50", "vale 0020"): un chofer nuevo no sabe que basta el nombre
  del dato y el número. Si falta algo, el renglón "Falta:" ya trae el formato.
  - La misma foto otra vez: "Esa foto ya la tenía". Otra foto del mismo ticket:
    se deja una sola, y se contesta con el ticket que quedó (`vigentes`).
  - No es ticket, vale ni tablero: le dice **cuál** foto fue y qué se ve
    ("La segunda foto (una llanta) no parece ticket, vale ni tablero…"), que
    la reenvíe si sí era una de esas, o que no pasa nada si no venía al caso.
    Si las demás de la tanda sí entraron, se lo dice. "Cuál" se calcula al
    contestar, por el orden de llegada (`{foto}` en la nota → "La segunda
    foto"); lo mismo para una foto repetida o que no se pudo leer.
  - Vale no visible: le pide escribirlo ("vale 0020").
- **Texto**: se interpreta con el mismo modelo (`TICKET_MODEL`) como corrección
  de **su última carga pendiente de las últimas 48 h** (`capturasCarga.ts`): su
  última foto, las de su misma tanda y las de su mismo vale. Cada dato va a
  donde toca: el vale, a todas las fotos; km, fecha y producto, a todos los
  tickets; litros, importe, despacho y hora, a un solo ticket. Si hay varios y
  no se sabe cuál, el bot los enlista numerados y pide "ticket 2 litros 116.3";
  si aún no llega el ticket, lo pide y no guarda esos datos. Antes todo iba a
  la última foto, que podía ser la del vale (diciembre de 2026). Se guarda en
  `correccion`, aparte de lo leído; en la bandeja sale "Corregido por el chofer:
  Km: 205803 → 205830". Escribir el vale lo liga.
  - **Un número solo** va al dato que falta, si falta uno. Como litros,
    "116.300" es 116.3 (así lo imprime el ticket), no 116300. Con ceros a la
    izquierda ("0020") es el vale, aunque se haya preguntado el km. Litros de
    2000 o más, o un km fuera de rango, no se guardan: se le pide revisarlo.
  - Si algo falla al atender el texto (la IA o la base), se le pide que lo mande
    otra vez.
- **Kilometraje aparte** (ver "Una respuesta por tanda" para cómo se junta): muchos tickets traen el km en 0 (el despachador no
  lo tecleó). Un km en ceros cuenta como "no viene", y el lector lo busca en el
  vale. Si tampoco está, el bot lo pide. El chofer lo manda como **foto del
  tablero** (el lector la reconoce: `contenido = tablero`, odómetro total, nunca
  el TRIP) o como **texto** ("km 205830"):
  - El km del tablero lo **relee Sonnet** (`TABLERO_MODEL`, opcional;
    `claude-sonnet-5-5` por omisión). Haiku confunde los dígitos de 7
    segmentos en fotos giradas y oscuras: un tablero con 287636 lo leyó
    281635/281636 en 10 de 10 intentos; Sonnet, bien 10 de 10. Solo se
    relee la foto del tablero; si la relectura falla, queda la de Haiku.
  - Se guarda en la base como captura de tablero y se junta con el ticket de
    ese chofer sin km más cercano en 2 horas, llegue antes o después.
  - **Km escrito** (`aplicarKm`): si a algún ticket de su última carga (48 h) le
    falta, se le pone directo como corrección a todos sus tickets. Si ya lo
    tenían, corrige durante las 6 h siguientes a la última foto; después se
    guarda para el siguiente ticket y el bot avisa que, si era corrección,
    conteste "corregir km 205830".
    Antes se guardaba como km suelto que ya no se juntaba con nada: el chofer
    mandó fotos un día, contestó el km al siguiente, el bot le dijo "Anotado"
    y el km nunca llegó a la bandeja (diciembre de 2026). Lo mismo con un
    número solo ("205830") cuando lo único que faltaba era el km.
  - Si un tablero salió ilegible, el bot pregunta el km y durante 30 min un
    número solo es ese km. La pregunta se guarda en `whatsapp_mensajes`
    (`tipo = 'pregunta_km'`), no en memoria: la respuesta casi siempre cae en
    otra instancia.
  - En la oficina, una foto del tablero en la bandeja no se guarda (no es una
    carga): avisa el km para capturarlo al revisar. En el formulario de
    recarga, "Leer foto" con el tablero llena el km.
- **Cortesía** ("Todo bien", "Gracias", "Buena noche", "ok", emojis, stickers):
  si el chofer tiene fotos en la bandeja, **no se contesta**. Las más comunes
  se reconocen con una lista de palabras (`esCortesia`), sin pasar por el
  modelo; las demás las clasifica el modelo (`intencion = cortesia`). Una
  reacción (👍) nunca se contesta. Antes cada una recibía la ayuda completa:
  tres mensajes seguidos tras una carga (diciembre de 2026).
- **"¿Ya quedó?"** (`intencion = estado`): le dice si su carga está en la bandeja.
- **Pregunta u otra cosa**: contesta cómo usarlo, pero **a lo más una vez cada
  30 min** (`tomarTurnoAyuda`, en `whatsapp_mensajes` con `tipo = 'ayuda'`,
  para que valga entre instancias). Lo mismo con audios, videos o ubicaciones.
- **Teléfono desconocido**: contesta que pida en la oficina que lo den de alta.
  No se guarda nada.

Las capturas de WhatsApp no traen sucursal hasta ligarse a su vale: mientras
esperan vale, solo las ven los roles sin sucursal (admin, editor).

## Seguridad

- `/api/whatsapp/webhook` es **la única ruta de la API sin sesión**
  (`staticwebapp.config.json`). Exacta, sin comodín.
- Cada aviso trae `X-Hub-Signature-256`: HMAC-SHA256 del cuerpo crudo con la
  clave secreta de la app. Sin `WHATSAPP_APP_SECRET` configurado, se rechaza
  todo.
- Solo los choferes con teléfono en el catálogo (y no archivados) meten fotos.
- **Reintentos de Meta.** Se contesta 503 solo si un mensaje no quedó asegurado,
  para que Meta lo mande otra vez; con cualquier otro error, 200. Al volver a
  llegar (`whatsappRepo.anotarLlegada`):
  - Si la base falló antes de anotarlo, entra como nuevo.
  - Foto que otra llamada está leyendo: 503 otra vez, hasta saber si terminó.
  - Foto a medias por más de 2 min (la función se cortó): se retoma. Si ya
    estaba en la bandeja, se usa esa captura sin volver a leerla.
  - Foto leída pero sin respuesta: solo se contesta la tanda.
  - Lo ya atendido se ignora. Una foto a medias deja de retomarse a las 24 h.
  - Un texto ya anotado no se retoma: si falla a la mitad, se le avisa al chofer
    para que lo repita.
- **Respuesta que Meta no acepta.** Si falla la red o contesta 429 o 5xx, se
  intenta una vez más. Un 4xx (token vencido) no se repite. Todo queda en el
  diagnóstico como `envio_fallido`.

## Configuración

Variables de la Static Web App (además de `ANTHROPIC_API_KEY`):

| Variable | De dónde |
|---|---|
| `WHATSAPP_TOKEN` | Token del usuario del sistema (permanente). Para probar, el temporal de "Configuración de la API" (dura ~24 h) |
| `WHATSAPP_PHONE_NUMBER_ID` | "Configuración de la API" → Phone Number ID del número del bot |
| `WHATSAPP_APP_SECRET` | Configuración de la app → Básica → Clave secreta |
| `WHATSAPP_VERIFY_TOKEN` | Una palabra que inventas; la misma se escribe en Meta al dar de alta el webhook |
| `WHATSAPP_GRAPH_VERSION` | Opcional (`v23.0` por omisión): la versión que muestra la app |

Webhook en Meta: WhatsApp → Configuración → URL de devolución de llamada
`https://<dominio>/api/whatsapp/webhook`, el mismo verify token, y suscribir el
campo **messages**.

México: WhatsApp entrega los números como `521…`; se les contesta a `52` + los
10 dígitos (`enviarTexto`).
