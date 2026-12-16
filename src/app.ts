/**
 * HTTP API of the Auth service. One Hono app inside one Lambda function;
 * the same app runs in tests against PGlite (app.request()).
 *
 * Identity comes from the session authorizer (`identidad()`), never from the client.
 */
import {
  type EntornoIdentidad,
  ApiError,
  crearApp,
  dependenciaNoDisponible,
  exigirIdentidad,
  noAutenticado,
  requiereRol,
  requiereSesion,
  sinPermiso,
  validacion,
} from "@adogtame/shared";
import type { AlmacenamientoImagenes } from "@adogtame/shared/storage";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import type { Contexto, ListadorDogs, VerificadorRequests } from "./contexto.js";
import {
  cambiarContrasena,
  cambiarCorreo,
  confirmarCambioCorreo,
  confirmarCorreo,
  crearUsuarioAdmin,
  definirContrasena,
  olvidoContrasena,
  registrar,
  reenviarConfirmacion,
  restablecerContrasena,
} from "./cuentas.js";
import type { Db } from "./db/client.js";
import { type CodigoRol, ROLES } from "./db/schema.js";
import {
  cambiarContrasenaSchema,
  cambiarCorreoSchema,
  correoSolicitudSchema,
  nuevaContrasenaSchema,
  registroSchema,
  tokenSchema,
} from "./esquemas.js";
import { parsearCampos as parsear } from "./lib/zod.js";
import { guardarFotoDePerfil } from "./foto.js";
import { cerrarSesionDe, iniciarSesion, leerLogin, leerLogout } from "./login.js";
import { publishPending, type Publicador } from "./lib/outbox.js";
import { filtroListadoSchema, listarVerificados, perfilPublico } from "./publico.js";
import { type SessionStore, cookieCerrada, cookieDeSesion, leerTokenDeCookies } from "./sessions.js";
import type { TokenStore } from "./tokens.js";
import {
  editarUsuario,
  eliminarUsuario,
  leerCreacion,
  leerEdicion,
  listarRoles,
  listarUsuarios,
  obtenerUsuario,
  restaurarUsuario,
} from "./users.js";

export interface AppDeps {
  /** Undefined when the stage has no database (adog_ARCH.md §3.6). */
  db?: Db;
  /** Publishes outbox events to SNS. Undefined disables publishing. */
  publish?: Publicador;
  /** Sessions table (DynamoDB). Undefined disables login and logout. */
  sessions?: SessionStore;
  /** Email links (same table). Undefined disables every flow with a link. */
  tokens?: TokenStore;
  /** Pending shelter requests (service `Requests`). Undefined: registration, creation and email change answer 503. */
  requests?: VerificadorRequests;
  /** Dogs of a public profile (service `Dogs`). Undefined or failing: the profile shows no dogs. */
  dogs?: ListadorDogs;
  /** Profile photo storage. Undefined disables `POST /me/photo`. */
  storage?: AlmacenamientoImagenes;
  /** Base of the web app for the links sent by email, e.g. `https://dev.adogtame.vieerr.xyz`. */
  webBase?: string;
  stage?: string;
}

type Env = { Variables: EntornoIdentidad["Variables"] & { db: Db } };

const filtroUsuarios = z.object({
  rol: z.enum(ROLES.map((r) => r.codigo) as [CodigoRol, ...CodigoRol[]]).optional(),
  q: z.string().trim().max(120).optional(),
  incluirEliminados: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
});

export const createApp = (deps: AppDeps) => {
  const app = crearApp<Env>("auth");

  /** Requires the database and, after the request, publishes pending outbox events (adog_ARCH.md §4.2). */
  const conBase = createMiddleware<Env>(async (c, next) => {
    if (!deps.db) throw dependenciaNoDisponible();
    c.set("db", deps.db);
    await next();
    if (deps.publish) {
      await publishPending(deps.db, deps.publish).catch((error) =>
        console.error(JSON.stringify({ servicio: "auth", outbox: "flush-failed", error: String(error) })),
      );
    }
  });

  const conSesiones = createMiddleware<Env>(async (c, next) => {
    if (!deps.sessions) throw dependenciaNoDisponible();
    await next();
  });

  app.get("/health", (c) =>
    c.json({ service: "auth", stage: deps.stage ?? "unknown", status: "ok", database: deps.db ? "configured" : "none" }),
  );

  const leerJson = async (c: { req: { json: () => Promise<unknown> } }) => {
    try {
      return await c.req.json();
    } catch {
      throw new ApiError(400, "VALIDACION", "El cuerpo de la petición debe ser JSON.");
    }
  };
  /** Cuerpo opcional: vacío equivale a `{}`. */
  const leerJsonOpcional = async (c: { req: { text: () => Promise<string> } }) => {
    const texto = await c.req.text();
    if (!texto.trim()) return {};
    try {
      return JSON.parse(texto);
    } catch {
      throw new ApiError(400, "VALIDACION", "El cuerpo de la petición debe ser JSON.");
    }
  };

  const tokenDe = (c: { req: { header: (n: string) => string | undefined } }) =>
    leerTokenDeCookies({ headers: { cookie: c.req.header("cookie") } });

  // Role catalog (public, read-only: the four roles are fixed).
  app.get("/roles", conBase, async (c) => c.json(await listarRoles(c.var.db)));

  // Session (RF-07, RF-34).
  app.post("/login", conBase, conSesiones, async (c) => {
    const { token, identidad } = await iniciarSesion(c.var.db, deps.sessions!, leerLogin(await leerJson(c)));
    c.header("Set-Cookie", cookieDeSesion(token));
    return c.json({ idUsuario: identidad.idUsuario, rol: identidad.rol });
  });

  app.post("/logout", requiereSesion<Env>(), conSesiones, async (c) => {
    const datos = leerLogout(await leerJsonOpcional(c));
    await cerrarSesionDe(deps.sessions!, exigirIdentidad(c), tokenDe(c), datos);
    c.header("Set-Cookie", cookieCerrada());
    return c.body(null, 204);
  });

  const contexto = (c: { var: { db: Db; requestId: string } }): Contexto => {
    if (!deps.sessions || !deps.tokens) throw dependenciaNoDisponible();
    return {
      db: c.var.db,
      sessions: deps.sessions,
      tokens: deps.tokens,
      requests: deps.requests,
      webBase: deps.webBase ?? "https://adogtame.vieerr.xyz",
      requestId: c.var.requestId,
    };
  };

  // ---------- Registration and email confirmation (RF-05) ----------

  app.post("/register", conBase, async (c) => {
    const datos = parsear(registroSchema, await leerJson(c));
    await registrar(contexto(c), datos);
    return c.json({ mensaje: "Cuenta creada. Revisa tu correo para confirmarla." }, 201);
  });

  app.post("/email/confirm", conBase, async (c) => {
    await confirmarCorreo(contexto(c), parsear(tokenSchema, await leerJson(c)).token);
    return c.body(null, 204);
  });

  // Extra (not in the spec): flow F1 says the user "can ask for the resend" if the first email is lost.
  app.post("/email/resend", conBase, async (c) => {
    await reenviarConfirmacion(contexto(c), parsear(correoSolicitudSchema, await leerJson(c)).correo);
    return c.body(null, 204);
  });

  // ---------- Passwords (RF-08, RF-10, RF-25) ----------

  app.post("/password/forgot", conBase, async (c) => {
    await olvidoContrasena(contexto(c), parsear(correoSolicitudSchema, await leerJson(c)).correo);
    return c.body(null, 204);
  });

  app.post("/password/reset", conBase, async (c) => {
    const { token, contrasena } = parsear(nuevaContrasenaSchema, await leerJson(c));
    await restablecerContrasena(contexto(c), token, contrasena);
    return c.body(null, 204);
  });

  app.post("/password/define", conBase, async (c) => {
    const { token, contrasena } = parsear(nuevaContrasenaSchema, await leerJson(c));
    await definirContrasena(contexto(c), token, contrasena);
    return c.body(null, 204);
  });

  app.put("/me/password", requiereSesion<Env>(), conBase, async (c) => {
    const datos = parsear(cambiarContrasenaSchema, await leerJson(c));
    await cambiarContrasena(contexto(c), exigirIdentidad(c), tokenDe(c), datos.contrasenaActual, datos.contrasenaNueva);
    return c.body(null, 204);
  });

  // ---------- Own account (RF-09, RF-11, RF-31) ----------

  /** The own account; a deleted one no longer has a session (401). */
  const cuentaPropia = async (c: { var: { db: Db; identidad: ReturnType<typeof exigirIdentidad> | null } }) => {
    const { idUsuario } = exigirIdentidad(c as never);
    const cuenta = await obtenerUsuario(c.var.db, idUsuario).catch((error) => {
      if (error instanceof ApiError && error.status === 404) throw noAutenticado();
      throw error;
    });
    if (cuenta.eliminado) throw noAutenticado();
    return cuenta;
  };

  app.get("/me", requiereSesion<Env>(), conBase, async (c) => c.json(await cuentaPropia(c)));

  // Profile fields (flat, as the web sends them). Email, password and account type are rejected (RN-04, RN-08).
  app.put("/me", requiereSesion<Env>(), conBase, async (c) => {
    const cuenta = await cuentaPropia(c);
    const cambios = leerEdicion(await leerJson(c), cuenta.perfil?.tipo);
    return c.json(await editarUsuario(c.var.db, cuenta.idUsuario, cambios));
  });

  // Photo: multipart (`file`, as the web sends it) or the raw image as the body.
  app.post("/me/photo", requiereSesion<Env>(), conBase, async (c) => {
    if (!deps.storage) throw dependenciaNoDisponible();
    const cuenta = await cuentaPropia(c);
    const tipo = c.req.header("content-type") ?? "";
    let bytes: Uint8Array;
    if (tipo.startsWith("multipart/form-data")) {
      const archivo = (await c.req.parseBody())["file"];
      if (!(archivo instanceof File)) throw validacion("Adjunta una imagen.", [{ campo: "file", mensaje: "Adjunta una imagen." }]);
      bytes = new Uint8Array(await archivo.arrayBuffer());
    } else {
      bytes = new Uint8Array(await c.req.arrayBuffer());
    }
    await guardarFotoDePerfil(c.var.db, deps.storage, cuenta.idUsuario, cuenta.perfil?.tipo ?? "persona", bytes);
    return c.json(await obtenerUsuario(c.var.db, cuenta.idUsuario));
  });

  app.post("/me/email", requiereSesion<Env>(), conBase, async (c) => {
    const datos = parsear(cambiarCorreoSchema, await leerJson(c));
    await cambiarCorreo(contexto(c), exigirIdentidad(c), datos.contrasenaActual, datos.correoNuevo);
    return c.body(null, 204);
  });

  // The link is a one-use secret sent to the NEW mailbox, so it works even if the session already expired.
  app.post("/me/email/confirm", conBase, async (c) => {
    await confirmarCambioCorreo(contexto(c), parsear(tokenSchema, await leerJson(c)).token);
    return c.body(null, 204);
  });

  // Flow F6: the account is deleted and its sessions closed. An administrator cannot (RN-11).
  app.delete("/me", requiereSesion<Env>(), conBase, async (c) => {
    const identidad = exigirIdentidad(c);
    if (identidad.rol === "ADMINISTRADOR") throw sinPermiso("Un administrador no puede eliminar su propia cuenta.");
    await eliminarUsuario(c.var.db, identidad.idUsuario, deps.sessions);
    c.header("Set-Cookie", cookieCerrada());
    return c.body(null, 204);
  });

  // ---------- Public (RF-03, RF-04) ----------

  app.get("/rescuers", conBase, async (c) =>
    c.json(await listarVerificados(c.var.db, "RESCATISTA", filtroListadoSchema.parse(c.req.query()).q)),
  );
  app.get("/shelters", conBase, async (c) =>
    c.json(await listarVerificados(c.var.db, "REFUGIO", filtroListadoSchema.parse(c.req.query()).q)),
  );

  // Public profile; an administrator also gets the account and can see deleted ones (RN-16).
  app.get("/users/:id", conBase, async (c) =>
    c.json(await perfilPublico(c.var.db, deps.dogs, c.req.param("id"), c.var.identidad, c.var.requestId)),
  );

  // ---------- Administration of users (RF-26, RF-27, RF-28) ----------

  const admin = requiereRol<Env>("ADMINISTRADOR");

  app.get("/users", admin, conBase, async (c) => c.json(await listarUsuarios(c.var.db, filtroUsuarios.parse(c.req.query()))));

  app.post("/users", admin, conBase, async (c) => c.json(await crearUsuarioAdmin(contexto(c), leerCreacion(await leerJson(c))), 201));

  const editarComoAdmin = async (c: Context<Env, "/users/:id">) => {
    const id = c.req.param("id");
    const actual = await obtenerUsuario(c.var.db, id);
    return c.json(await editarUsuario(c.var.db, id, leerEdicion(await leerJson(c), actual.perfil?.tipo)));
  };
  app.put("/users/:id", admin, conBase, editarComoAdmin);
  app.patch("/users/:id", admin, conBase, editarComoAdmin); // alias of the first version

  app.delete("/users/:id", admin, conBase, async (c) =>
    c.json(await eliminarUsuario(c.var.db, c.req.param("id"), deps.sessions, exigirIdentidad(c).idUsuario)),
  );
  app.post("/users/:id/restore", admin, conBase, async (c) => c.json(await restaurarUsuario(c.var.db, c.req.param("id"))));

  return app;
};
