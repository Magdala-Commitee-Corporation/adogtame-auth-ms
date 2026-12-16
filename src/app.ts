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
} from "@adogtame/shared";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import type { Db } from "./db/client.js";
import { type CodigoRol, ROLES } from "./db/schema.js";
import { cerrarSesionDe, iniciarSesion, leerLogin, leerLogout } from "./login.js";
import { publishPending, type Publicador } from "./lib/outbox.js";
import { type SessionStore, cookieCerrada, cookieDeSesion, leerTokenDeCookies } from "./sessions.js";
import {
  crearUsuario,
  crearUsuarioSchema,
  editarUsuario,
  editarUsuarioSchema,
  eliminarUsuario,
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

  // Own account: account, profile and role. Editing the profile belongs to RF-09 (not here).
  app.get("/me", requiereSesion<Env>(), conBase, async (c) => {
    const cuenta = await obtenerUsuario(c.var.db, exigirIdentidad(c).idUsuario).catch((error) => {
      if (error instanceof ApiError && error.status === 404) throw noAutenticado();
      throw error;
    });
    if (cuenta.eliminado) throw noAutenticado();
    return c.json(cuenta);
  });

  // Administration of users (RF-26, RF-27, RF-28).
  const users = new Hono<Env>();
  users.use(requiereRol<Env>("ADMINISTRADOR"), conBase);
  users.get("/", async (c) => c.json(await listarUsuarios(c.var.db, filtroUsuarios.parse(c.req.query()))));
  users.post("/", async (c) => c.json(await crearUsuario(c.var.db, crearUsuarioSchema.parse(await leerJson(c))), 201));
  users.get("/:id", async (c) => c.json(await obtenerUsuario(c.var.db, c.req.param("id"))));
  users.patch("/:id", async (c) =>
    c.json(await editarUsuario(c.var.db, c.req.param("id"), editarUsuarioSchema.parse(await leerJson(c)))),
  );
  users.delete("/:id", async (c) => c.json(await eliminarUsuario(c.var.db, c.req.param("id"), deps.sessions)));
  users.post("/:id/restore", async (c) => c.json(await restaurarUsuario(c.var.db, c.req.param("id"))));
  app.route("/users", users);

  return app;
};
