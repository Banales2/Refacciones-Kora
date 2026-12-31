# Facturas de gasolinera

La gasolinera no factura carga por carga: manda una factura que cubre varias,
desglosada en renglones. Lo que **no** trae cada renglón es a qué vehículo fue,
qué chofer la hizo ni contra qué vale — eso solo lo sabe el sistema.

**Esto no guarda la factura.** El documento se archiva por otro lado; aquí vive
lo necesario para comprobar que el gasto está bien capturado, y nada más:

```
facturas_gasolina          folio, gasolinera, fecha, IVA del papel, uuid
  ..._renglones            descripción, cantidad, importe, IVA, despacho  →  recarga
gasolineras                permiso de la CRE  ← con él se reconocen sus facturas
```

Ver `db/migrations/041_facturas_de_gasolina.sql`, y la **042** si se llegó a
correr una versión anterior de la 041: las migraciones de este repo crean la
tabla solo `IF OBJECT_ID(...) IS NULL`, así que volver a correr una 041 corregida
no cambia una tabla que ya existe — se salta el `CREATE` y la deja como estaba.
Un cambio de forma siempre necesita su propio número.

## Sigue el modelo de las facturas de refacciones

Como en la migración 026, la cabecera lleva la llave de negocio
`UNIQUE (gasolinera_id, folio)`: la misma gasolinera no emite dos veces el mismo
folio, pero dos gasolineras sí pueden tener cada una su "44272".

El subtotal sale de sumar los renglones. **El IVA se guarda como lo imprime el
papel**, y el total es `subtotal + IVA` (migración 065). La API lo calcula y lo
devuelve; la pantalla no hace cuentas.

### Por qué el IVA y no la tasa

Hasta la 065 se guardaba solo la tasa y el total salía de `subtotal × 1.16`. En
combustible eso da de más: el precio incluye IEPS, y **el IVA no se cobra sobre
el IEPS**, así que la base del IVA es menor que el importe. Con cuatro facturas
reales de octubre de 2026:

| | papel | subtotal × 1.16 | de más |
|---|---|---|---|
| Dakota G-4969 | $47,402.36 | $47,542.16 | $139.80 |
| Flogas CF-171482 | $28,810.93 | $28,893.05 | $82.12 |
| Vázquez G-44703 | $16,284.89 | $16,333.15 | $48.26 |
| Bagaleza BGC-17491 | $16,199.67 | $16,246.81 | $47.14 |

Tampoco sirve una "tasa efectiva": el IEPS es una cuota por litro que cambia con
el producto y con la semana. El único número correcto es el del papel.

La 042 había hecho justo lo contrario —convirtió el IVA guardado en tasa— y de
ahí venía el error.

Las facturas capturadas antes de la 065 conservan su tasa y su total sale de
ella, **marcado como estimado**. Al abrirlas, el cuadre pide el IVA del papel
(`PUT /facturas-gasolina/{id}/iva`); con él, el total pasa a ser el correcto. No
se rellenó nada al migrar: `subtotal × 0.16` sería guardar el mismo error con
otro nombre.

## Se empareja por litros, y luego por importe con IVA

Es lo único no evidente:

- El **importe del renglón viene sin IVA**.
- **`recargas_combustible.costo` es lo que se pagó en la bomba**, que sí lo
  incluye.

Puestos lado a lado, siempre parecía que la gasolinera cobraba de menos. Por eso
el cuadre enseña cada renglón **con su IVA** (`importe_con_iva`), que es lo
comparable con el ticket. Con el IVA del propio renglón —lo trae todo XML— da el
ticket **al centavo** (comprobado con los 15 renglones casados en octubre de
2026). Sin él se estima: el IVA de la factura capturada a mano se reparte por
importe, y en las capturadas con tasa sale de `× (1 + tasa)`. Ninguna de las dos
es exacta por lo del IEPS, y la pantalla las marca con "≈".

La propuesta va en dos pasadas:

1. **Litros exactos.** Son el mismo número de los dos lados —el IVA no cambia
   cuánto se despachó— y con tres decimales prácticamente no se repiten.
2. **Mismo importe con IVA, al centavo, y litros a menos de 0.1 L.** Es para el
   ticket capturado a dos decimales (71.45 contra 71.454), el redondeo de la
   gasolinera (370.138 contra 370.137) o un dígito cambiado (62.155 contra
   62.185). Solo con el IVA del renglón, nunca con uno estimado, y nunca "el más
   cercano": casaría cosas equivocadas con toda confianza. La pantalla la marca
   como *Propuesto por importe con IVA* y dice qué litros trae cada lado.

Con los mismos litros gana primero el ticket que además cuesta lo mismo.

**Un despacho que contradice nunca se propone.** Antes de esas dos pasadas se
busca por número de despacho (con litros o importe que cuadren). Y si el renglón
y el ticket traen despachos que difieren en más de un dígito, el ticket no se
propone aunque los litros sean iguales: las cargas de monto fijo repiten litros,
y proponerlo escondía la carga que nadie capturó. La pantalla lo dice en el
renglón y deja elegirlo con *Sí es esta*. Al sellar, el ticket toma el despacho
de la factura solo si le faltaba o difería en un dígito; uno del todo distinto se
respeta. *Buscar por vale* no mira el despacho: ahí son facturas posibles.

Lo que no case de ninguna de las dos formas se queda sin proponer y lo resuelve
una persona — preferible a inventar un emparejamiento que nadie va a revisar.

Ya casado, si el renglón con IVA y el ticket no dan lo mismo, la pantalla lo
dice: "la factura cobra $1.00 más que el ticket". Es la gasolinera cobrando
distinto de lo que marcó la bomba.

En empate —dos recargas con los mismos litros— gana la más reciente, que es la
que cae dentro del periodo que la factura cobra. Se puede cambiar a mano.

## Las candidatas

> Las de **su gasolinera**, con fecha **hasta 7 días después** de la de la
> factura, que **ningún renglón de ninguna otra factura** haya reclamado.

El corte por fecha no tiene límite inferior a propósito: una carga de hace tres
meses que nadie facturó sigue siendo candidata legítima, y poner una ventana la
escondería justo cuando aparece la factura atrasada que la cobra. Tampoco hay
tope por cantidad: había un `TOP 400` que, ordenado del más nuevo al más viejo,
dejaba fuera justo a esas cargas viejas.

### Los días de gracia

La fecha de la recarga es la de **captura**, y no siempre la de la carga: la del
sábado se registra el lunes, la de un puente el martes. Con el corte exacto, esa
recarga ni aparecía como opción y su renglón salía como "carga que nadie
capturó" aunque sí se capturó. Por eso el corte admite `DIAS_DE_GRACIA` (7) días
después de la factura (`facturasGasolinaRepo.ts`). Eran 3 y se quedaban cortos:
en octubre de 2026 había cargas registradas 4 días después de su factura.

El mismo margen limita cuánto se puede mover la fecha de una recarga ya
conciliada (ver "El candado").

Esos tickets se distinguen en el desplegable —"registrada 2 días después de la
factura"— y **en empate de litros pierden** contra uno registrado hasta la fecha
de la factura: pueden ser la carga del sábado, pero también una carga de después
que no le toca a esta factura. Si no hay otro con esos litros, se proponen.

El vínculo vive en el **renglón** (`facturas_gasolina_renglones.ticket_id`), no
en la recarga. Así "qué falta por facturar" y "qué renglón no tiene recarga" son
la misma consulta vista desde dos lados, y un índice único impide que dos
renglones se lleven el mismo ticket.

## Varios tickets por recarga

Los tráileres tienen más de un tanque y cada uno se despacha aparte: la bomba
imprime un ticket por tanque y la gasolinera cobra cada ticket en su propio
renglón, a veces en facturas distintas. Por eso una recarga trae de **1 a 3
tickets** (`recargas_combustible_tickets`, migración 059), cada uno con sus
litros y su costo. El vale sigue siendo uno: autoriza la carga completa.

- El renglón se casa con el **ticket**. También guarda la `recarga_id` del
  ticket, que es por donde se pregunta "qué factura cobra esta recarga"; una
  llave compuesta impide que las dos discrepen.
- La recarga conserva `litros` y `costo` como la **suma** de sus tickets, y la
  API la recalcula en la misma transacción. Costos, rendimientos y reportes leen
  esas columnas y no necesitan saber cuántos papeles eran.
- **Recargas sin factura** se lista por ticket: una recarga de tres tanques puede
  tener dos cobrados y uno pendiente.

## La cobertura

La factura de gasolinera **solo trae su fecha de emisión**: no dice qué días
cobra. Si se pierde una entera, nada lo avisaba: sus cargas se quedaban en
*Recargas sin factura* revueltas con las que simplemente vienen en camino.

La pestaña **Cobertura** (`GET /facturas-gasolina/cobertura`) se ve por
gasolinera y por fechas (de entrada, los últimos 180 días):

- **Cada factura con lo que cobra**: de la recarga casada más vieja a la más
  nueva. Es lo único que dice qué días cubre. Una factura sin renglones casados
  sale en su fecha de emisión, avisando que no se sabe qué cobra hasta
  conciliarla.
- **Los huecos**: se recorren los tickets de la gasolinera por fecha y cada
  tramo de cargas seguidas que ninguna factura cobra es uno, con las facturas
  de antes y de después. En el mismo día van primero las facturadas, para que
  las sin factura de días seguidos queden en un solo hueco.
- **Lo que va después de la última carga facturada** no es hueco: es lo que
  falta por cobrar, y lo normal es que la factura no haya llegado.

Un hueco no es una conclusión. Si hay facturas de esa gasolinera **sin
conciliar** que todavía pueden cobrar esas cargas (mismo corte que las
candidatas: emitidas desde `DIAS_DE_GRACIA` días antes de la primera carga), el
hueco las nombra: puede ser solo que falta conciliar. Y solo ve cargas
capturadas: si se perdió la factura **y** nadie capturó las cargas, no hay nada
que enseñar.

## Las dos mitades de la pregunta

| | qué dice |
|---|---|
| **renglón sin recarga** | la gasolinera cobra algo que **no está capturado** |
| **recarga sin factura** | está capturado algo que la gasolinera **no ha cobrado** |

La primera es el hallazgo: alguien no registró una carga. La segunda casi nunca
es un problema —la factura llega después— pero una recarga de hace tres meses sin
facturar sí lo es, y por eso el listado trae los **días de espera** y resalta lo
que pasa de **30 días** (`DIAS_PARA_PREOCUPARSE`). El umbral no es una regla del
negocio, es una señal: por debajo la factura simplemente viene en camino.

Esas mismas recargas son las candidatas de la próxima factura de su gasolinera,
así que la lista se vacía sola conforme se concilia.

## Capturada en la gasolinera equivocada

Un renglón que no casa con nada de su gasolinera busca, además, un ticket
**idéntico registrado con otra**: los mismos litros a tres decimales, o el
mismo importe con IVA al centavo y litros a menos de 0.1 L (con el IVA del
propio renglón). Solo tickets que ninguna factura cobra y con fecha a menos de
`DIAS_DE_GRACIA` de la factura, antes o después: entre estaciones, dos cargas
redondas al mismo precio sí pueden coincidir, y la ventana lo vuelve
improbable.

No se propone: se avisa en el renglón ("parece capturada como Dakota") y en la
cabecera, también en las facturas ya conciliadas, cuyos renglones sin casar son
justo los que se sellaron como "nadie la capturó". El arreglo es corregir la
gasolinera de la recarga; entonces sale como candidata normal. Si la factura ya
estaba conciliada, hay que reabrirla.

En octubre de 2026 encontró dos cargas de Vázquez capturadas como Dakota
(factura G-44650), sin un solo falso positivo en las demás facturas.

## El renglón sin recarga es el producto

No es un descuadre de dinero abstracto: es una carga concreta, con sus litros y
su importe, que la gasolinera está cobrando y que nadie registró.

Sellar con renglones sin casar es legítimo —la recarga puede capturarse la semana
que viene y entonces se reabre— pero exige `confirmar_sin_casar`, así que no pasa
por descuido. La API responde 409 `RENGLONES_SIN_CASAR` con cuántos son y cuánto
valen. Los casados sí se quedan guardados: el trabajo no se pierde.

Conciliar es **una sola transacción** con la factura bloqueada
(`guardarYSellar` en `facturasGasolinaRepo.ts`): revisar que no esté sellada,
guardar los casados y sellar. Eran tres pasos sueltos, y dos admins a la vez
podían dejar la factura sellada por uno con los casados del otro.

Ahí mismo se valida cada ticket con las reglas de las candidatas —de la
gasolinera de la factura, dentro del corte, sin otra factura que lo cobre—, y el
primero que no cumpla deshace todo con un 400 que dice cuál renglón y por qué.
La pantalla solo ofrece candidatas, pero el candado depende de que nunca se case
un ticket de otra gasolinera, y eso no puede quedar en manos del cliente. Un
casado que dejó de ser candidato (la recarga cambió de gasolinera con la factura
abierta) también se rechaza: hay que soltarlo o corregir la recarga.

## Registrar lo que nadie reportó

A veces el ticket de la bomba llega a la oficina junto con el vale, y el renglón
sin casar es exactamente esa carga. En vez de ir a capturarla a otra pantalla, el
renglón tiene **Registrar lo que no se reportó** (solo admin, solo con la factura
abierta; la sellada se reabre primero). Hay tres casos:

- **El vale sí estaba registrado**: se elige, y trae la unidad y el chofer. Se
  registra solo la recarga, que queda señalada como no reportada por el chofer.
- **El vale tampoco estaba**: se captura ahí mismo —folio, encargado que lo
  entregó, sucursal, fecha y unidad— y queda señalado como no registrado por ese
  encargado.
- **La recarga sí estaba, pero le faltaba un ticket**: eran dos tanques y el
  chofer entregó el ticket de uno. Se elige la recarga y se le **agrega el
  ticket** con los litros y el costo del renglón; la recarga vuelve a sumar sus
  tickets y conserva su chofer, unidad, vale, fecha y kilometraje. Solo se
  ofrecen recargas de la gasolinera de la factura, dentro del corte, con menos
  de 3 tickets, y de hasta `DIAS_ATRAS_TICKET_FALTANTE` (31) días antes de la
  factura; las que ya tienen otro ticket casado en **esta** factura salen
  siempre y primero, porque el otro tanque casi siempre viene en la misma.
  La ventana aquí sí es aceptable: no decide qué se puede casar, solo llena el
  desplegable de una acción a mano.

La gasolinera es la de la factura y no se pregunta. Litros, costo y producto
arrancan con los del renglón y se corrigen con el ticket en la mano. Si el vale
está cancelado sale al final de la lista, y ahí mismo se le quita la cancelación. El
kilometraje es **opcional**: el ticket no siempre lo trae, y sin él la recarga no
avanza el odómetro ni cuenta para el rendimiento. Valen las reglas de siempre (el
vale es de esa unidad, no se usó, no está cancelado, el folio no se repite) y las
de la conciliación (la fecha no puede pasar de la de la factura más los días de
gracia, ni ser anterior al vale).

Todo va en una transacción con la factura bloqueada, y la recarga nueva queda
**casada con el renglón**. La marca es `desde_factura_id` en la recarga y en el
vale nuevo (migración 069): un vale que ya estaba no se marca, porque el
encargado sí cumplió. En el tercer caso se marca solo el **ticket**
(`recargas_combustible_tickets.desde_factura_id`, migración 077): la recarga sí
se reportó.

La marca se ve siempre, no solo mientras la factura está abierta: en el renglón
de la factura (también ya sellada), en el listado de facturas ("N sin
reportar"), y en las recargas y los vales como *Desde factura G-44650*. En
Recargas se encuentran buscando "sin reportar".

### La pestaña Sin reportar

Junta lo que se registró así, **por chofer** (las recargas que no avisó y los
tickets que no entregó, señalados como "Faltó un ticket" con sus litros y costo,
no los de la recarga) y **por encargado** (los vales que no registró), con
filtro de fechas y exportación a PDF y Excel. Es la lista que se le lleva a cada
uno.

## El candado

Un ticket que ya entró en una factura **conciliada** no puede cambiar de `litros`
ni desaparecer, y su recarga no puede cambiar de `gasolinera_id`: el
emparejamiento se hizo con esos datos y dejaría de ser cierto sin que nadie se
entere. `PUT /recargas/{id}` responde 409 `RECARGA_CONCILIADA`.

La `fecha` **sí se puede corregir**, mientras no quede después de la fecha de la
factura más los días de gracia. Es justo el arreglo que tiene que poder hacerse
—la carga del sábado registrada el lunes— y dentro de ese margen la recarga
seguía siendo candidata, así que el cuadre sigue siendo cierto. Moverla más allá
sí pide reabrir la factura.

Los demás campos —chofer, vale, kilometraje, costo, y los tickets que ninguna
factura conciliada cobra— **sí se siguen corrigiendo**. Son datos de la
operación, no del cuadre. Quitar un ticket que casó con una factura **abierta**
suelta ese renglón, que vuelve a quedar sin casar.

## Reabrir

`POST /facturas-gasolina/{id}/reabrir` suelta el sello. Es lo que hace falta
cuando aparece la recarga que no estaba: se captura por la vía normal, se reabre y
ahora sí casa. Los emparejamientos **no** se deshacen, así que solo hay que
ajustar lo que faltaba.

## Importar el XML

Es el camino normal. Toda factura de combustible es un **CFDI 4.0 con el
complemento de Hidrocarburos**, sea de la gasolinera que sea, y lo que hace falta
sale de campos estándar del SAT (`src/src/lib/xmlGasolina.ts`):

| dato | de dónde |
|---|---|
| producto | `ClaveProdServ`: 15101505 Diesel, 15101514 Magna, 15101515 Premium |
| litros | `Cantidad` (se guarda a 3 decimales, como el ticket) |
| importe | `Importe` menos su `Descuento` |
| IVA | el `Traslado` 002 del concepto |
| estación | `NumeroPermiso` del complemento `HidroYPetro` |
| despacho | lo que va después del permiso en `NoIdentificacion` |

La descripción **no se usa**: cada gasolinera escribe lo suyo ("DIESEL 34006",
"DIESEL (Despacho 576356-0)", "DIESEL").

**La gasolinera se reconoce por el permiso de la estación** (migración 066), no
por el nombre ni por el RFC: una razón social puede tener varias estaciones. La
primera vez que llega una factura de un permiso desconocido, quien importa elige
de cuál gasolinera es y el permiso se le queda; de ahí en adelante se reconoce
sola. Si se ligó a la equivocada, se desliga desde Catálogos → Gasolineras.

Se pueden importar varios XML a la vez. Cada uno se enseña antes de guardar, y la
API rechaza **entera** la factura cuyos renglones no sumen el subtotal, el IVA o
el total impresos, la que no está a nombre de la empresa (`RFC_EMPRESA`), la que ya se importó (409 `FACTURA_DUPLICADA`, por UUID) y la
que ya estaba capturada a mano con ese folio —con o sin serie—. También se
rechaza, para capturarla a mano, la que traiga algo que no sea combustible, un
impuesto que no sea IVA o cargas de dos estaciones.

Lo importado se concilia igual que lo capturado a mano.

## Capturar la factura a mano

Para la que no trae XML. El subtotal no se teclea: sale de los renglones. El IVA
sí, el que imprime el papel —no se puede calcular, por lo del IEPS—.

No deja repetir una factura con el folio escrito de otra forma: `G-44703`,
`G44703` y `44703` son la misma (`shared/folioFactura.ts`). Dos series distintas
con el mismo número sí son dos facturas.

El botón **Agregar recarga** pone una fila en la tabla y ahí se llena, campo por
campo: producto, cantidad e importe, cada uno con su nombre. El producto hereda
el del renglón anterior porque en una factura de gasolinera casi todos dicen lo
mismo.

El **producto es una lista cerrada** —Diesel, Magna, Premium— en la pantalla y en
el schema. Texto libre solo produciría "DIESEL", "diesel" y "Diésel" como si
fueran cosas distintas, y entonces cualquier corte por producto miente. Los
renglones convertidos por la 042 pueden traer otra cosa; la columna lo sigue
admitiendo, la validación aplica a lo que entra de aquí en adelante.

Hubo una versión que leía la línea entera pegada del PDF y repartía los números
por posición. Se quitó: los formatos no se parecen entre emisores y un lector que
adivina **se equivoca en silencio**, que es la peor forma de equivocarse con
dinero. Pegar sigue funcionando — campo por campo, que es donde se ve lo que se
pegó.

## Endpoints

| Ruta | Rol | Qué hace |
|---|---|---|
| `GET /facturas-gasolina` | admin, editor, lector | Lista. Filtros: `gasolinera_id`, `desde`/`hasta`, `total_min`/`total_max`, `estado` (`por_conciliar`, `conciliada`, `con_faltantes`) y `search`. Devuelve también `suma`, el total de todo lo filtrado |
| `POST /facturas-gasolina` | admin, editor | Alta a mano: cabecera y renglones |
| `POST /facturas-gasolina/importar` | admin, editor | Alta desde el XML |
| `PUT /facturas-gasolina/{id}/iva` | admin, editor | Pone el IVA del papel a una capturada con tasa |
| `GET /facturas-gasolina/{id}/candidatas` | admin, editor, lector | Renglones con su propuesta, y los tickets elegibles |
| `POST /facturas-gasolina/{id}/conciliar` | **admin** | Guarda los emparejamientos y sella |
| `POST /facturas-gasolina/{id}/reabrir` | **admin** | Suelta el sello |
| `GET /facturas-gasolina/sin-facturar` | admin, editor, lector | Los tickets que ninguna factura ha reclamado |
| `GET /facturas-gasolina/cobertura?gasolinera_id=&desde=&hasta=` | admin, editor, lector | Las facturas de una gasolinera con lo que cobra cada una, y los huecos de cargas sin factura entre ellas |
| `POST /facturas-gasolina/{id}/renglones/{renglonId}/registrar` | **admin** | Registra la recarga no reportada (y su vale, si faltaba) y la casa con el renglón |
| `GET /facturas-gasolina/{id}/recargas-para-ticket` | **admin** | Recargas de su gasolinera que admiten otro ticket |
| `POST /facturas-gasolina/{id}/renglones/{renglonId}/agregar-ticket` | **admin** | Agrega a una recarga el ticket que el chofer no entregó y lo casa con el renglón |
| `GET /facturas-gasolina/sin-reportar` | admin, editor, lector | Lo registrado desde factura, recargas y tickets. Filtros: `desde`/`hasta` |

Conciliar es solo admin, igual que revisar una factura de refacciones: es el
segundo par de ojos sobre lo capturado.

`casados` es el conjunto **completo**, con los renglones sin casar incluidos y su
`ticket_id` en null: la pantalla manda la verdad entera y el servidor reemplaza.

## La pantalla

`src/src/pages/FacturasGasolina.tsx`, en **Operación → Facturas de gas**.

Cuatro pestañas: **Facturas**, **Cobertura**, **Recargas sin factura** y **Sin reportar**.

La primera lista con estado (`Por conciliar`, `Cuadrada`, `N sin capturar`), y al
abrir una factura: tres tarjetas —total, renglones casados, importe sin capturar— y la
tabla de renglones con un desplegable de recargas por cada uno.

**Buscar.** Se filtra por gasolinera, fechas, rango del total y estado. El
buscador encuentra por folio, gasolinera, UUID y por lo de las recargas ya
casadas (unidad, placas, chofer, vale); y si lo que se escribe es un número
—"9990", "$1,870.22", "370.137"— también por el total, por el importe de un
renglón con o sin IVA, o por sus litros. Es como se busca con el ticket en la
mano.

**El desplegable de recargas** usa el formato de los vales (`OpcionTicket.tsx`):
litros, costo y fecha arriba; chofer, unidad, vale y "ticket 2 de 3" abajo. Las
que coinciden con el renglón van primero con su etiqueta —*Mismos litros* o
*Mismo importe*, con el mismo criterio que la propuesta—, y las registradas
después de la factura llevan "+N días". Se busca por palabras en todo eso.

**También se ven desde el catálogo**: en Catálogos → Gasolineras, al abrir una
estación el cajón tiene dos pestañas. *Recargas* dice lo que la flota cargó ahí,
con el folio de la factura que cobra cada una o "Sin facturar"; *Facturas* dice
lo que la gasolinera cobró, con su estado. Juntas contestan la pregunta que de
verdad se hace: qué está facturado y qué no. Desde ahí no se concilia — eso vive
en la pantalla de arriba, que es donde está el cuadre completo.

## En el tablero

`GET /dashboard/conciliacion-gasolina` junta lo que encontró la conciliación, y
la pestaña **Fugas** lo enseña junto a los vales sin recarga, que es el mismo
hueco visto desde el otro papel:

- **Cobrado y que nadie capturó**: renglones de facturas **conciliadas** sin
  recarga, con IVA. Las abiertas no cuentan: ahí un renglón sin casar puede ser
  solo que falta elegirlo.
- **Capturadas en otra gasolinera**, de las facturas de los últimos 90 días, con
  el mismo cruce que la pantalla de la factura.
- **Sin reportar**, por chofer y por encargado, de los últimos 90 días.
- **Sin factura después de 30 días**, por gasolinera.

En **Pendientes** salen las facturas por conciliar y las que siguen con el total
estimado (`GET /dashboard/facturas-por-cuadrar`).

## Lo que quedó fuera, a propósito

- **La factura completa.** Régimen, sello, precio unitario: nada de eso ayuda a
  contestar "¿a qué recarga corresponde este renglón?", y el documento ya se
  archiva por otro lado. El UUID sí se guarda, para no importar dos veces.
- **Casar por número de despacho.** El XML lo trae y ya se guarda en el renglón
  (`despacho`), pero el ticket de la recarga no lo captura, así que el cuadre
  sigue yendo por litros. Algunas gasolineras mandan los litros con seis
  decimales (90.451852); se redondean a tres. Si el ticket capturado dice otra
  cosa (90.45), el emparejado exacto no lo propone y hay que elegirlo a mano.
