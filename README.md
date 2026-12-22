# adogtame-auth-ms

Microservicio `Auth` de Adogtame. Función AWS Lambda en TypeScript detrás de su propia API HTTP de API Gateway, desplegada con SST v4.

Documentación del servicio: [`adog_MS.md`](https://github.com/Magdala-Commitee-Corporation/adogtame-docs/blob/main/agent/instruments/adog_MS.md).

## Ambientes

| Stage | API directa | Por CloudFront |
|---|---|---|
| `dev` | https://auth-api.dev.adogtame.vieerr.xyz | https://dev.adogtame.vieerr.xyz/api/auth |
| `prod` | https://auth-api.adogtame.vieerr.xyz | https://adogtame.vieerr.xyz/api/auth |

La API limita el tráfico a 50 peticiones por segundo con ráfagas de 100 y responde 429 al exceder (RNF-23).

## Datos

- **PostgreSQL** (base `auth` en el cluster de Aurora de `adogtame-infra`): `usuario`, `rol`, `usuario_rol`, `persona`, `refugio`, `cuenta_por_solicitud` y `outbox`. El esquema está en `src/db/schema.ts` y las migraciones en `drizzle/`. Acceso con Drizzle por la Data API, sin VPC. El cluster se pausa a los 5 minutos sin uso; la primera petición después tarda unos 15 s más.
- **DynamoDB** (tabla `Sessions`): sesiones (`SESSION#hash`), enlaces de correo (`TOKEN#hash`) y eventos procesados (`EVENT#id`), con TTL en `expiraEn`.
- Hoy solo la etapa `dev` tiene base. En `prod`, las rutas que la usan responden `503 DEPENDENCIA_NO_DISPONIBLE`.

Detalle en `adog_MS.md` §3.2.

## API

La identidad de cada petición la entrega el autorizador (ver abajo); el servicio la lee con `identidad()` de `@adogtame/shared` y nunca de lo que envía el cliente. Las rutas llevan el prefijo `/api/auth` por CloudFront (por ejemplo `POST /api/auth/login`). Los errores siguen el contrato común `{ codigo, mensaje, detalles? }` (`detalles: [{ campo, mensaje }]` en `VALIDACION`).

Quién: **V** visitante (con o sin sesión), **R** cualquier usuario registrado, **A** ADMINISTRADOR.

| Método y ruta | Quién | RF | Descripción |
|---|---|---|---|
| `GET /health` | V | | Estado del servicio. |
| `GET /roles` | V | | Catálogo de los 4 roles. |
| `POST /register` | V | RF-05 | `{ nombre, correo, contrasena, telefono, fechaNacimiento, descripcion? }` → 201 `{ mensaje }`. Crea un MIEMBRO sin confirmar y envía el enlace (24 h). 409 `CORREO_EN_USO` si el correo es de cualquier cuenta (también eliminada) o de una solicitud de refugio pendiente; 503 si `Requests` no responde. |
| `POST /email/confirm` | V | RF-05 | `{ token }` → 204. Enlace de un solo uso; 409 «El enlace no es válido o ha caducado.» |
| `POST /email/resend` | V | RF-05 | `{ correo }` → 204 siempre. Reenvía la confirmación si la cuenta existe y no está confirmada (extra, flujo F1). |
| `POST /login` | V | RF-07 | `{ correo, contrasena }` → `{ idUsuario, rol }` y *cookie* `adog_sesion`. «Usuario o contraseña incorrectos.» sin revelar si el correo existe; con la contraseña correcta y sin confirmar, «Debes confirmar tu correo antes de iniciar sesión.» |
| `POST /logout` | R | RF-34 | `{ todas?: boolean }` → 204. Cierra la sesión actual o todas. |
| `POST /password/forgot` | V | RF-08 | `{ correo }` → 204 exista o no (RN-03). Enlace de 10 min. |
| `POST /password/reset` | V | RF-08 | `{ token, contrasena }` → 204. Cierra **todas** las sesiones; también confirma el correo (sirve para una cuenta sin contraseña con el enlace vencido, RN-13). |
| `POST /password/define` | V | RF-25, RF-26 | `{ token, contrasena }` → 204. Cuentas creadas por aprobación o por un administrador; el enlace confirma el correo. |
| `PUT /me/password` | R | RF-10 | `{ contrasenaActual, contrasenaNueva }` → 204. 400 con `detalles[0].campo = contrasenaActual` si no coincide. Cierra las demás sesiones y mantiene la actual. |
| `GET /me` | R | RF-09 | Cuenta propia: `{ idUsuario, correo, correoConfirmado, rol, nombre, telefono, perfil: { tipo, idPersona\|idRefugio, ..., fotoUrl } }`. |
| `PUT /me` | R | RF-09 | Campos del perfil planos: persona `{ nombre, telefono, fechaNacimiento, descripcion }`; refugio `{ nombreInstitucion, ubicacion, telefono, descripcion, fechaCreacion, paginaWeb }`. Parcial. Rechaza (400) correo, contraseña, rol y cualquier otro campo (RN-04, RN-08). |
| `POST /me/photo` | R | RF-09 | Multipart (`file`, como lo envía la web) o la imagen como cuerpo. Máx. 2 MB, JPEG/PNG/WebP por sus bytes, sin metadatos. Se guarda en `perfiles/<idUsuario>/` y devuelve la cuenta con `perfil.fotoUrl` (la clave). |
| `POST /me/email` | R | RF-31 | `{ contrasenaActual, correoNuevo }` → 204. Comprueba unicidad y envía el enlace (10 min) al **nuevo** correo; un pedido nuevo invalida el anterior. |
| `POST /me/email/confirm` | V | RF-31 | `{ token }` → 204. Cambia el correo tras comprobar de nuevo la unicidad (409 `CORREO_EN_USO`). No exige sesión: el enlace es el secreto (la especificación dice «Registrado»). |
| `DELETE /me` | R, no A | RF-11 | → 204. Baja lógica, cierra sesiones, publica `CuentaEliminada`. Un ADMINISTRADOR recibe 403. |
| `GET /rescuers`, `GET /shelters` | V | RF-03 | `?q=` opcional. `[{ idUsuario, rol, nombre, fotoUrl, descripcion, ubicacion }]` de cuentas activas con ese rol (verificadas). |
| `GET /users/{id}` | V | RF-03, RF-04 | Perfil público `{ ...resumen, verificado, paginaWeb, perros, telefono?, correo? }`; teléfono y correo solo con sesión (RN-15). Perros de `Dogs` (lista vacía si `Dogs` no responde). Cuenta eliminada o inexistente: 404. Un ADMINISTRADOR ve también las eliminadas y recibe además los datos de cuenta. |
| `POST /users` | A | RF-26 | `{ correo, rol, ...campos del perfil }` (también acepta `persona`/`refugio` anidados) → 201. Sin contraseña: enlace de 10 min para definirla. Mismas comprobaciones de correo que el registro. |
| `GET /users` | A | RF-27 | `?rol=&q=&incluirEliminados=true`. `[{ idUsuario, correo, rol, nombre, telefono, eliminado, perfil, ... }]`. |
| `PUT /users/{id}` (y `PATCH`) | A | RF-27 | Campos del perfil; nunca correo, contraseña ni rol. |
| `DELETE /users/{id}` | A | RF-28 | Baja lógica. 409 si es la propia cuenta o el último administrador; cierra sus sesiones; publica `CuentaEliminada`. |
| `POST /users/{id}/restore` | A | RF-28 | Restaura y publica `CuentaRestaurada`. |

**Ejemplos**

```http
POST /api/auth/register
{ "nombre": "Ana Pérez", "correo": "ana@example.com", "contrasena": "Clave-Segura-1", "telefono": "0991234567", "fechaNacimiento": "1995-05-10" }
→ 201 { "mensaje": "Cuenta creada. Revisa tu correo para confirmarla." }

POST /api/auth/email/confirm   { "token": "<del enlace>" }   → 204
POST /api/auth/login           { "correo": "ana@example.com", "contrasena": "Clave-Segura-1" }
→ 200 { "idUsuario": "…", "rol": "MIEMBRO" }   Set-Cookie: adog_sesion=…; HttpOnly; Secure; SameSite=Strict; Path=/

GET /api/auth/me
→ 200 { "idUsuario": "…", "correo": "ana@example.com", "correoConfirmado": true, "rol": "MIEMBRO", "nombre": "Ana Pérez",
        "telefono": "0991234567", "perfil": { "tipo": "persona", "idPersona": "…", "nombre": "Ana Pérez", "telefono": "0991234567",
        "fechaNacimiento": "1995-05-10", "descripcion": null, "fotoUrl": null }, "eliminado": false, … }

PUT /api/auth/me/password      { "contrasenaActual": "Clave-Segura-1", "contrasenaNueva": "Otra-Clave-2" }  → 204
PUT /api/auth/me/password      { "contrasenaActual": "mala", "contrasenaNueva": "Otra-Clave-2" }
→ 400 { "codigo": "VALIDACION", "mensaje": "Revisa los datos ingresados.", "detalles": [{ "campo": "contrasenaActual", "mensaje": "La contraseña actual no es correcta." }] }

POST /api/auth/users   { "correo": "refugio@example.com", "rol": "REFUGIO", "nombreInstitucion": "Huellitas", "ubicacion": "Quito", "telefono": "0987654321" }
→ 201 { "idUsuario": "…", "rol": "REFUGIO", "correoConfirmado": false, "nombre": "Huellitas", … }

DELETE /api/auth/users/<mi id>
→ 409 { "codigo": "CONFLICTO", "mensaje": "No puedes eliminar tu propia cuenta." }
```

**Contraseñas** (RNF-03, RN-54): mínimo 8 y máximo 128 caracteres, con letras y números (la misma regla que `errorContrasena` de la web). Se guardan con scrypt y sal.

**Enlaces de correo** (RNF-06): elementos `TOKEN#sha256(token)` en la tabla `Sessions`, de un solo uso (`DeleteItem` condicional con tipo y vigencia), 24 h para confirmar el registro y 10 min para el resto; emitir uno invalida el anterior del mismo tipo (índice `PorUsuario`). El correo sale por el evento `CorreoSolicitado`, guardado en el *outbox* en la misma transacción que la cuenta; el consumidor de la función `Events` lo envía con el adaptador de SES. Los enlaces apuntan a `WEB_BASE_URL` (`https://dev.adogtame.vieerr.xyz` en `dev`) y en `dev` el consumidor también los escribe en el registro (`EMAIL_LOG_LINKS=true`, el SES está en *sandbox*). Los eventos ya procesados se marcan en DynamoDB (`EVENT#id`, 7 días): enviar un correo no despierta Aurora.

**Dependencias.** El registro, la creación de usuarios por un administrador y el cambio de correo preguntan a `Requests` (`existeSolicitudRefugioPendiente`). Si `Requests` no está desplegado (sin `INTERNAL_FN_REQUESTS`), no responde o falla, esas rutas responden **503 `DEPENDENCIA_NO_DISPONIBLE`** y no crean nada. El perfil público pide los perros a `Dogs`; si falla, devuelve `perros: []`.

## Sesiones y autorizador (ADO-18)

- **CSRF:** `crearApp` aplica `verificarOrigen`: en `POST`/`PUT`/`PATCH`/`DELETE` el `Origin` debe ser `https://dev.adogtame.vieerr.xyz`, `https://adogtame.vieerr.xyz` o `http://localhost:5173`; sin `Origin` pasa solo si la petición no trae la cookie de sesión. Con `SameSite=Strict` el primer clic desde un enlace de correo abre la web sin cookie (los flujos de correo van con *token*).
- **Sesión:** *cookie* `adog_sesion` (32 bytes aleatorios en base64url; `HttpOnly; Secure; SameSite=Strict; Path=/`). En la tabla `Sessions` solo se guarda `SESSION#sha256(token)` con el rol y los perfiles. Caduca a los 30 minutos sin actividad: `expiraEn` (TTL) se vuelve a comprobar en cada lectura y la última actividad se actualiza como máximo una vez por minuto. El índice `PorUsuario` permite cerrar todas las sesiones de un usuario (`cerrarTodasLasSesiones`) o cambiar su rol sin que vuelva a iniciar sesión (`actualizarRolDeSesiones`). La lógica está en `src/sessions.ts`.
- **Autorizador** (`src/handlers/authorizer.ts`): Lambda de API Gateway HTTP (payload 2.0, respuesta simple, sin caché, sin fuente de identidad). Siempre autoriza y entrega `{ idUsuario, rol, idPersona, idRefugio }`, con cadenas vacías para un visitante o una sesión inválida. Solo lee DynamoDB, nunca despierta Aurora. Su ARN está en SSM `/adogtame/<stage>/auth/authorizer-arn`; los demás servicios lo conectan como se explica en el README de `@adogtame/shared`.
- **Lambda `Internal`** (`src/handlers/internal.ts`): operaciones internas para otros servicios, con los contratos de `@adogtame/shared/contracts`. Su nombre y ARN están en SSM `/adogtame/<stage>/auth/internal-fn` y `internal-fn-arn`.
  - `validarSesion`: identidad de un token (solo lee DynamoDB).
  - `obtenerPublicadores { ids, conContacto }` y `obtenerContactoSolicitante { ids }`: datos en lote (nombre, foto, tipo de cuenta, verificación, contacto); incluyen las cuentas eliminadas con `eliminado: true`; los ids desconocidos no aparecen.
  - `existeCuentaConCorreo { correo }`: cuenta activa o eliminada.
  - `crearCuentaRefugio { idSolicitud, correo, refugio }` (flujo F2): en su propia transacción crea la cuenta (correo confirmado, sin contraseña, rol REFUGIO), el perfil, el registro `cuenta_por_solicitud` (clave de idempotencia) y dos eventos `CorreoSolicitado`: el aviso `verificacionAprobada` (la plantilla compartida no lleva enlace) y `definirContrasena` con el enlace de 10 min. Repetir la llamada devuelve la misma cuenta con `creada: false` y no envía nada. 409 `CONFLICTO` si el correo ya es de una cuenta; no consulta a `Requests`. Tras la operación publica los eventos pendientes.
- **Consumidor de eventos** (`src/consumer.ts`, función `Events`): `CorreoSolicitado` envía el correo; `RescatistaAprobado` cambia MIEMBRO a RESCATISTA (solo desde MIEMBRO; otros roles no se tocan) y actualiza las sesiones vivas con `actualizarRolDeSesiones`, de modo que rige sin volver a iniciar sesión.

## Primer administrador

```bash
ADMIN_PASSWORD='<mínimo 12 caracteres>' npm run db:seed-admin -- admin@adogtame.vieerr.xyz Administrador [stage]
```

Crea un ADMINISTRADOR con el correo confirmado (`stage` por omisión `dev`). La contraseña solo se lee del entorno y nunca se escribe en pantalla. Si el correo ya es de un administrador, solo restablece su contraseña. Edita su perfil después de iniciar sesión (el teléfono y la fecha de nacimiento iniciales son valores de relleno).

## Uso

```bash
npm install
npm test             # pruebas con PGlite: sin Docker ni AWS
npm run dev          # sst dev: funciones locales contra los recursos de dev
npm run deploy:dev
npm run deploy:prod
```

Base de datos (después de `npm run db:bootstrap -- dev` en `adogtame-infra`):

```bash
npm run db:generate          # nueva migración tras cambiar src/db/schema.ts
npm run db:migrate -- dev    # aplica las migraciones
npm run db:seed -- dev       # carga los roles
npm run db:seed-admin        # primer administrador (ver arriba)
```

Requiere el perfil de AWS `bier-personal`.

## Ramas

`main` (producción), `dev` (integración) y `testing` (pruebas).

## Eventos

La función `Events` está suscrita **directamente** a los temas SNS de `adogtame-infra`, con filtro por tipo de evento (`suscribirFuncionASns` de `@adogtame/shared/sst`): sin colas intermedias, sin sondeo y sin costo en reposo. Lambda reintenta la invocación 2 veces y, agotados los intentos, deja el evento en la cola de fallos `EventsDlq` (sin consumidor). El consumidor (`src/handlers/events.ts`) tiene un límite de 60 s. Detalle de los eventos en `adog_MS.md` §7.

## Pruebas en local

```bash
npm run lint
npm test                  # unitarias, sin Docker
npm run test:coverage     # unitarias con cobertura mínima
docker compose up -d      # DynamoDB Local
npm run test:integration  # usa .env.integration.testing
docker compose down
```

## CI/CD y pruebas

- **Pruebas:** convenciones en [`TESTING.md`](https://github.com/Magdala-Commitee-Corporation/adogtame-shared/blob/dev/TESTING.md). `npm run lint`, `npm run typecheck` y `npm test` deben pasar.
- **CI** (`.github/workflows/ci.yml`): en cada *pull request* a `dev`, `testing` o `main`, y en cada *push* a `testing`, corre con Node 24 lint (Biome), typecheck, pruebas unitarias y de integración (DynamoDB Local). En los PR a `testing` o `main` y en los *push* a `testing` exige además cobertura mínima (90 % de líneas y ramas, 85 % de funciones) y `npm audit` sin vulnerabilidades altas en las dependencias de producción. El check `CI` resume el resultado. No accede a AWS.
- **Despliegue a `dev`:** al unir a `dev`, `.github/workflows/cd.yml` valida con el CI y luego ejecuta `npx sst deploy --stage dev` con el rol de GitHub OIDC `adogtame-github-deploy-dev` (variable de repositorio `AWS_DEPLOY_ROLE_ARN`). Hay un solo despliegue a la vez por repositorio (`concurrency`).
- **Migraciones:** después del despliegue corre `npx tsx scripts/db.ts migrate dev` contra Aurora.
- **Producción:** el trabajo `deploy-prod` (rama `main`) está **desactivado**: solo corre si la variable `DEPLOY_PROD` vale `true` y existe `AWS_DEPLOY_ROLE_ARN_PROD`.
