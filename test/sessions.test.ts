import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { entornoConIdentidad } from "@adogtame/shared/testing";
import { eq } from "drizzle-orm";
import { crearAutorizador } from "../src/authorizer.js";
import { crearAdministrador } from "../src/db/seed-admin.js";
import type { Db } from "../src/db/client.js";
import { usuario } from "../src/db/schema.js";
import { hashPassword } from "../src/lib/password.js";
import { crearInternal } from "../src/internal.js";
import {
  COOKIE_SESION,
  INACTIVIDAD_SEG,
  actualizarRolDeSesiones,
  cerrarTodasLasSesiones,
  claveSesion,
  crearSesion,
  leerTokenDeCookies,
  resolverSesion,
} from "../src/sessions.js";
import { crearUsuario } from "../src/users.js";
import { createMemorySessionStore, createTestApp, persona } from "./helpers.js";

const json = async (res: Response) => (await res.json()) as Record<string, any>;
const CLAVE = "Clave-Segura-123";

/** Creates an account with password and, by default, a confirmed email. */
const cuenta = async (db: Db, correo: string, extra: { confirmado?: boolean; clave?: string | null; rol?: "MIEMBRO" | "ADMINISTRADOR" } = {}) => {
  const u = await crearUsuario(db, { correo, rol: extra.rol ?? "MIEMBRO", persona: persona() } as never);
  await db
    .update(usuario)
    .set({
      contrasenaHash: extra.clave === null ? null : await hashPassword(extra.clave ?? CLAVE),
      correoConfirmado: extra.confirmado ?? true,
    })
    .where(eq(usuario.idUsuario, u.idUsuario));
  return u;
};

const cookieDe = (res: Response) => res.headers.get("set-cookie") ?? "";
const tokenDe = (res: Response) => /adog_sesion=([^;]*)/.exec(cookieDe(res))?.[1] ?? "";
const conCookie = (token: string) => ({ cookie: `${COOKIE_SESION}=${token}`, origin: "https://dev.adogtame.vieerr.xyz" });

describe("login (RF-07)", () => {
  test("valid credentials open a session and set the cookie with the right flags", async () => {
    const { call, db, items } = await createTestApp();
    const u = await cuenta(db, "ana@example.com");
    const res = await call("POST", "/login", { correo: "ANA@example.com", contrasena: CLAVE }, null);
    assert.equal(res.status, 200);
    assert.deepEqual(await json(res), { idUsuario: u.idUsuario, rol: "MIEMBRO" });
    const cookie = cookieDe(res);
    for (const flag of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) assert.ok(cookie.includes(flag), flag);
    const token = tokenDe(res);
    assert.ok(token.length >= 43);
    // Only the hash is stored.
    assert.equal(items.size, 1);
    const [item] = [...items.values()];
    assert.equal(item.pk, claveSesion(token));
    assert.ok(!JSON.stringify(item).includes(token));
    assert.equal(item.idPersona, u.perfil?.tipo === "persona" ? (u.perfil as any).idPersona : null);
  });

  test("wrong password, unknown email and deleted account give the same generic answer", async () => {
    const { call, db } = await createTestApp();
    const u = await cuenta(db, "ana@example.com");
    await cuenta(db, "baja@example.com");
    await db.update(usuario).set({ eliminado: true }).where(eq(usuario.correo, "baja@example.com"));
    const respuestas = [];
    for (const body of [
      { correo: "ana@example.com", contrasena: "otra" },
      { correo: "nadie@example.com", contrasena: CLAVE },
      { correo: "baja@example.com", contrasena: CLAVE },
    ]) {
      const res = await call("POST", "/login", body, null);
      assert.equal(res.status, 401);
      assert.equal(cookieDe(res), "");
      respuestas.push(await json(res));
    }
    assert.deepEqual(respuestas[0], respuestas[1]);
    assert.deepEqual(respuestas[1], respuestas[2]);
    assert.equal(respuestas[0].codigo, "NO_AUTENTICADO");
    assert.equal(respuestas[0].mensaje, "Usuario o contraseña incorrectos.");
  });

  test("an unconfirmed email cannot log in; the hint only appears with the right password", async () => {
    const { call, db } = await createTestApp();
    await cuenta(db, "sin@example.com", { confirmado: false });
    const bien = await call("POST", "/login", { correo: "sin@example.com", contrasena: CLAVE }, null);
    assert.equal(bien.status, 401);
    assert.equal((await json(bien)).mensaje, "Debes confirmar tu correo antes de iniciar sesión.");
    const mal = await call("POST", "/login", { correo: "sin@example.com", contrasena: "otra" }, null);
    assert.equal((await json(mal)).mensaje, "Usuario o contraseña incorrectos.");
  });

  test("an account without a password yet cannot log in", async () => {
    const { call, db } = await createTestApp();
    await cuenta(db, "nueva@example.com", { clave: null });
    const res = await call("POST", "/login", { correo: "nueva@example.com", contrasena: "" }, null);
    assert.equal(res.status, 400);
    const res2 = await call("POST", "/login", { correo: "nueva@example.com", contrasena: "x" }, null);
    assert.equal(res2.status, 401);
  });
});

describe("me and logout (RF-34)", () => {
  const abrir = async () => {
    const t = await createTestApp();
    const u = await cuenta(t.db, "ana@example.com");
    const res = await t.call("POST", "/login", { correo: "ana@example.com", contrasena: CLAVE }, null);
    const token = tokenDe(res);
    const identidad = { idUsuario: u.idUsuario, rol: "MIEMBRO" as const, idPersona: (u.perfil as any).idPersona, idRefugio: null };
    return { ...t, u, token, identidad };
  };

  test("GET /me returns the own account with profile and role, and needs a session", async () => {
    const { call, identidad, u } = await abrir();
    const res = await call("GET", "/me", undefined, identidad);
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.equal(body.idUsuario, u.idUsuario);
    assert.equal(body.rol, "MIEMBRO");
    assert.equal(body.perfil.nombre, "Ana Pérez");
    assert.equal("contrasenaHash" in body, false);
    assert.equal((await call("GET", "/me", undefined, null)).status, 401);
  });

  test("CSRF: un POST con la cookie de sesión y sin Origin (o con otro) se rechaza; sin cookie pasa", async () => {
    const { call, identidad, token } = await abrir();
    const sinOrigen = await call("POST", "/logout", {}, identidad, { cookie: `${COOKIE_SESION}=${token}` });
    assert.equal(sinOrigen.status, 403);
    const ajeno = await call("POST", "/logout", {}, identidad, { cookie: `${COOKIE_SESION}=${token}`, origin: "https://malo.example.com" });
    assert.equal(ajeno.status, 403);
    assert.equal((await call("POST", "/logout", {}, identidad, conCookie(token))).status, 204);
  });

  test("POST /logout closes the current session and clears the cookie", async () => {
    const { call, identidad, token, items, sessions } = await abrir();
    const res = await call("POST", "/logout", {}, identidad, conCookie(token));
    assert.equal(res.status, 204);
    assert.ok(cookieDe(res).includes("Max-Age=0"));
    assert.equal(items.size, 0);
    assert.equal(await resolverSesion(sessions, token), null);
  });

  test("POST /logout with { todas: true } closes every session of the user and no one else's", async () => {
    const { call, db, identidad, token, items } = await abrir();
    await call("POST", "/login", { correo: "ana@example.com", contrasena: CLAVE }, null);
    await call("POST", "/login", { correo: "ana@example.com", contrasena: CLAVE }, null);
    const otra = await cuenta(db, "otra@example.com");
    await call("POST", "/login", { correo: "otra@example.com", contrasena: CLAVE }, null);
    assert.equal(items.size, 4);
    const res = await call("POST", "/logout", { todas: true }, identidad, conCookie(token));
    assert.equal(res.status, 204);
    assert.deepEqual([...items.values()].map((i) => i.idUsuario), [otra.idUsuario]);
  });

  test("logout without session is 401 and a malformed body is 400", async () => {
    const { call, identidad } = await abrir();
    assert.equal((await call("POST", "/logout", {}, null)).status, 401);
    assert.equal((await call("POST", "/logout", { todas: "si" }, identidad)).status, 400);
  });

  test("deleting an account closes its sessions", async () => {
    const { call, items, u } = await abrir();
    assert.equal(items.size, 1);
    await call("DELETE", `/users/${u.idUsuario}`);
    assert.equal(items.size, 0);
  });
});

describe("session store rules", () => {
  const ident = { idUsuario: "00000000-0000-4000-8000-000000000001", rol: "RESCATISTA" as const, idPersona: "00000000-0000-4000-8000-000000000002", idRefugio: null };
  const t0 = new Date("2026-01-01T10:00:00Z");
  const despues = (seg: number) => new Date(t0.getTime() + seg * 1000);

  test("the token is random 32 bytes (base64url) and only its hash is stored", async () => {
    const { store, items } = createMemorySessionStore();
    const a = await crearSesion(store, ident, t0);
    const b = await crearSesion(store, ident, t0);
    assert.notEqual(a, b);
    assert.match(a, /^[A-Za-z0-9_-]{43}$/);
    assert.ok([...items.keys()].every((k) => /^SESSION#[0-9a-f]{64}$/.test(k)));
    assert.ok(![...items.values()].some((i) => JSON.stringify(i).includes(a)));
  });

  test("expires after 30 minutes of inactivity, even if the TTL has not deleted the item", async () => {
    const { store, items } = createMemorySessionStore();
    const viva = await crearSesion(store, ident, t0);
    const vencida = await crearSesion(store, ident, t0);
    assert.deepEqual(await resolverSesion(store, viva, despues(INACTIVIDAD_SEG - 1)), ident);
    assert.equal(await resolverSesion(store, vencida, despues(INACTIVIDAD_SEG)), null);
    assert.equal(items.size, 2, "the item is still there (TTL cleans up later) but is not accepted");
  });

  test("activity extends the session, updated at most once per minute", async () => {
    const { store, items } = createMemorySessionStore();
    const token = await crearSesion(store, ident, t0);
    const pk = claveSesion(token);
    const inicial = items.get(pk)!.expiraEn;
    await resolverSesion(store, token, despues(30));
    assert.equal(items.get(pk)!.expiraEn, inicial, "no write within the first minute");
    await resolverSesion(store, token, despues(60));
    assert.equal(items.get(pk)!.expiraEn, inicial + 60);
    await resolverSesion(store, token, despues(90));
    assert.equal(items.get(pk)!.expiraEn, inicial + 60, "still within a minute of the last write");
    // Active use keeps it alive past the original 30 minutes.
    for (let s = 120; s <= 3600; s += 60) assert.ok(await resolverSesion(store, token, despues(s)), `at ${s}s`);
  });

  test("unknown or empty tokens are visitors", async () => {
    const { store } = createMemorySessionStore();
    assert.equal(await resolverSesion(store, undefined), null);
    assert.equal(await resolverSesion(store, "inventado"), null);
    assert.equal(await resolverSesion(store, "x".repeat(500)), null);
  });

  test("closes all sessions of a user (optionally keeping one) and updates the role of live sessions", async () => {
    const { store, items } = createMemorySessionStore();
    const a = await crearSesion(store, ident, t0);
    const b = await crearSesion(store, ident, t0);
    assert.equal(await cerrarTodasLasSesiones(store, ident.idUsuario, claveSesion(a)), 1);
    assert.deepEqual([...items.keys()], [claveSesion(a)]);
    await actualizarRolDeSesiones(store, ident.idUsuario, { rol: "MIEMBRO", idPersona: ident.idPersona, idRefugio: null });
    assert.equal((await resolverSesion(store, a, t0))?.rol, "MIEMBRO");
    assert.equal(await resolverSesion(store, b, t0), null);
  });

  test("reads the cookie from payload 2.0 `cookies` or from the cookie header", () => {
    assert.equal(leerTokenDeCookies({ cookies: ["a=1", `${COOKIE_SESION}=tok`] }), "tok");
    assert.equal(leerTokenDeCookies({ headers: { cookie: `a=1; ${COOKIE_SESION}=tok2; b=2` } }), "tok2");
    assert.equal(leerTokenDeCookies({ headers: {} }), undefined);
    assert.equal(leerTokenDeCookies({ cookies: [`x${COOKIE_SESION}=tok`] }), undefined);
  });
});

describe("authorizer outputs", () => {
  const ident = { idUsuario: "00000000-0000-4000-8000-000000000001", rol: "REFUGIO" as const, idPersona: null, idRefugio: "00000000-0000-4000-8000-000000000003" };

  test("always authorizes: a visitor gets empty identity values", async () => {
    const { store } = createMemorySessionStore();
    const auth = crearAutorizador(store);
    const vacio = { idUsuario: "", rol: "", idPersona: "", idRefugio: "" };
    assert.deepEqual(await auth({}), { isAuthorized: true, context: vacio });
    assert.deepEqual(await auth({ cookies: [`${COOKIE_SESION}=falsa`] }), { isAuthorized: true, context: vacio });
  });

  test("a valid cookie gives the identity as strings (empty for the profile that does not apply)", async () => {
    const { store } = createMemorySessionStore();
    const token = await crearSesion(store, ident);
    const out = await crearAutorizador(store)({ cookies: [`${COOKIE_SESION}=${token}`] });
    assert.deepEqual(out, { isAuthorized: true, context: { idUsuario: ident.idUsuario, rol: "REFUGIO", idPersona: "", idRefugio: ident.idRefugio } });
  });

  test("an expired session is a visitor; a store failure also degrades to visitor", async () => {
    const { store } = createMemorySessionStore();
    const token = await crearSesion(store, ident, new Date("2020-01-01T00:00:00Z"));
    const out = await crearAutorizador(store)({ cookies: [`${COOKIE_SESION}=${token}`] });
    assert.equal(out.context.idUsuario, "");
    const roto = { ...store, get: async () => { throw new Error("dynamo"); } };
    const out2 = await crearAutorizador(roto)({ cookies: [`${COOKIE_SESION}=${token}`] });
    assert.deepEqual([out2.isAuthorized, out2.context.idUsuario], [true, ""]);
  });

  test("the authorizer context is what the services read as identity", async () => {
    const { app, db, sessions } = await createTestApp();
    const admin = await cuenta(db, "admin@example.com", { rol: "ADMINISTRADOR" });
    const token = await crearSesion(sessions, { idUsuario: admin.idUsuario, rol: "ADMINISTRADOR", idPersona: (admin.perfil as any).idPersona, idRefugio: null });
    const { context } = await crearAutorizador(sessions)({ cookies: [`${COOKIE_SESION}=${token}`] });
    const env = { event: { requestContext: { authorizer: { lambda: context } } } };
    assert.equal((await app.request("/users", {}, env)).status, 200);
    assert.equal((await app.request("/users")).status, 401);
  });
});

describe("internal Lambda", () => {
  const contexto = async () => {
    const t = await createTestApp();
    return { ...t, ctx: { db: t.db, sessions: t.sessions, tokens: t.tokens, webBase: "https://web.test" } };
  };

  test("validarSesion returns the identity of a live session and null otherwise", async () => {
    const { ctx, sessions } = await contexto();
    const ident = { idUsuario: "00000000-0000-4000-8000-000000000001", rol: "MIEMBRO" as const, idPersona: "00000000-0000-4000-8000-000000000002", idRefugio: null };
    const token = await crearSesion(sessions, ident);
    const handler = crearInternal(ctx);
    const base = { op: "validarSesion", caller: "dogs" as const, requestId: "r" };
    assert.deepEqual(await handler({ ...base, args: { token } }), { ok: true, data: { identidad: ident } });
    assert.deepEqual(await handler({ ...base, args: { token: "otro" } }), { ok: true, data: { identidad: null } });
  });

  test("unknown callers are refused", async () => {
    const { ctx } = await contexto();
    const x = await crearInternal(ctx)({ op: "validarSesion", args: { token: "t" }, caller: "web" as never, requestId: "r" });
    assert.equal((x as any).error.codigo, "SIN_PERMISO");
  });
});

describe("admin seed (ADO-26)", () => {
  test("creates a confirmed administrator that can log in, and repeating it only resets the password", async () => {
    const { call, db } = await createTestApp();
    const primero = await crearAdministrador(db, "admin@adogtame.vieerr.xyz", "Administrador", "una-clave-larga-1");
    assert.equal(primero.creado, true);
    const ok = await call("POST", "/login", { correo: "admin@adogtame.vieerr.xyz", contrasena: "una-clave-larga-1" }, null);
    assert.equal(ok.status, 200);
    assert.equal((await json(ok)).rol, "ADMINISTRADOR");

    const otra = await crearAdministrador(db, "ADMIN@adogtame.vieerr.xyz", "Administrador", "otra-clave-larga-2");
    assert.deepEqual(otra, { idUsuario: primero.idUsuario, creado: false });
    assert.equal((await call("POST", "/login", { correo: "admin@adogtame.vieerr.xyz", contrasena: "una-clave-larga-1" }, null)).status, 401);
    assert.equal((await call("POST", "/login", { correo: "admin@adogtame.vieerr.xyz", contrasena: "otra-clave-larga-2" }, null)).status, 200);
  });

  test("rejects short passwords and does not take over a non-admin account", async () => {
    const { db } = await createTestApp();
    await assert.rejects(crearAdministrador(db, "a@example.com", "A", "corta"), /12 caracteres/);
    await cuenta(db, "miembro@example.com");
    await assert.rejects(crearAdministrador(db, "miembro@example.com", "M", "una-clave-larga-1"), (e: any) => e.status === 409);
  });
});
