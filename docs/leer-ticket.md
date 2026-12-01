# Leer la foto del ticket

Los tickets de la bomba llegan como foto por WhatsApp y se capturaban a mano.
En el formulario de recarga, **"Leer foto del ticket"** manda la foto a leer y
llena los campos. Quien captura revisa lo leído contra la foto, completa vale y
chofer, y guarda como siempre.

**No es un camino aparte.** No guarda nada por su cuenta: la recarga se sigue
dando de alta por `recarga-create`, con todas sus validaciones (km por fecha,
vale libre, etc.). Si la lectura falla o no está configurada, el formulario
funciona igual que antes y se teclea.

La foto se elige (galería, cámara o archivo) o **se pega**: en WhatsApp Web,
clic derecho → "Copiar imagen" y **Ctrl+V** con el formulario abierto, o el
botón "Pegar" (sale solo en los navegadores que dejan leer el portapapeles).
Si hay dos formularios abiertos, lo pegado va al de enfrente. Pegar texto en
un campo sigue funcionando normal.

```
foto ─► pantalla la reduce (1600 px, JPEG) ─► POST /api/recargas/leer-ticket
     ─► Claude lee el ticket ─► la API valida lo leído ─► llena el formulario
```

## Qué llena

| campo | regla |
|---|---|
| litros, costo | El primer ticket vacío. Si ya están llenos, agrega otro (trailers, hasta 3). |
| despacho, hora | Del mismo ticket. Campos nuevos, opcionales. |
| fecha | Solo al registrar y si sigue en "hoy". Se descarta una fecha futura. |
| gasolinera | Por el **permiso de la CRE** impreso, contra `gasolineras.permiso_cre`. Si no hay, avisa con el nombre de la estación. |
| producto | Magna o Premium, solo en unidades de gasolina. |
| kilometraje | Solo si el ticket lo trae y el campo está vacío. |

Nunca pisa lo ya tecleado. Lo que no se distingue se deja vacío con un aviso, en
vez de adivinarlo. Si litros × precio no da el importe, también avisa.

## Fotos del vale

Los choferes mandan una foto del ticket, una del vale azul de la empresa, o una
de los dos juntos. El lector dice cuál era (`contenido`: ticket, vale o ambos):

- **El vale se busca por su NÚMERO** (`lib/vales.ts`): cuando se registra la
  recarga el vale ya está dado de alta, y en la foto las letras casi siempre
  quedan tapadas por el ticket. "0095" encuentra SV-0095. Si dos sucursales
  tienen el mismo número, desempata la unidad reconocida por las placas.
- **En Vales de gasolina → Recargas** (la flota), "Leer foto (ticket o vale)"
  va arriba del selector del vale: lo encuentra por su número, con él vienen la
  unidad y el chofer, y lo leído del ticket llena el formulario al abrirse. Si
  no lo encuentra, lo leído se aplica cuando lo elijan a mano.
- **En la ficha del vehículo**, el vale se busca entre los libres de esa
  unidad; si el número es de otra, lo dice.
- Una foto solo del vale **no crea un ticket**: los litros que valen son los de
  la bomba. Avisa que falta la foto del ticket.
- **En Vales de gasolina**, "Leer foto del vale" llena el folio (solo si se ve
  completo, con sus letras), el chofer, la unidad, la sucursal y la fecha.
  - Chofer: el nombre escrito a mano contra el catálogo; coincide si todas las
    palabras del nombre más corto están en el otro (mínimo dos).
  - Unidad: por las placas del vale o del ticket, o por los últimos dígitos de
    la serie ("No. SERIE 237"). Si las placas del vale y del ticket no
    coinciden, avisa.
  - Sucursal: "SUCURSAL VALLARTA" contra el catálogo.
  - Todo solo si coincide **uno**; si no, dice qué decía el vale para buscarlo.

## Despacho: conciliación exacta

El **número de despacho** del ticket es el mismo que el XML de la factura trae
en cada renglón (`NoIdentificacion`, ver `facturas-de-gasolina.md`). Con los
dos lados, el renglón y el ticket casan exactos (migración 082):

- `facturasGasolinaService.proponer` prueba **primero por despacho**, luego por
  litros exactos y luego por importe con IVA, como antes.
- **El despacho nunca casa solo**: los litros (±0.1 L) o el importe con IVA del
  renglón también tienen que cuadrar con el ticket. El del ticket puede traer
  un dígito mal leído (un 6 por un 8), y como los despachos de una estación son
  consecutivos, uno mal leído puede coincidir exacto con la carga de **otra**
  unidad. Así el despacho desempata, sobre todo las cargas de $1,000 que traen
  los mismos litros.
- **Exacto primero, luego casi igual**: si difiere en un solo dígito y los
  litros o el importe cuadran, también se propone, con la marca amarilla
  "Despacho casi igual" (`shared/despacho.ts → despachoCasiIgual`).
- **La factura manda**: al conciliar, cada ticket casado se queda con el
  despacho de su renglón (`guardarYSellar`), para que el error no se repita.
- Solo propone por despacho si hay **un único** ticket libre que pase.
- Se comparan los dígitos del número principal (antes del guion), sin ceros a
  la izquierda (`shared/despacho.ts`). **Hay que confirmarlo con tickets
  reales**: si alguna gasolinera imprime el despacho distinto a como lo factura,
  se ajusta ahí.
- La recarga que se registra desde un renglón de la factura copia el despacho
  del renglón a su ticket.
- En la pantalla de la factura sale la marca **"Mismo despacho"**; si los litros
  o el dinero no cuadran, la pantalla lo señala igual que antes.

Lo capturado antes no tiene despacho y sigue casando por litros e importe.

## Configuración

- Variable de la Static Web App: **`ANTHROPIC_API_KEY`** (la cadena literal, no
  una referencia a Key Vault: ver `autenticacion.md`). Sin ella, el botón
  responde 503 "La lectura de tickets no está configurada" y se captura a mano.
- Migración **082** antes de desplegar la API (requiere el admin del servidor).
- Modelo: **`TICKET_MODEL`** (opcional). Sin ella, `claude-haiku-5-5` con
  esfuerzo bajo. Si algún formato no lo lee bien, se sube a `claude-sonnet-5-5`
  o `claude-opus-5-5` cambiando solo la variable.
- La foto se manda a Anthropic para leerla y **no se guarda** en el sistema.

Para probar con fotos reales sin la app: `api/scripts/probar-lectura-tickets.js`
(instrucciones en el propio archivo).

## Lo que se vio en tickets reales (noviembre de 2026)

| gasolinera | despacho en el ticket | permiso impreso | km impreso |
|---|---|---|---|
| Vázquez (`PL/6809`) | **Secuencia** — comprobado contra el XML | No (solo "Estación 6140") | Sí, "Kilometraje" |
| Servigaso (`PL/4098`, `PL/4102`) | **Ticket** — comprobado contra el XML | Sí | Sí, "Odometro" |
| `PL/363` | **Ticket** — el XML lo dice en la descripción | — | — |
| Dakota (`PL/11284`) | "No. TICKET" (también trae "FOLIO CARGA") — **falta confirmar con una factura suya** | Sí | No |

- Vázquez no imprime el permiso: la gasolinera se reconoce por nombre, y solo
  si una sola del catálogo coincide.
- El vale de la empresa suele salir en la misma foto. Si su folio se lee y hay
  un único vale libre de la unidad con ese número, se elige solo.
- "Rendimiento" / "Rend" del ticket se ignora: no es el de la unidad.
