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

## Correcciones

`correccion` (JSON) guarda lo que se corrigió, aparte de lo leído, para que
quien aprueba vea qué cambió ("Km: 205803 → 205830"). Una corrección en `null`
borra el dato leído.

- **El chofer** corregirá por WhatsApp cuando exista el bot (llamará a
  `capturasService.corregir`). Es opcional: si no corrige nada, se aprueba lo
  leído.
- **La oficina** hoy corrige el número de vale con el lápiz; el resto se
  corrige en el formulario al aprobar.
- Cambiar el número de vale suelta la captura de su vale y la vuelve a buscar.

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
| `POST /api/capturas/aprobar` | `{ captura_ids, vehiculo_id, recarga }` |
