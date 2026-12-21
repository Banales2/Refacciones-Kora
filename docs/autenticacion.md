# Autenticación y roles

Cómo entra un usuario a la aplicación y de dónde sale su rol. Escrito después
de una tarde entera persiguiendo cuatro fallos que se manifiestan **todos
igual**: el usuario inicia sesión correctamente pero se queda sin rol, y
ningún log dice por qué.

Si estás depurando eso ahora mismo, ve directo a [Síntoma: el usuario entra
pero no tiene rol](#síntoma-el-usuario-entra-pero-no-tiene-rol).

## Cómo funciona

1. El usuario pulsa iniciar sesión y va a `/.auth/login/aad`
   (`src/src/App.tsx`).
2. Static Web Apps lo manda a Entra ID, al tenant configurado en
   `staticwebapp.config.json`.
3. Tras autenticarse, SWA llama **una sola vez** a `/api/getRoles`
   (`api/src/functions/getRoles.ts`), porque el bloque `auth.rolesSource` de
   la config lo declara como fuente de roles.
4. `getRoles` busca el identificador en la tabla `usuarios` y devuelve el rol.
5. SWA guarda ese rol en la cookie de sesión. El backend lo lee en
   `requireRole` (`api/src/shared/auth.ts`) y las rutas `/api/*` lo aplican
   vía `allowedRoles`.

El paso 3 ocurre **sólo durante el login**. Los roles quedan congelados en la
sesión hasta ~8 horas. Cambiar un rol en la base de datos no tiene efecto
hasta que la persona cierra sesión y vuelve a entrar; tampoco sirve para
revocar accesos con rapidez.

## Dar de alta a un usuario

El rol vive en la tabla `usuarios`, y la columna que empareja es
`EntraObjectId` (tipo `uniqueidentifier`, con restricción `UNIQUE`, igual que
`email`).

```sql
INSERT INTO usuarios (nombre, rol, EntraObjectId, email)
VALUES ('Nombre Apellido', 'admin', '<OBJECT_ID_DE_ENTRA>', 'correo@dominio.com');
```

`<OBJECT_ID_DE_ENTRA>` es el **Object ID** que aparece en Entra ID → Users →
el usuario. Con guiones. Roles válidos: `admin`, `editor`, `lector`,
`practicante`, `responsable`.

`responsable` es el responsable de una sucursal. Ve la flota de su sucursal y
las unidades de translado, hace el chequeo diario, reporta incidencias (sin
editarlas ni atenderlas: atender es registrar el mantenimiento), entrega vales
(y cancela o quita la cancelación de los suyos —a su nombre o capturados por
él—, con la misma regla del editor: solo los que ya pasaron el plazo; por dentro
es el archivado de `vale-gasolina-archivar`),
registra cargas de gasolina, da de alta choferes (sin editarlos) y consulta el
inventario de su sucursal, choferes y permisos. Sí mueve inventario: envía traspasos desde su sucursal, acepta o
rechaza los que llegan a ella y cancela los que salieron de ella; la otra punta
de cada traspaso no la puede resolver (`resolverTraspaso` en
`inventarioService`). No ve el catálogo de refacciones (piezas, lotes, unidades
identificadas, tipos de pieza) —salvo el listado `GET /refacciones`, que el
alta de solicitudes usa como selector y no lleva datos de compra—, mantenimientos, modelos, facturas, proveedores
ni el tablero. De lo que hay en su inventario tampoco ve de qué compra salió
—costo, IVA, factura, proveedor, quién compró y autorizó—:
`api/src/shared/datosDeCompra.ts` quita esos campos de la respuesta, no sólo de
la pantalla. Todo endpoint nuevo que devuelva lotes o existencias al
responsable tiene que pasar por `sinDatosDeCompra`.
La lista exacta es qué funciones llevan `'responsable'` en su `requireRole`; en
la interfaz, `SECCIONES_RESPONSABLE` de `usePermisos`.

Qué filas ve **no es el rol**: vive en `usuarios.sucursal_id` (migración 049)
y lo aplica `api/src/shared/alcance.ts`. Cualquier rol se acota poniéndole una
sucursal; `NULL` ve todo — **salvo el responsable**, que con `NULL` no ve nada:
la API le contesta 403 en todo y la interfaz le dice que pida una sucursal.
Olvidarla al darlo de alta no puede enseñarle la flota entera. Qué puede hacer y qué filas ve son dos ejes
distintos; mezclarlos obligaría a inventar un `lector_sucursal` y un
`admin_sucursal` el día que hagan falta.

- La sucursal **no viaja en la sesión**: la API la lee de la tabla en cada
  petición, con un caché de un minuto. Reasignar a alguien surte efecto sin
  cerrar sesión, a diferencia del rol.
- Acotado a una sucursal ve los camiones y montacargas de ella más los tipos de
  `TIPOS_COMPARTIDOS` (hoy, tractocamiones). Cajas y utilitarios no tienen
  sucursal y quedan fuera.
- Pedir una unidad, un chequeo o una sucursal ajena contesta **404**, no 403:
  decir "existe pero no es tuyo" ya es enseñar algo de otra sucursal.
- **Falla cerrado**: si el `userId` de la sesión no aparece en `usuarios`, las
  rutas acotadas contestan 403 en vez de enseñar todo. Con el emulador local de
  SWA eso significa usar como `userId` el Object ID dado de alta.
- Toda función nueva que lea flota o inventario tiene que pasar por
  `alcanceDe`. Si no lo hace, el responsable ve todo, y nada lo avisa. Los
  catálogos que no filtran filas pero que el responsable puede abrir llaman a
  `exigirSucursalAsignada`, para que el responsable sin sucursal tampoco los vea.

`practicante` es el más acotado: da de alta refacciones, lotes,
pólizas, licencias de chofer, proveedores y vales de gasolina, y puede mirar las
facturas sin tocarlas. No edita nada de lo que crea (migración 047), salvo los
choferes: corrige sus datos (`conductores-update` lo admite; en la interfaz,
`puedeEditarChofer`), aunque archivarlos sigue siendo del editor.
También captura programas de mantenimiento, y por eso ve Modelos (sin dar de
alta, editar ni descontinuar modelos, ni tocar sus garantías o tipos de pieza):
crea el programa o lo copia a otro modelo, define sus columnas, agrega renglones
y marca la cuadrícula. Renombrar el programa, editar o quitar un renglón y
borrar el programa siguen siendo del editor. Las columnas y la cuadrícula sí
las puede rehacer, porque son la captura misma y se guardan por el mismo
endpoint con el que se corrigen.
El chequeo de flotilla lo hace: recorre el patio, captura y corrige el chequeo
de cada unidad (`chequeo-formulario`, `chequeos-create`, `chequeos-update` y
`chequeos-declarantes` lo admiten) y ve los reportes de cualquier día. Lo que no
hace es decidir qué hacer con el reporte de un chofer: `chequeos-revisar` sigue
sin admitirlo. En la interfaz son dos permisos, `puedeCapturarChequeo` (el
practicante sí, el `lector` no) y `puedeRevisarChequeo` (ninguno de los dos).
Ve todas las pestañas de Catálogos. En Translados, Técnicos y Permisos solo
consulta (sus `-list` lo admiten; sus altas siguen siendo de admin y editor), y
la ficha del técnico —lo que se le ha facturado y pagado— se le cierra igual
que la del proveedor.
Ve Incidencias sin reportarlas, corregirlas ni atenderlas: solo `incidencias-list`
lo admite. El botón de alta lo decide `puedeReportarIncidencia` (que también se
lo quita al `lector`), y el vehículo de cada incidencia no es enlace porque no
tiene Vehículos en el menú.

Tres sitios definen cada rol y los tres tienen que estar de acuerdo: el `CHECK`
de la tabla, los `allowedRoles` de `staticwebapp.config.json` y la lista de cada
`requireRole`. (`viewer` era un cuarto nombre que aparecía en los `requireRole`
sin estar en los otros dos sitios, y por eso a `lector` le devolvían 403 los
listados de incidencias, facturas o mantenimientos. Se sustituyó por `lector`;
no lo vuelvas a usar.) En el frontend, `usePermisos()` decide qué se enseña — y eso es
sólo cortesía: la negativa real la da el 403 de la API.

Un **App Role de Entra no sirve para esto**. Con `rolesSource` declarado, Static
Web Apps ignora los roles del token y usa únicamente lo que devuelve
`getRoles`, que lee esta tabla. Crear el rol en App registrations o asignarlo en
Enterprise applications no cambia nada de lo que llega a `userRoles`.

Cuidado, porque aquí se pierde tiempo: el `userId` que aparece en `/.auth/me`
**no siempre es el Object ID de Entra**. Con el proveedor `aad` preconfigurado
de SWA es un identificador propio de la plataforma, distinto. Con la
autenticación personalizada que usamos ahora sí coincide con el `oid`. Para no
depender de eso, `getRoles` prueba el claim `objectidentifier` **y** el
`userId`, así que basta con que uno de los dos esté en la tabla.

## Síntoma: el usuario entra pero no tiene rol

`/.auth/me` devuelve `userRoles: ["anonymous", "authenticated"]` y nada más.
Ojo: `anonymous` no significa que no te reconozca — SWA se lo asigna a todo el
mundo. Que aparezca `authenticated` prueba que el login fue correcto.

Estas son las cuatro causas encontradas, en el orden en que conviene
descartarlas. Ninguna deja rastro en los logs, porque el `catch` de `getRoles`
convierte cualquier error en `roles: []`, indistinguible de "usuario no dado
de alta".

### 1. `SQL_CONNECTION_STRING` es una referencia a Key Vault

**El más difícil de ver.** Si el valor en Azure Portal → Static Web App →
Environment variables tiene esta forma:

```
@Microsoft.KeyVault(SecretUri=https://<vault>.vault.azure.net/secrets/...)
```

...la función recibe ese texto **literal**. SWA sólo expande las referencias a
Key Vault para los secretos de autenticación, no para lo que consume la API.
`mssql` intenta interpretarlo como cadena de conexión, falla, y el rol
desaparece.

**Arreglo:** poner la cadena de conexión literal.

Resolverlo desde el código tampoco funciona, y está comprobado: el runtime de
las funciones gestionadas expone `IDENTITY_ENDPOINT` y `MSI_ENDPOINT` pero
**no** `IDENTITY_HEADER` ni `MSI_SECRET`, así que el endpoint de identidad
responde 401/403 y `DefaultAzureCredential` no consigue token. Da igual que la
identidad de sistema esté activada y tenga Object ID, y da igual el rol que le
asignes en el vault. `api/src/shared/db.ts` conserva la lógica de resolución,
inerte mientras el valor no sea una referencia, por si algún día la API se
mueve a una Function App propia — que es la única forma de recuperar Key Vault
aquí.

### 2. La config no se está desplegando

`staticwebapp.config.json` vive en **`src/src/public/`**. No en la raíz del
repo, y no en `src/public/`.

El motivo: `vite.config.ts` declara `publicDir: 'src/public'`, y esa ruta es
relativa a la raíz del proyecto Vite, que ya es `src/`. El directorio efectivo
es por tanto `src/src/public`. El workflow despliega `output_location: dist`,
así que sólo llega lo que Vite copia ahí.

Si el archivo está en otro sitio, Azure sirve el sitio con su configuración por
defecto: sin `rolesSource` nadie llama a `getRoles`, y sin `allowedRoles` las
rutas no se protegen.

**Cómo comprobarlo sin desplegar:** `npm run build` en `src/` y verificar que
aparece `src/dist/staticwebapp.config.json`.

**Cómo comprobarlo en producción:** `curl -sI https://<sitio>/` debe devolver
los `globalHeaders` propios (`X-Frame-Options: DENY`, y `max-age=31536000` en
`Strict-Transport-Security`). Si ves `max-age=10886400` y ningún
`X-Frame-Options`, esos son los valores por defecto de Azure y tu config no
está desplegada.

### 3. La regla `/api/*` bloquea la llamada a `getRoles`

La función de roles se consulta **durante** el login, cuando el usuario todavía
no tiene ningún rol. Si `/api/*` exige `admin`/`editor`/`lector`, la petición
se rechaza y nunca llega. Por eso existe esta regla, y debe ir **antes** que la
de `/api/*`:

```json
{ "route": "/api/getRoles", "allowedRoles": ["anonymous", "authenticated"] }
```

Detalle que despista al probar: desde fuera, `/api/getRoles` responde **404**
aunque la función exista. Al declararla como `rolesSource`, la plataforma la
reserva para uso interno. No es un error.

### 4. Los roles vienen cacheados de una sesión anterior

Se calculan en el login. Si acabas de desplegar un cambio, tu sesión sigue
teniendo los roles de antes. **Siempre `/logout` y luego `/login`** antes de
concluir que algo no funciona.

## Configuración en Azure que no está en el repo

### Variables de la Static Web App

`ENTRA_CLIENT_ID` y `ENTRA_CLIENT_SECRET`. **No** `AZURE_*`.

Los nombres los referencia `staticwebapp.config.json` mediante
`clientIdSettingName` y `clientSecretSettingName`. Si apuntan a un nombre que
no existe, Azure **descarta el bloque `auth` entero** y devuelve 404 en todo
`/.auth/*`, incluidos `/.auth/me` y `/.auth/logout`, que son endpoints de
plataforma. El login queda inaccesible hasta revertir, y no aparece nada en
ningún log: sólo el 404.

Regla útil: **un 404 en `/.auth/me` significa configuración de autenticación
rechazada**, nunca un problema del proveedor de identidad.

### El secreto de Entra caduca

`ENTRA_CLIENT_SECRET` es un secreto del registro de la aplicación en Entra
(client ID `264f4686-3d5a-4c51-8271-799f5290fc03`) y **vence** (por defecto,
180 días). Venció el 2026-12-21, unos cinco meses después de montar la
autenticación.

**Síntoma:** Microsoft dice "Signed in" y vuelve a la pantalla de elegir cuenta,
en bucle, también en incógnito. `/.auth/me` sigue contestando 200. En Network
(con *Preserve log*), `POST /.auth/login/aad/callback` responde **302 de vuelta
a `login.microsoftonline.com`** con la cookie `RedirectCount=1`: SWA recibió el
código pero no pudo canjearlo, y reintenta.

**Arreglo:** Entra ID → App registrations → esa app → Certificates & secrets →
nuevo secreto; copiar el **Value** (no el Secret ID), que sólo se muestra al
crearlo.

**Trampa de Key Vault:** si la variable es una referencia
`@Microsoft.KeyVault(SecretUri=...)` **sin versión**, actualizar el secreto en
el vault no basta: SWA guarda en caché el valor resuelto hasta 24 horas y sigue
usando el vencido. Usar una referencia **con versión** (el Secret Identifier
completo): al cambiar el texto de la variable se vuelve a leer en el acto. El
costo es que cada rotación obliga a editar también la variable.

Al rotarlo, anotar aquí la nueva fecha de vencimiento.

### Registro de la aplicación en Entra

En Entra ID → App registrations → Authentication:

- El redirect URI debe estar bajo la plataforma **Web**, no *Single-page
  application*:
  ```
  https://<sitio>/.auth/login/aad/callback
  ```
  SWA usa flujo híbrido con `response_mode=form_post`, así que Entra responde
  con un **POST**. Los URIs registrados como SPA lo rechazan con
  `AADSTS900561: The endpoint only accepts POST requests`, y el error aparece
  *después* de introducir la contraseña, lo que hace pensar que el problema son
  las credenciales.
- **Implicit grant and hybrid flows → ID tokens** debe estar marcado, porque el
  flujo pide `response_type=code id_token`.
- Si el URI no está registrado, el error es `AADSTS50011`.

### Issuer

`openIdIssuer` apunta al tenant concreto:
`https://login.microsoftonline.com/<TENANT_ID>/v2.0`.

Se evitó `common` porque su documento de descubrimiento publica el issuer como
plantilla (`https://login.microsoftonline.com/{tenantid}/v2.0`), con un
placeholder sin resolver. No llegó a confirmarse si eso rompe SWA: cuando se
probó, los nombres de las variables aún estaban mal, que era el fallo real. Se
deja el tenant literal por ser lo documentado.

Consecuencia a tener en cuenta: con un tenant concreto, sólo entran cuentas que
existan en ese directorio. Una cuenta Microsoft personal necesita estar
invitada como guest.

### Segundo factor

El MFA no está en el código y no debe estarlo: el login lo resuelve Entra antes
de que la aplicación vea nada. SWA emite su cookie de sesión en cuanto Entra
responde, así que una pantalla de código propia en React se saltaría llamando a
`/api/*` directamente.

Se exige mediante **security defaults**, que es lo que hay sin licencia de
Entra ID P1. Estado y conmutador en Entra ID → Overview → Properties → *Manage
security defaults*. Los tenants creados después de octubre de 2019 lo traen
encendido de fábrica, así que conviene mirarlo antes de suponer que está
apagado.

Lo que activa ese único interruptor, y aplica a **todo el directorio**, no sólo
a esta aplicación:

- Registro obligatorio de Microsoft Authenticator, con 14 días de plazo. **Sólo
  esa app**: security defaults no admite SMS ni llamada.
- MFA en cada inicio de sesión para los administradores.
- MFA para el portal de Azure, Azure PowerShell y Azure CLI.
- **Bloqueo de la autenticación heredada**: POP, IMAP, SMTP AUTH y clientes de
  Office antiguos. Esto es lo que da sorpresas, porque rompe cosas que no
  relacionas con haber tocado la autenticación —un script que envía correo, un
  escáner de red— y el fallo aparece en otro sitio.

Dos limitaciones que vienen de no tener P1:

- **No se puede excluir a nadie.** No existe cuenta de emergencia. Si pierdes
  el dispositivo con el Authenticator, la única salida es un ticket de soporte
  de Microsoft demostrando la propiedad del tenant, y eso tarda días. Registrar
  el método en dos dispositivos es barato comparado con eso.
- No se puede limitar el MFA a esta aplicación.

Security defaults y el acceso condicional son mutuamente excluyentes: con
cualquier política de acceso condicional activa, el guardado falla. Con P1 la
alternativa sería una política de acceso condicional apuntando al registro de
aplicación del `ENTRA_CLIENT_ID`, creada primero en modo *Report-only*, con una
cuenta de rescate excluida.

Al probarlo, otra vez el punto 4 de más arriba: si no cierras sesión, sigues con
la cookie anterior y parece que el MFA no se aplica.

Si algún día hace falta que la aplicación lo verifique por su cuenta —para no
depender de que nadie afloje la configuración en Azure—, `getRoles` recibe los
claims y puede devolver `roles: []` cuando el login no llevó segundo factor.
Antes de escribir ese `if`, comprobar que el claim `amr` llega de verdad: SWA no
reenvía todos los claims del `id_token`. Rechazar por un claim que nunca aparece
deja a todo el mundo sin rol, con el mismo síntoma indistinguible de siempre.

## Depurar sin logs

El `catch` de `getRoles` devuelve `roles: []` ante cualquier fallo, así que
desde fuera no se distingue nada. Los `context.warn` sí separan "usuario sin
alta" de un fallo de conexión, y se ven en Application Insights si está
habilitado.

Si no lo está, la vía más rápida es un endpoint temporal de diagnóstico que
pruebe cada eslabón por separado —variables de entorno, token de identidad,
lectura del secreto, conexión a SQL— y devuelva el error real en lugar de
tragárselo. Se usó uno así para descartar Key Vault; se borró después. Al
escribirlo, devolver sólo metadatos y enmascarar `Password=[^;]*` en los
mensajes de error.

Probar el flujo de login con `curl` requiere cookie jar (`-c`/`-b`). Sin él
parece un bucle infinito de redirecciones, pero es sólo el nonce que no
persiste.

## Rotar la contraseña de `app_user`

Tres sitios, y el segundo se olvida:

1. `SQL_CONNECTION_STRING` en las variables de la Static Web App.
2. El secreto en Key Vault, si sigue existiendo. Aunque ya no se use, guarda la
   contraseña antigua; si algún día se vuelve a apuntar la variable al vault,
   conectaría con la credencial vieja.
3. `api/local.settings.json` para desarrollo local.

El comando depende del tipo de usuario:

```sql
-- Conectado a refacciones-kora-db
SELECT name, type_desc, authentication_type_desc
FROM sys.database_principals WHERE name = 'app_user';
```

`DATABASE` → usuario contenido, `ALTER USER app_user WITH PASSWORD = '...'`
dentro de la base. `INSTANCE` → `ALTER LOGIN app_user WITH PASSWORD = '...'`
en `master`. Ejecutarlo en el contexto equivocado puede no dar error y dejar la
contraseña sin cambiar.
