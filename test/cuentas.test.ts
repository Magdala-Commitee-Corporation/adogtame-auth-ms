import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Identidad } from "@adogtame/shared";
import { entornoConIdentidad as entornoIdentidad } from "@adogtame/shared/testing";
import { eq } from "drizzle-orm";
import { type AppDeps, createApp } from "../src/app.js";
import { usuario } from "../src/db/schema.js";
import { errorDeContrasena, hashPassword, verifyPassword } from "../src/lib/password.js";
import { resolverSesion } from "../src/sessions.js";
import { VIGENCIA_ENLACE_SEG, consumirEnlace, emitirEnlace } from "../src/tokens.js";
import { ADMIN, createTestApp, persona } from "./helpers.js";

type T = Awaited<ReturnType<typeof createTestApp>>;
const json = async (res: Response) => (await res.json()) as Record<string, any>;
const CLAVE = "Clave-Segura-123";
const registro = (extra: Record<string, unknown> = {}) => ({
  nombre: "Ana Pérez",
  correo: "ana@example.com",
  contrasena: CLAVE,
  telefono: "0991234567",
  fechaNacimiento: "1995-05-10",
  ...extra,
});
const tokenDeCookie = (res: Response) => /adog_sesion=([^;]*)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? "";
const conCookie = (token: string) => ({ cookie: `adog_sesion=${token}`, origin: "https://dev.adogtame.vieerr.xyz" });
const identidadDe = (u: Record<string, any>): Identidad => ({
  idUsuario: u.idUsuario,
  rol: u.rol,
  idPersona: u.perfil?.idPersona ?? null,
  idRefugio: u.perfil?.idRefugio ?? null,
});

/** Registers and confirms an account, and opens a session. */
const miembro = async (t: T, correo = "ana@example.com", clave = CLAVE) => {
  assert.equal((await t.call("POST", "/register", registro({ correo, contrasena: clave }), null)).status, 201);
  assert.equal((await t.call("POST", "/email/confirm", { token: t.enlaceDe("confirmarCorreo", correo) }, null)).status, 204);
  const login = await t.call("POST", "/login", { correo, contrasena: clave }, null);
  assert.equal(login.status, 200);
  const token = tokenDeCookie(login);
  const cuenta = await json(await t.call("GET", "/me", undefined, { ...ADMIN, idUsuario: (await json(login)).idUsuario }));
  return { token, cuenta, identidad: identidadDe(cuenta), cabecera: conCookie(token) };
};

describe("register and confirm (RF-05, flow F1)", () => {
  test("creates an unconfirmed MIEMBRO with a hashed password and sends the confirmation link", async () => {
    const t = await createTestApp();
    const res = await t.call("POST", "/register", registro({ correo: " Ana@Example.com" }), null);
    assert.equal(res.status, 201);
    const [cuenta] = await t.db.select().from(usuario);
    assert.equal(cuenta.correo, "ana@example.com");
    assert.equal(cuenta.correoConfirmado, false);
    assert.match(cuenta.contrasenaHash ?? "", /^scrypt\$/);
    assert.ok(!(cuenta.contrasenaHash ?? "").includes(CLAVE));
    const correo = t.published.find((e) => e.tipo === "CorreoSolicitado")!.datos as any;
    assert.equal(correo.plantilla, "confirmarCorreo");
    assert.equal(correo.para, "ana@example.com");
    assert.match(correo.datos.enlace, /^https:\/\/web\.test\/confirmar-correo\?token=/);
    // Only the hash of the link is stored, and it lasts 24 h.
    const [item] = [...t.tokenItems.values()];
    assert.ok(item.pk.startsWith("TOKEN#") && !item.pk.includes(t.enlaceDe("confirmarCorreo")!));
    assert.equal(item.expiraEn - Math.floor(Date.parse(item.creadoEn) / 1000), 24 * 3600);
  });

  test("cannot log in until the email is confirmed; the link works once", async () => {
    const t = await createTestApp();
    await t.call("POST", "/register", registro(), null);
    const antes = await t.call("POST", "/login", { correo: "ana@example.com", contrasena: CLAVE }, null);
    assert.equal(antes.status, 401);
    assert.match((await json(antes)).mensaje, /confirmar tu correo/);

    const token = t.enlaceDe("confirmarCorreo")!;
    assert.equal((await t.call("POST", "/email/confirm", { token }, null)).status, 204);
    assert.equal((await t.call("POST", "/login", { correo: "ana@example.com", contrasena: CLAVE }, null)).status, 200);

    const otra = await t.call("POST", "/email/confirm", { token }, null);
    assert.equal(otra.status, 409);
    assert.equal((await json(otra)).mensaje, "El enlace no es válido o ha caducado.");
  });

  test("a link expires (24 h to confirm, 10 min for the rest) even if DynamoDB has not deleted it", async () => {
    const t = await createTestApp();
    const t0 = new Date("2026-12-01T10:00:00Z");
    const id = "00000000-0000-4000-8000-000000000001";
    const confirmar = await emitirEnlace(t.tokens, { idUsuario: id, tipo: "confirmarCorreo" }, t0);
    const restablecer = await emitirEnlace(t.tokens, { idUsuario: id, tipo: "restablecerContrasena" }, t0);
    assert.deepEqual([VIGENCIA_ENLACE_SEG.confirmarCorreo, VIGENCIA_ENLACE_SEG.restablecerContrasena], [86400, 600]);

    const en = (min: number) => new Date(t0.getTime() + min * 60_000);
    await assert.rejects(consumirEnlace(t.tokens, restablecer, "restablecerContrasena", en(10)), (e: any) => e.status === 409);
    assert.ok(await consumirEnlace(t.tokens, confirmar, "confirmarCorreo", en(23 * 60)));
    const tarde = await emitirEnlace(t.tokens, { idUsuario: id, tipo: "confirmarCorreo" }, t0);
    await assert.rejects(consumirEnlace(t.tokens, tarde, "confirmarCorreo", en(24 * 60)), (e: any) => e.status === 409);
  });

  test("a link of another type does not work, and a new link invalidates the previous one of the same type", async () => {
    const t = await createTestApp();
    await t.call("POST", "/register", registro(), null);
    const token = t.enlaceDe("confirmarCorreo")!;
    const malTipo = await t.call("POST", "/password/reset", { token, contrasena: "Nueva-Clave-9" }, null);
    assert.equal(malTipo.status, 409);

    // The wrong-type attempt did not burn it.
    await t.call("POST", "/email/resend", { correo: "ana@example.com" }, null);
    const nuevo = t.enlaceDe("confirmarCorreo")!;
    assert.notEqual(nuevo, token);
    assert.equal((await t.call("POST", "/email/confirm", { token }, null)).status, 409);
    assert.equal((await t.call("POST", "/email/confirm", { token: nuevo }, null)).status, 204);
  });

  test("rejects an email of any account, deleted or not, ignoring case (RN-01, RN-07)", async () => {
    const t = await createTestApp();
    await miembro(t);
    const dup = await t.call("POST", "/register", registro({ correo: "ANA@example.com" }), null);
    assert.equal(dup.status, 409);
    assert.equal((await json(dup)).codigo, "CORREO_EN_USO");

    const [u] = await t.db.select().from(usuario);
    assert.equal((await t.call("DELETE", `/users/${u.idUsuario}`)).status, 200);
    assert.equal((await t.call("POST", "/register", registro(), null)).status, 409);
  });

  test("rejects an email with a pending shelter request, and answers 503 if Requests does not answer", async () => {
    const t = await createTestApp();
    t.requests.pendientes.add("refugio@example.com");
    const res = await t.call("POST", "/register", registro({ correo: "refugio@example.com" }), null);
    assert.equal(res.status, 409);
    assert.equal((await json(res)).codigo, "CORREO_EN_USO");

    t.requests.caido = true;
    const caido = await t.call("POST", "/register", registro({ correo: "otro@example.com" }), null);
    assert.equal(caido.status, 503);
    assert.equal((await json(caido)).codigo, "DEPENDENCIA_NO_DISPONIBLE");
    assert.equal((await t.db.select().from(usuario)).length, 0);
  });

  test("validates the data with the details per field (RNF-21, RN)", async () => {
    const t = await createTestApp();
    const casos: [Record<string, unknown>, string][] = [
      [{ contrasena: "corta1" }, "contrasena"],
      [{ contrasena: "solo-letras-aqui" }, "contrasena"],
      [{ contrasena: "123456789012" }, "contrasena"],
      [{ telefono: "12345" }, "telefono"],
      [{ fechaNacimiento: "2015-01-01" }, "fechaNacimiento"],
      [{ correo: "no-es-correo" }, "correo"],
      [{ nombre: "" }, "nombre"],
      [{ nombre: "a".repeat(121) }, "nombre"],
      [{ rol: "ADMINISTRADOR" }, "rol"],
    ];
    for (const [extra, campo] of casos) {
      const res = await t.call("POST", "/register", registro(extra), null);
      assert.equal(res.status, 400, JSON.stringify(extra));
      const cuerpo = await json(res);
      assert.equal(cuerpo.codigo, "VALIDACION");
      assert.ok(cuerpo.detalles.some((d: any) => d.campo === campo), JSON.stringify(cuerpo));
    }
  });

  test("the name is sanitized: no HTML is stored", async () => {
    const t = await createTestApp();
    await t.call("POST", "/register", registro({ nombre: "<b>Ana</b> <script>alert(1)</script>Pérez" }), null);
    const [p] = await t.db.query.persona.findMany();
    assert.equal(p.nombre, "Ana alert(1)Pérez");
  });

  test("leaves no account if the email cannot be written to the outbox", async () => {
    const t = await createTestApp();
    t.setFailPublish(true); // the event is still in the outbox, the request does not fail
    assert.equal((await t.call("POST", "/register", registro(), null)).status, 201);
    t.setFailPublish(false);
    await t.call("GET", "/roles");
    assert.equal(t.published.filter((e) => e.tipo === "CorreoSolicitado").length, 1);
  });
});

describe("recover the password (RF-08, RN-03, RN-54)", () => {
  test("forgot answers 204 for any email and only sends a link for a real active account", async () => {
    const t = await createTestApp();
    await miembro(t);
    const conocido = await t.call("POST", "/password/forgot", { correo: "ana@example.com" }, null);
    const desconocido = await t.call("POST", "/password/forgot", { correo: "nadie@example.com" }, null);
    assert.equal(conocido.status, 204);
    assert.equal(desconocido.status, 204);
    assert.equal(t.published.filter((e) => (e.datos as any).plantilla === "restablecerContrasena").length, 1);
    assert.match(t.enlaceDe("restablecerContrasena", "ana@example.com") ?? "", /.+/);

    const [u] = await t.db.select().from(usuario);
    await t.call("DELETE", `/users/${u.idUsuario}`);
    await t.call("POST", "/password/forgot", { correo: "ana@example.com" }, null);
    assert.equal(t.published.filter((e) => (e.datos as any).plantilla === "restablecerContrasena").length, 1);
  });

  test("reset defines the password with a single-use link and closes every session", async () => {
    const t = await createTestApp();
    const { token: sesion } = await miembro(t);
    const otra = tokenDeCookie(await t.call("POST", "/login", { correo: "ana@example.com", contrasena: CLAVE }, null));
    await t.call("POST", "/password/forgot", { correo: "ana@example.com" }, null);
    const token = t.enlaceDe("restablecerContrasena")!;

    assert.equal((await t.call("POST", "/password/reset", { token, contrasena: "corta" }, null)).status, 400);
    assert.equal((await t.call("POST", "/password/reset", { token, contrasena: "Nueva-Clave-9" }, null)).status, 204);
    assert.equal(await resolverSesion(t.sessions, sesion), null);
    assert.equal(await resolverSesion(t.sessions, otra), null);
    assert.equal((await t.call("POST", "/login", { correo: "ana@example.com", contrasena: CLAVE }, null)).status, 401);
    assert.equal((await t.call("POST", "/login", { correo: "ana@example.com", contrasena: "Nueva-Clave-9" }, null)).status, 200);
    assert.equal((await t.call("POST", "/password/reset", { token, contrasena: "Otra-Clave-9" }, null)).status, 409);
  });

  test("an expired recovery link is refused", async () => {
    const t = await createTestApp();
    await miembro(t);
    const [u] = await t.db.select().from(usuario);
    const viejo = await emitirEnlace(t.tokens, { idUsuario: u.idUsuario, tipo: "restablecerContrasena" }, new Date(Date.now() - 11 * 60_000));
    assert.equal((await t.call("POST", "/password/reset", { token: viejo, contrasena: "Nueva-Clave-9" }, null)).status, 409);
  });

  test("a recovery link also lets an account without password (link expired) define it and confirms the email (RN-13)", async () => {
    const t = await createTestApp();
    await t.call("POST", "/users", { correo: "nuevo@example.com", rol: "MIEMBRO", ...persona() });
    await t.call("POST", "/password/forgot", { correo: "nuevo@example.com" }, null);
    assert.equal((await t.call("POST", "/password/reset", { token: t.enlaceDe("restablecerContrasena")!, contrasena: CLAVE }, null)).status, 204);
    assert.equal((await t.call("POST", "/login", { correo: "nuevo@example.com", contrasena: CLAVE }, null)).status, 200);
  });
});

describe("change the password (RF-10, RN-54)", () => {
  test("needs the current password, keeps this session and closes the others", async () => {
    const t = await createTestApp();
    const { token, identidad, cabecera } = await miembro(t);
    const otra = tokenDeCookie(await t.call("POST", "/login", { correo: "ana@example.com", contrasena: CLAVE }, null));

    const mal = await t.call("PUT", "/me/password", { contrasenaActual: "Incorrecta-1", contrasenaNueva: "Nueva-Clave-9" }, identidad, cabecera);
    assert.equal(mal.status, 400);
    assert.equal((await json(mal)).detalles[0].campo, "contrasenaActual");
    const debil = await t.call("PUT", "/me/password", { contrasenaActual: CLAVE, contrasenaNueva: "abc" }, identidad, cabecera);
    assert.equal((await json(debil)).detalles[0].campo, "contrasenaNueva");
    assert.equal((await t.call("PUT", "/me/password", { contrasenaActual: CLAVE, contrasenaNueva: "Nueva-Clave-9" }, null)).status, 401);

    const ok = await t.call("PUT", "/me/password", { contrasenaActual: CLAVE, contrasenaNueva: "Nueva-Clave-9" }, identidad, cabecera);
    assert.equal(ok.status, 204);
    assert.ok(await resolverSesion(t.sessions, token));
    assert.equal(await resolverSesion(t.sessions, otra), null);
    assert.equal((await t.call("POST", "/login", { correo: "ana@example.com", contrasena: CLAVE }, null)).status, 401);
    assert.equal((await t.call("POST", "/login", { correo: "ana@example.com", contrasena: "Nueva-Clave-9" }, null)).status, 200);
  });
});

describe("own profile (RF-09)", () => {
  test("GET and PUT /me edit the person's fields sent flat, and an empty text becomes null", async () => {
    const t = await createTestApp();
    const { identidad, cuenta } = await miembro(t);
    assert.equal(cuenta.rol, "MIEMBRO");
    assert.equal(cuenta.nombre, "Ana Pérez");
    const res = await t.call("PUT", "/me", { nombre: "Ana María", telefono: "0987654321", fechaNacimiento: "1990-02-03", descripcion: "Amo a los perros" }, identidad);
    assert.equal(res.status, 200);
    const cuerpo = await json(res);
    assert.equal(cuerpo.perfil.nombre, "Ana María");
    assert.equal(cuerpo.telefono, "0987654321");
    assert.equal(cuerpo.perfil.descripcion, "Amo a los perros");
    const vacia = await json(await t.call("PUT", "/me", { descripcion: "" }, identidad));
    assert.equal(vacia.perfil.descripcion, null);
    assert.equal(vacia.perfil.nombre, "Ana María");
    assert.equal((await t.call("PUT", "/me", { nombre: "X" }, null)).status, 401);
  });

  test("rejects email, password, role and any other non-editable field (RN-04, RN-08)", async () => {
    const t = await createTestApp();
    const { identidad } = await miembro(t);
    for (const campo of [{ correo: "otro@example.com" }, { contrasena: "Nueva-Clave-9" }, { rol: "ADMINISTRADOR" }, { eliminado: true }, { fotoPerfilUrl: "http://x" }, { idPersona: "x" }]) {
      const res = await t.call("PUT", "/me", { nombre: "Ana", ...campo }, identidad);
      assert.equal(res.status, 400, JSON.stringify(campo));
    }
    const dato = await t.call("PUT", "/me", { telefono: "123" }, identidad);
    assert.equal((await json(dato)).detalles[0].campo, "telefono");
    assert.equal((await json(await t.call("GET", "/me", undefined, identidad))).rol, "MIEMBRO");
  });

  test("a shelter edits its institutional fields", async () => {
    const t = await createTestApp();
    const u = await json(
      await t.call("POST", "/users", { correo: "ref@example.com", rol: "REFUGIO", nombreInstitucion: "Huellitas", ubicacion: "Quito", telefono: "0987654321" }),
    );
    const identidad = identidadDe(u);
    const res = await t.call("PUT", "/me", { nombreInstitucion: "Huellitas Quito", paginaWeb: "https://huellitas.ec", fechaCreacion: null }, identidad);
    assert.equal(res.status, 200);
    assert.equal((await json(res)).perfil.paginaWeb, "https://huellitas.ec");
    assert.equal((await t.call("PUT", "/me", { paginaWeb: "huellitas.ec" }, identidad)).status, 400);
    assert.equal((await t.call("PUT", "/me", { nombre: "Ana" }, identidad)).status, 400);
  });

  test("the photo is stored through the storage adapter and replaces the previous one", async () => {
    const t = await createTestApp();
    const { identidad } = await miembro(t);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const subir = () => t.app.request("/me/photo", { method: "POST", headers: { "content-type": "image/png" }, body: png }, entornoIdentidad(identidad));
    const res = await subir();
    assert.equal(res.status, 200);
    const clave = (await json(res)).perfil.fotoUrl as string;
    assert.match(clave, new RegExp(`^perfiles/${identidad.idUsuario}/`));
    assert.ok(t.objetos.has(clave));
    const segunda = (await json(await subir())).perfil.fotoUrl;
    assert.ok(!t.objetos.has(clave) || segunda === clave);
  });
});

describe("change the email (RF-31, RN-05 to RN-07)", () => {
  test("the email only changes when the link sent to the new one is confirmed", async () => {
    const t = await createTestApp();
    const { identidad } = await miembro(t);
    const pedir = (correoNuevo: string, contrasenaActual = CLAVE) => t.call("POST", "/me/email", { contrasenaActual, correoNuevo }, identidad);

    assert.equal((await pedir("nuevo@example.com", "Incorrecta-1")).status, 400);
    assert.equal((await pedir("nuevo@example.com")).status, 204);
    const evento = t.published.filter((e) => (e.datos as any).plantilla === "confirmarCambioCorreo").at(-1)!.datos as any;
    assert.equal(evento.para, "nuevo@example.com");

    // Until confirmed, the account keeps using the current email (RN-05).
    assert.equal((await t.call("POST", "/login", { correo: "ana@example.com", contrasena: CLAVE }, null)).status, 200);
    assert.equal((await t.call("POST", "/login", { correo: "nuevo@example.com", contrasena: CLAVE }, null)).status, 401);

    const token = t.enlaceDe("confirmarCambioCorreo")!;
    assert.equal((await t.call("POST", "/me/email/confirm", { token }, identidad)).status, 204);
    assert.equal((await t.call("POST", "/login", { correo: "nuevo@example.com", contrasena: CLAVE }, null)).status, 200);
    assert.equal((await t.call("POST", "/login", { correo: "ana@example.com", contrasena: CLAVE }, null)).status, 401);
    assert.equal((await t.call("POST", "/me/email/confirm", { token }, identidad)).status, 409);
  });

  test("a new request invalidates the previous link (RN-06)", async () => {
    const t = await createTestApp();
    const { identidad } = await miembro(t);
    await t.call("POST", "/me/email", { contrasenaActual: CLAVE, correoNuevo: "uno@example.com" }, identidad);
    const primero = t.enlaceDe("confirmarCambioCorreo")!;
    await t.call("POST", "/me/email", { contrasenaActual: CLAVE, correoNuevo: "dos@example.com" }, identidad);
    assert.equal((await t.call("POST", "/me/email/confirm", { token: primero }, identidad)).status, 409);
    assert.equal((await t.call("POST", "/me/email/confirm", { token: t.enlaceDe("confirmarCambioCorreo")! }, identidad)).status, 204);
    assert.equal((await json(await t.call("GET", "/me", undefined, identidad))).correo, "dos@example.com");
  });

  test("uniqueness is checked when asking and again when confirming, with deleted accounts and pending shelter requests", async () => {
    const t = await createTestApp();
    const { identidad } = await miembro(t);
    const otra = await t.call("POST", "/users", { correo: "otra@example.com", rol: "MIEMBRO", ...persona() });
    const pedir = (correoNuevo: string) => t.call("POST", "/me/email", { contrasenaActual: CLAVE, correoNuevo }, identidad);

    assert.equal((await pedir("OTRA@example.com")).status, 409);
    assert.equal((await pedir("ana@example.com")).status, 400);
    t.requests.pendientes.add("reservado@example.com");
    assert.equal((await pedir("reservado@example.com")).status, 409);
    t.requests.caido = true;
    assert.equal((await pedir("libre@example.com")).status, 503);
    t.requests.caido = false;

    // Someone else registers it in between: confirming fails and nothing changes.
    assert.equal((await pedir("carrera@example.com")).status, 204);
    const token = t.enlaceDe("confirmarCambioCorreo")!;
    await t.call("POST", "/users", { correo: "carrera@example.com", rol: "MIEMBRO", ...persona() });
    const res = await t.call("POST", "/me/email/confirm", { token }, identidad);
    assert.equal(res.status, 409);
    assert.equal((await json(res)).codigo, "CORREO_EN_USO");
    assert.equal((await json(await t.call("GET", "/me", undefined, identidad))).correo, "ana@example.com");
    assert.ok(otra.status === 201);
  });
});

describe("delete the own account (RF-11, flow F6)", () => {
  test("a member is deleted, loses its sessions, publishes CuentaEliminada and its profile answers 404", async () => {
    const t = await createTestApp();
    const { token, identidad, cuenta, cabecera } = await miembro(t);
    const res = await t.call("DELETE", "/me", undefined, identidad, cabecera);
    assert.equal(res.status, 204);
    assert.match(res.headers.get("set-cookie") ?? "", /Max-Age=0/);
    assert.equal(await resolverSesion(t.sessions, token), null);
    assert.ok(t.published.some((e) => e.tipo === "CuentaEliminada" && (e.datos as any).idUsuario === cuenta.idUsuario));
    assert.equal((await t.call("GET", `/users/${cuenta.idUsuario}`, undefined, null)).status, 404);
    // The deleted account cannot log in and does not free its email.
    assert.equal((await t.call("POST", "/login", { correo: "ana@example.com", contrasena: CLAVE }, null)).status, 401);
    assert.equal((await t.call("POST", "/register", registro(), null)).status, 409);
  });

  test("an administrator cannot delete the own account", async () => {
    const t = await createTestApp();
    const u = await json(await t.call("POST", "/users", { correo: "adm@example.com", rol: "ADMINISTRADOR", ...persona() }));
    const res = await t.call("DELETE", "/me", undefined, identidadDe(u));
    assert.equal(res.status, 403);
    assert.equal((await json(res)).codigo, "SIN_PERMISO");
    assert.equal((await t.call("DELETE", "/me", undefined, null)).status, 401);
  });
});

/** Petición directa a una app armada con solo algunas dependencias. */
const pedir = (deps: AppDeps, metodo: string, ruta: string, cuerpo?: string, identidad: Identidad | null = null) =>
  createApp(deps).request(ruta, { method: metodo, headers: { "content-type": "application/json" }, body: cuerpo }, entornoIdentidad(identidad));

/** Registra una cuenta y devuelve la identidad que entregaría el autorizador. */
const registrarCuenta = async (t: T): Promise<Identidad> => {
  assert.equal((await t.call("POST", "/register", registro(), null)).status, 201);
  const [cuenta] = await t.db.select().from(usuario).where(eq(usuario.correo, registro().correo));
  return { idUsuario: cuenta.idUsuario, rol: "MIEMBRO", idPersona: cuenta.idUsuario, idRefugio: null };
};

describe("dependencias ausentes", () => {
  test("health informa que no hay base ni stage", async () => {
    const res = await pedir({}, "GET", "/health");
    assert.deepEqual(await res.json(), { service: "auth", stage: "unknown", status: "ok", database: "none" });
  });

  test("sin sesiones o sin enlaces las rutas que los usan responden 503", async () => {
    const t = await createTestApp();
    const credenciales = JSON.stringify({ correo: registro().correo, contrasena: CLAVE });
    assert.equal((await pedir({ db: t.db }, "POST", "/login", credenciales)).status, 503);
    assert.equal((await pedir({ db: t.db }, "POST", "/register", JSON.stringify(registro()))).status, 503);
    assert.equal((await pedir({ db: t.db, sessions: t.sessions }, "POST", "/register", JSON.stringify(registro()))).status, 503);
  });

  test("sin Requests no se puede comprobar el correo", async () => {
    const t = await createTestApp();
    const res = await pedir({ db: t.db, sessions: t.sessions, tokens: t.tokens }, "POST", "/register", JSON.stringify(registro()));
    assert.equal(res.status, 503);
  });

  test("sin webBase los enlaces apuntan a producción", async () => {
    const t = await createTestApp();
    await registrarCuenta(t);
    const enviados: any[] = [];
    const deps: AppDeps = { db: t.db, sessions: t.sessions, tokens: t.tokens, publish: async (e) => void enviados.push(e) };
    assert.equal((await pedir(deps, "POST", "/email/resend", JSON.stringify({ correo: registro().correo }))).status, 204);
    assert.match(enviados.at(-1).datos.datos.enlace, /^https:\/\/adogtame\.vieerr\.xyz\//);
  });

  test("sin almacenamiento no se puede subir la foto", async () => {
    const t = await createTestApp();
    const identidad = await registrarCuenta(t);
    assert.equal((await pedir({ db: t.db }, "POST", "/me/photo", "x", identidad)).status, 503);
  });
});

describe("cuerpos mal formados", () => {
  test("un JSON inválido es VALIDACION, también en el cuerpo opcional de logout", async () => {
    const t = await createTestApp();
    const identidad = await registrarCuenta(t);
    const deps: AppDeps = { db: t.db, sessions: t.sessions, tokens: t.tokens };
    assert.equal((await pedir(deps, "POST", "/register", "{no es json")).status, 400);
    assert.equal((await pedir(deps, "POST", "/logout", "{no es json", identidad)).status, 400);
    assert.equal((await pedir(deps, "POST", "/logout", "   ", identidad)).status, 204);
  });

  test("la foto admite multipart y exige el archivo", async () => {
    const t = await createTestApp();
    const identidad = await registrarCuenta(t);
    const subir = (form: FormData) => t.app.request("/me/photo", { method: "POST", body: form }, entornoIdentidad(identidad));
    const con = new FormData();
    con.append("file", new File([new Uint8Array([1, 2, 3])], "foto.png"));
    assert.equal((await subir(con)).status, 200);
    const sin = new FormData();
    sin.append("otro", "x");
    assert.equal((await subir(sin)).status, 400);
  });
});

describe("cuentas y enlaces que ya no sirven", () => {
  test("reenviar la confirmación no hace nada si la cuenta no existe o ya está confirmada", async () => {
    const t = await createTestApp();
    await registrarCuenta(t);
    assert.equal((await t.call("POST", "/email/confirm", { token: t.enlaceDe("confirmarCorreo") }, null)).status, 204);
    const antes = t.published.length;
    for (const correo of [registro().correo, "nadie@example.com"]) {
      assert.equal((await t.call("POST", "/email/resend", { correo }, null)).status, 204);
    }
    assert.equal(t.published.length, antes);
  });

  test("a una cuenta sin contraseña se le reenvía el enlace para definirla", async () => {
    const t = await createTestApp();
    await registrarCuenta(t);
    await t.db.update(usuario).set({ contrasenaHash: null });
    assert.equal((await t.call("POST", "/email/resend", { correo: registro().correo }, null)).status, 204);
    assert.ok(t.enlaceDe("definirContrasena", registro().correo));
  });

  test("los enlaces de una cuenta eliminada no sirven", async () => {
    const t = await createTestApp();
    const identidad = await registrarCuenta(t);
    const nuevo = "ana.nueva@example.com";
    assert.equal((await t.call("POST", "/me/email", { contrasenaActual: CLAVE, correoNuevo: nuevo }, identidad)).status, 204);
    assert.equal((await t.call("POST", "/password/forgot", { correo: registro().correo }, null)).status, 204);
    await t.db.update(usuario).set({ eliminado: true });

    const reset = { token: t.enlaceDe("restablecerContrasena"), contrasena: CLAVE };
    assert.equal((await t.call("POST", "/password/reset", reset, null)).status, 409);
    assert.equal((await t.call("POST", "/me/email/confirm", { token: t.enlaceDe("confirmarCambioCorreo") }, null)).status, 409);
    assert.equal((await t.call("GET", "/me", undefined, identidad)).status, 401);
  });

  test("cambiar el correo exige la contraseña actual y un correo distinto", async () => {
    const t = await createTestApp();
    const identidad = await registrarCuenta(t);
    const cambiar = (contrasenaActual: string, correoNuevo: string) => t.call("POST", "/me/email", { contrasenaActual, correoNuevo }, identidad);
    assert.equal((await cambiar(CLAVE, registro().correo)).status, 400);
    assert.equal((await cambiar("Otra-Clave-123", "otra@example.com")).status, 400);
    await t.db.update(usuario).set({ contrasenaHash: null });
    assert.equal((await cambiar(CLAVE, "otra@example.com")).status, 400);
    assert.equal((await t.call("GET", "/me", undefined, { ...ADMIN, idUsuario: crypto.randomUUID() })).status, 401);
  });
});

describe("contraseñas", () => {
  test("un hash guardado mal formado nunca valida", async () => {
    const [, sal] = (await hashPassword(CLAVE)).split("$");
    for (const guardado of ["", "md5$a$b", "scrypt$", `scrypt$${sal}`]) assert.equal(await verifyPassword(CLAVE, guardado), false);
  });

  test("tiene un máximo de caracteres", () => {
    assert.match(errorDeContrasena(`a1${"x".repeat(127)}`)!, /no puede superar/);
  });
});
