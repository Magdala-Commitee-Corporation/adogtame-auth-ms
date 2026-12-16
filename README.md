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

- **PostgreSQL** (base `auth` en el cluster de Aurora de `adogtame-infra`): `usuario`, `rol`, `usuario_rol`, `persona`, `refugio` y `outbox`. El esquema está en `src/db/schema.ts` y las migraciones en `drizzle/`. Acceso con Drizzle por la Data API, sin VPC. El cluster se pausa a los 5 minutos sin uso; la primera petición después tarda unos 15 s más.
- **DynamoDB** (tabla `Sessions`): sesiones y enlaces de correo por hash, con TTL en `expiraEn`.
- Hoy solo la etapa `dev` tiene base. En `prod`, las rutas que la usan responden `503 DEPENDENCIA_NO_DISPONIBLE`.

Detalle en `adog_MS.md` §3.2.

## API

La identidad de cada petición la entrega el autorizador (ver abajo); el servicio la lee con `identidad()` de `@adogtame/shared` y nunca de lo que envía el cliente. Las rutas llevan el prefijo `/api/auth` por CloudFront (por ejemplo `POST /api/auth/login`).

| Método y ruta | Quién | Descripción |
|---|---|---|
| `GET /health` | Público | Estado del servicio y si tiene base configurada. |
| `GET /roles` | Público | Catálogo de los 4 roles. |
| `POST /login` | Visitante | Cuerpo `{ correo, contrasena }`. Valida credenciales, correo confirmado y cuenta no eliminada; abre la sesión con la *cookie* `adog_sesion`. «Usuario o contraseña incorrectos.» en todos los casos de credenciales, sin revelar si el correo existe. |
| `POST /logout` | Registrado | Cuerpo opcional `{ todas?: boolean }`. Cierra la sesión actual o todas las del usuario (RF-34) y borra la *cookie*. Responde 204. |
| `GET /me` | Registrado | Cuenta, perfil y rol propios. La edición del perfil es de otra tarea. |
| `GET /users?rol=&q=&incluirEliminados=` | ADMINISTRADOR | Lista usuarios con su rol y perfil. |
| `POST /users` | ADMINISTRADOR | Crea usuario, rol y perfil (persona o refugio) en una transacción. |
| `GET /users/{id}` | ADMINISTRADOR | Obtiene un usuario. |
| `PATCH /users/{id}` | ADMINISTRADOR | Edita el perfil (no correo, contraseña ni rol). |
| `DELETE /users/{id}` | ADMINISTRADOR | Borrado lógico; nunca deja el sistema sin administradores. Cierra sus sesiones y publica `CuentaEliminada`. |
| `POST /users/{id}/restore` | ADMINISTRADOR | Restaura la cuenta. Publica `CuentaRestaurada`. |

Los errores siguen el contrato común (`{ codigo, mensaje, detalles? }`); sin sesión responden 401 `NO_AUTENTICADO` y con otro rol 403 `SIN_PERMISO`.

## Sesiones y autorizador (ADO-18)

- **Sesión:** *cookie* `adog_sesion` (32 bytes aleatorios en base64url; `HttpOnly; Secure; SameSite=Lax; Path=/`). En la tabla `Sessions` solo se guarda `SESSION#sha256(token)` con el rol y los perfiles. Caduca a los 30 minutos sin actividad: `expiraEn` (TTL) se vuelve a comprobar en cada lectura y la última actividad se actualiza como máximo una vez por minuto. El índice `PorUsuario` permite cerrar todas las sesiones de un usuario (`cerrarTodasLasSesiones`) o cambiar su rol sin que vuelva a iniciar sesión (`actualizarRolDeSesiones`). La lógica está en `src/sessions.ts`.
- **Autorizador** (`src/handlers/authorizer.ts`): Lambda de API Gateway HTTP (payload 2.0, respuesta simple, sin caché, sin fuente de identidad). Siempre autoriza y entrega `{ idUsuario, rol, idPersona, idRefugio }`, con cadenas vacías para un visitante o una sesión inválida. Solo lee DynamoDB, nunca despierta Aurora. Su ARN está en SSM `/adogtame/<stage>/auth/authorizer-arn`; los demás servicios lo conectan como se explica en el README de `@adogtame/shared`.
- **Lambda `Internal`** (`src/handlers/internal.ts`): operaciones internas para otros servicios. Implementada: `validarSesion`. Pendientes (lanzan «no implementado»): `obtenerPublicadores`, `obtenerContactoSolicitante`, `existeCuentaConCorreo`, `crearCuentaRefugio`. Su nombre y ARN están en SSM `/adogtame/<stage>/auth/internal-fn` y `internal-fn-arn`.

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
```

Requiere el perfil de AWS `bier-personal`.

## Ramas

`main` (producción), `dev` (integración) y `testing` (pruebas).

## Eventos

Una cola SQS (`Events`) suscrita a los temas de `adogtame-infra` con filtro por tipo de evento, y una cola de mensajes fallidos (`EventsDlq`) tras 5 intentos. El consumidor (`src/handlers/events.ts`) tiene un límite de 60 s. Detalle de los eventos en `adog_MS.md` §7.
