import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type Identidad } from "@adogtame/shared";
import type { ServicioCorreo } from "@adogtame/shared/email";
import type { Idempotencia } from "@adogtame/shared/events";
import { eq } from "drizzle-orm";
import { crearConsumidor } from "../src/consumer.js";
import { cuentaPorSolicitud, usuario, usuarioRol } from "../src/db/schema.js";
import { crearInternal } from "../src/internal.js";
import { crearSesion, resolverSesion } from "../src/sessions.js";
import { ADMIN, createTestApp, persona } from "./helpers.js";

type T = Awaited<ReturnType<typeof createTestApp>>;
const json = async (res: Response) => (await res.json()) as Record<string, any>;
const identidadDe = (u: Record<string, any>): Identidad => ({ idUsuario: u.idUsuario, rol: u.rol, idPersona: u.perfil?.idPersona ?? null, idRefugio: u.perfil?.idRefugio ?? null });
const crear = async (t: T, correo: string, rol: string, extra: Record<string, unknown> = {}) => {
  const res = await t.call("POST", "/users", rol === "REFUGIO"
    ? { correo, rol, nombreInstitucion: "Huellitas", ubicacion: "Quito", telefono: "0987654321", ...extra }
    : { correo, rol, ...persona(), ...extra });
  assert.equal(res.status, 201, await res.clone().text());
  return json(res);
};

describe("administrator creates accounts (RF-26)", () => {
  test("creates any type from the web's flat body, with a define-password link that also confirms the email", async () => {
    const t = await createTestApp();
    const u = await crear(t, "resc@example.com", "RESCATISTA");
    assert.equal(u.rol, "RESCATISTA");
    assert.equal(u.correoConfirmado, false);
    assert.equal(u.eliminado, false);
    assert.equal(u.nombre, "Ana Pérez");
    assert.equal(t.requests.consultas, 1);

    const token = t.enlaceDe("definirContrasena", "resc@example.com")!;
    assert.ok(token);
    const item = [...t.tokenItems.values()].find((i) => i.tipo === "definirContrasena")!;
    assert.equal(item.expiraEn - Math.floor(Date.parse(item.creadoEn) / 1000), 600);
    assert.equal((await t.call("POST", "/login", { correo: "resc@example.com", contrasena: "Clave-Segura-1" }, null)).status, 401);
    assert.equal((await t.call("POST", "/password/define", { token, contrasena: "debil" }, null)).status, 400);
    assert.equal((await t.call("POST", "/password/define", { token, contrasena: "Clave-Segura-1" }, null)).status, 204);
    assert.equal((await t.call("POST", "/login", { correo: "resc@example.com", contrasena: "Clave-Segura-1" }, null)).status, 200);
    assert.equal((await t.call("POST", "/password/define", { token, contrasena: "Clave-Segura-2" }, null)).status, 409);
  });

  test("checks the email like the registration: any account, pending shelter request, Requests down", async () => {
    const t = await createTestApp();
    await crear(t, "ana@example.com", "MIEMBRO");
    assert.equal((await t.call("POST", "/users", { correo: "ANA@example.com", rol: "MIEMBRO", ...persona() })).status, 409);
    t.requests.pendientes.add("res@example.com");
    assert.equal((await t.call("POST", "/users", { correo: "res@example.com", rol: "MIEMBRO", ...persona() })).status, 409);
    t.requests.caido = true;
    const res = await t.call("POST", "/users", { correo: "x@example.com", rol: "MIEMBRO", ...persona() });
    assert.equal(res.status, 503);
    assert.equal((await json(res)).codigo, "DEPENDENCIA_NO_DISPONIBLE");
  });

  test("the profile must fit the role and the data are validated", async () => {
    const t = await createTestApp();
    const mal = await t.call("POST", "/users", { correo: "a@example.com", rol: "MIEMBRO", nombreInstitucion: "X", ubicacion: "Y", telefono: "0987654321" });
    assert.equal(mal.status, 400);
    const tel = await t.call("POST", "/users", { correo: "b@example.com", rol: "REFUGIO", nombreInstitucion: "X", ubicacion: "Y", telefono: "123" });
    assert.equal((await json(tel)).detalles[0].campo, "telefono");
  });

  test("lists, searches and edits (PUT and the PATCH alias) but never email, password or role (RN-04, RN-08)", async () => {
    const t = await createTestApp();
    const ana = await crear(t, "ana@example.com", "MIEMBRO");
    const lista = await json(await t.call("GET", "/users?q=ana"));
    assert.equal(lista.length, 1);
    assert.equal(lista[0].nombre, "Ana Pérez");
    assert.equal(lista[0].telefono, "0991234567");

    const put = await t.call("PUT", `/users/${ana.idUsuario}`, { nombre: "Ana M", telefono: "0987654321" });
    assert.equal(put.status, 200);
    assert.equal((await json(put)).nombre, "Ana M");
    for (const prohibido of [{ correo: "x@example.com" }, { contrasena: "Clave-Segura-1" }, { rol: "ADMINISTRADOR" }]) {
      assert.equal((await t.call("PUT", `/users/${ana.idUsuario}`, { nombre: "Ana", ...prohibido })).status, 400);
    }
    assert.equal((await t.call("PUT", `/users/${ana.idUsuario}`, { nombreInstitucion: "X" })).status, 400);
    assert.equal((await t.call("PUT", "/users/no-es-id", { nombre: "A" })).status, 404);
    for (const metodo of ["PUT", "POST", "DELETE"]) {
      const ruta = metodo === "POST" ? "/users" : `/users/${ana.idUsuario}`;
      assert.equal((await t.call(metodo, ruta, {}, { ...ADMIN, rol: "RESCATISTA" })).status, 403);
      assert.equal((await t.call(metodo, ruta, {}, null)).status, 401);
    }
  });

  test("an administrator cannot delete themselves nor the last administrator; deleting closes sessions (RF-28, RN-11)", async () => {
    const t = await createTestApp();
    const a1 = await crear(t, "a1@example.com", "ADMINISTRADOR");
    const a2 = await crear(t, "a2@example.com", "ADMINISTRADOR");
    const ana = await crear(t, "ana@example.com", "MIEMBRO");

    const propio = await t.call("DELETE", `/users/${a1.idUsuario}`, undefined, identidadDe(a1));
    assert.equal(propio.status, 409);
    assert.match((await json(propio)).mensaje, /tu propia cuenta/);

    const sesion = await crearSesion(t.sessions, identidadDe(ana));
    assert.equal((await t.call("DELETE", `/users/${ana.idUsuario}`, undefined, identidadDe(a1))).status, 200);
    assert.equal(await resolverSesion(t.sessions, sesion), null);

    assert.equal((await t.call("DELETE", `/users/${a2.idUsuario}`, undefined, identidadDe(a1))).status, 200);
    const ultimo = await t.call("DELETE", `/users/${a1.idUsuario}`, undefined, identidadDe(a2));
    assert.equal(ultimo.status, 409);
    assert.equal((await json(ultimo)).codigo, "ULTIMO_ADMINISTRADOR");
    assert.equal((await t.call("POST", `/users/${ana.idUsuario}/restore`, undefined, identidadDe(a1))).status, 200);
  });
});

describe("public lists and profile (RF-03, RF-04)", () => {
  test("lists only active verified rescuers and shelters, with the fields the web reads", async () => {
    const t = await createTestApp();
    await crear(t, "resc@example.com", "RESCATISTA", { nombre: "Rosa Rescatista", descripcion: "Rescato perros" });
    const baja = await crear(t, "baja@example.com", "RESCATISTA", { nombre: "Baja" });
    await crear(t, "ana@example.com", "MIEMBRO");
    await crear(t, "ref@example.com", "REFUGIO");
    await t.call("DELETE", `/users/${baja.idUsuario}`);

    const rescuers = await json(await t.call("GET", "/rescuers", undefined, null));
    assert.deepEqual(rescuers.map((r: any) => r.nombre), ["Rosa Rescatista"]);
    assert.deepEqual(Object.keys(rescuers[0]).sort(), ["descripcion", "fotoUrl", "idUsuario", "nombre", "rol", "ubicacion"]);
    const shelters = await json(await t.call("GET", "/shelters", undefined, null));
    assert.equal(shelters.length, 1);
    assert.equal(shelters[0].ubicacion, "Quito");
    assert.equal((await json(await t.call("GET", "/shelters?q=zzz", undefined, null))).length, 0);
  });

  test("phone and email only with a session (RN-15); dogs come from Dogs; Dogs down gives an empty list", async () => {
    const t = await createTestApp();
    const r = await crear(t, "resc@example.com", "RESCATISTA");
    t.dogs.perros.set(r.idUsuario, [{ idPerro: "p1", nombre: "Toby", fechaNacimiento: "2024-01-01", tamano: "mediano", sexo: "macho", estado: "disponible", fotoPrincipal: null, fechaPublicacion: "2026-01-01T00:00:00.000Z" }]);

    const visitante = await json(await t.call("GET", `/users/${r.idUsuario}`, undefined, null));
    assert.equal("telefono" in visitante, false);
    assert.equal("correo" in visitante, false);
    assert.equal(visitante.verificado, true);
    assert.equal(visitante.perros[0].nombre, "Toby");
    assert.equal("contrasenaHash" in visitante, false);

    const conSesion = await json(await t.call("GET", `/users/${r.idUsuario}`, undefined, { ...ADMIN, rol: "MIEMBRO" }));
    assert.equal(conSesion.telefono, "0991234567");
    assert.equal(conSesion.correo, "resc@example.com");
    assert.equal("eliminado" in conSesion, false);

    t.dogs.caido = true;
    const sinDogs = await t.call("GET", `/users/${r.idUsuario}`, undefined, null);
    assert.equal(sinDogs.status, 200);
    assert.deepEqual((await json(sinDogs)).perros, []);
  });

  test("a deleted or unknown account is the same 404, except for the administrator (RN-16, RNF-07)", async () => {
    const t = await createTestApp();
    const u = await crear(t, "ana@example.com", "MIEMBRO");
    await t.call("DELETE", `/users/${u.idUsuario}`);
    const eliminado = await t.call("GET", `/users/${u.idUsuario}`, undefined, null);
    const inexistente = await t.call("GET", "/users/00000000-0000-4000-8000-000000000000", undefined, null);
    assert.equal(eliminado.status, 404);
    assert.deepEqual(await json(eliminado), await json(inexistente));
    assert.equal((await t.call("GET", `/users/${u.idUsuario}`, undefined, { ...ADMIN, rol: "MIEMBRO" })).status, 404);
    const admin = await json(await t.call("GET", `/users/${u.idUsuario}`));
    assert.equal(admin.eliminado, true);
    assert.equal((await t.call("GET", "/users/123", undefined, null)).status, 404);
  });
});

describe("internal operations (adog_MS.md §3.4)", () => {
  const preparar = async () => {
    const t = await createTestApp();
    const handler = crearInternal({ db: t.db, sessions: t.sessions, tokens: t.tokens, webBase: "https://web.test" });
    const llamar = (op: string, args: unknown) => handler({ op, args, caller: "requests", requestId: "r" });
    return { t, llamar };
  };
  const ARGS_REFUGIO = {
    idSolicitud: "11111111-1111-4111-8111-111111111111",
    correo: "refugio@example.com",
    refugio: { nombreInstitucion: "Huellitas", ubicacion: "Quito", telefono: "0987654321", paginaWeb: "https://huellitas.ec" },
  };

  test("obtenerPublicadores returns the batch with verification and contact only when asked; unknown ids are absent", async () => {
    const { t, llamar } = await preparar();
    const r = await crear(t, "resc@example.com", "RESCATISTA");
    const m = await crear(t, "ana@example.com", "MIEMBRO");
    await t.call("DELETE", `/users/${m.idUsuario}`);
    const ids = [r.idUsuario, m.idUsuario, "00000000-0000-4000-8000-000000000000"];

    const sin: any = await llamar("obtenerPublicadores", { ids });
    assert.equal(sin.ok, true);
    assert.equal(sin.data.publicadores.length, 2);
    const rescatista = sin.data.publicadores.find((p: any) => p.idUsuario === r.idUsuario);
    assert.deepEqual([rescatista.tipoCuenta, rescatista.verificado, rescatista.eliminado, rescatista.contacto], ["RESCATISTA", true, false, undefined]);
    assert.equal(sin.data.publicadores.find((p: any) => p.idUsuario === m.idUsuario).eliminado, true);

    const con: any = await llamar("obtenerPublicadores", { ids: [r.idUsuario], conContacto: true });
    assert.deepEqual(con.data.publicadores[0].contacto, { correo: "resc@example.com", telefono: "0991234567" });
    assert.deepEqual(((await llamar("obtenerPublicadores", { ids: [] })) as any).data.publicadores, []);
  });

  test("obtenerContactoSolicitante returns the current name and phone", async () => {
    const { t, llamar } = await preparar();
    const m = await crear(t, "ana@example.com", "MIEMBRO");
    await t.call("PUT", `/users/${m.idUsuario}`, { telefono: "0980000000" });
    const r: any = await llamar("obtenerContactoSolicitante", { ids: [m.idUsuario] });
    assert.deepEqual(r.data.solicitantes[0], { idUsuario: m.idUsuario, nombre: "Ana Pérez", fotoPerfilUrl: null, telefono: "0980000000", correo: "ana@example.com", eliminado: false });
  });

  test("existeCuentaConCorreo counts active and deleted accounts, ignoring case", async () => {
    const { t, llamar } = await preparar();
    const m = await crear(t, "ana@example.com", "MIEMBRO");
    await t.call("DELETE", `/users/${m.idUsuario}`);
    assert.deepEqual(await llamar("existeCuentaConCorreo", { correo: "ANA@example.com" }), { ok: true, data: { existe: true } });
    assert.deepEqual(await llamar("existeCuentaConCorreo", { correo: "otra@example.com" }), { ok: true, data: { existe: false } });
    assert.equal(((await llamar("existeCuentaConCorreo", { correo: "no-es-correo" })) as any).error.codigo, "VALIDACION");
  });

  test("crearCuentaRefugio creates the confirmed account without password and sends the link (flow F2)", async () => {
    const { t, llamar } = await preparar();
    const r: any = await llamar("crearCuentaRefugio", ARGS_REFUGIO);
    assert.equal(r.ok, true);
    assert.equal(r.data.creada, true);
    const [cuenta] = await t.db.select().from(usuario).where(eq(usuario.idUsuario, r.data.idUsuario));
    assert.deepEqual([cuenta.correoConfirmado, cuenta.contrasenaHash], [true, null]);
    const admin = await json(await t.call("GET", `/users/${r.data.idUsuario}`));
    assert.equal(admin.rol, "REFUGIO");
    assert.equal(admin.perfil.idRefugio, r.data.idRefugio);
    assert.equal(admin.perfil.paginaWeb, "https://huellitas.ec");
    assert.equal(t.requests.consultas, 0); // does not ask Requests: the request is the origin

    // The events are in the outbox of the same transaction; the Internal handler publishes them afterwards.
    const pendientes = await t.db.query.outbox.findMany();
    assert.deepEqual(pendientes.map((e) => (e.datos as any).plantilla).sort(), ["definirContrasena", "verificacionAprobada"]);
    const enlace = pendientes.map((e) => (e.datos as any).datos?.enlace).find(Boolean) as string;
    assert.match(enlace, /\/definir-contrasena\?token=/);
    const token = new URL(enlace).searchParams.get("token")!;
    assert.equal((await t.call("POST", "/password/define", { token, contrasena: "Clave-Segura-1" }, null)).status, 204);
    assert.equal((await t.call("POST", "/login", { correo: "refugio@example.com", contrasena: "Clave-Segura-1" }, null)).status, 200);
  });

  test("crearCuentaRefugio is idempotent by request id: it returns the same account and sends nothing again", async () => {
    const { t, llamar } = await preparar();
    const a: any = await llamar("crearCuentaRefugio", ARGS_REFUGIO);
    const b: any = await llamar("crearCuentaRefugio", ARGS_REFUGIO);
    assert.deepEqual([b.data.idUsuario, b.data.idRefugio, b.data.creada], [a.data.idUsuario, a.data.idRefugio, false]);
    assert.equal((await t.db.query.outbox.findMany()).length, 2);
    assert.equal((await t.db.select().from(cuentaPorSolicitud)).length, 1);
    assert.equal((await t.db.select().from(usuario)).length, 1);
  });

  test("crearCuentaRefugio answers CONFLICTO if the email already belongs to an account, and leaves nothing", async () => {
    const { t, llamar } = await preparar();
    await crear(t, "refugio@example.com", "MIEMBRO");
    const r: any = await llamar("crearCuentaRefugio", ARGS_REFUGIO);
    assert.equal(r.ok, false);
    assert.equal(r.error.codigo, "CONFLICTO");
    assert.equal((await t.db.select().from(cuentaPorSolicitud)).length, 0);
    const invalido: any = await llamar("crearCuentaRefugio", { ...ARGS_REFUGIO, refugio: { ...ARGS_REFUGIO.refugio, telefono: "1" } });
    assert.equal(invalido.error.codigo, "VALIDACION");
  });
});

describe("events consumer (RescatistaAprobado, CorreoSolicitado)", () => {
  const sqs = (tipo: string, datos: unknown, idEvento: string = crypto.randomUUID(), fecha = new Date().toISOString()) => ({
    Records: [{ messageId: idEvento, body: JSON.stringify({ idEvento, tipo, fecha, datos }) }],
  }) as never;
  const preparar = async () => {
    const t = await createTestApp();
    const enviados: any[] = [];
    const vistos = new Set<string>();
    const correo: ServicioCorreo = { enviar: async (s) => void enviados.push(s) };
    const eventos: Idempotencia = { yaProcesado: async (id) => vistos.has(id), marcarProcesado: async (id) => void vistos.add(id) };
    const consumir = crearConsumidor({ db: t.db, sessions: t.sessions, correo, eventos });
    return { t, enviados, consumir };
  };

  test("RescatistaAprobado changes MIEMBRO to RESCATISTA and the live sessions, without a new login; repeating it changes nothing", async () => {
    const { t, consumir } = await preparar();
    const m = await crear(t, "ana@example.com", "MIEMBRO");
    const sesion = await crearSesion(t.sessions, identidadDe(m));
    const evento = { idSolicitud: "22222222-2222-4222-8222-222222222222", idUsuario: m.idUsuario };

    assert.deepEqual(await consumir(sqs("RescatistaAprobado", evento)), { batchItemFailures: [] });
    assert.equal((await resolverSesion(t.sessions, sesion))?.rol, "RESCATISTA");
    assert.equal((await json(await t.call("GET", `/users/${m.idUsuario}`))).rol, "RESCATISTA");
    const [fila] = await t.db.select().from(usuarioRol).where(eq(usuarioRol.idUsuario, m.idUsuario));
    assert.equal(fila.idRol, 2);

    assert.deepEqual(await consumir(sqs("RescatistaAprobado", evento)), { batchItemFailures: [] });
    assert.equal((await t.db.select().from(usuarioRol).where(eq(usuarioRol.idUsuario, m.idUsuario))).length, 1);
  });

  test("the role only changes through approval, and only from MIEMBRO (administrators and shelters are not touched)", async () => {
    const { t, consumir } = await preparar();
    const admin = await crear(t, "adm@example.com", "ADMINISTRADOR");
    const ref = await crear(t, "ref@example.com", "REFUGIO");
    for (const u of [admin, ref]) {
      await consumir(sqs("RescatistaAprobado", { idSolicitud: crypto.randomUUID(), idUsuario: u.idUsuario }));
      assert.equal((await json(await t.call("GET", `/users/${u.idUsuario}`))).rol, u.rol);
    }
    // Unknown account: no error, no retry loop.
    assert.deepEqual(await consumir(sqs("RescatistaAprobado", { idSolicitud: crypto.randomUUID(), idUsuario: crypto.randomUUID() })), { batchItemFailures: [] });
    // No other path changes the role: neither the profile edit nor the administration.
    const m = await crear(t, "ana@example.com", "MIEMBRO");
    assert.equal((await t.call("PUT", `/users/${m.idUsuario}`, { rol: "RESCATISTA" })).status, 400);
    assert.equal((await t.call("PUT", "/me", { rol: "RESCATISTA" }, identidadDe(m))).status, 400);
  });

  test("CorreoSolicitado sends the email with the template and data, once per event", async () => {
    const { enviados, consumir } = await preparar();
    const idEvento = crypto.randomUUID();
    const datos = { plantilla: "confirmarCorreo", para: "ana@example.com", datos: { nombre: "Ana", enlace: "https://web.test/confirmar-correo?token=abc" } };
    await consumir(sqs("CorreoSolicitado", datos, idEvento));
    await consumir(sqs("CorreoSolicitado", datos, idEvento));
    assert.equal(enviados.length, 1);
    assert.deepEqual(enviados[0], datos);
  });

  test("a failing send goes back to the queue (batchItemFailures)", async () => {
    const t = await createTestApp();
    const consumir = crearConsumidor({
      db: t.db,
      sessions: t.sessions,
      correo: { enviar: async () => { throw new Error("SES down"); } },
      eventos: { yaProcesado: async () => false, marcarProcesado: async () => undefined },
    });
    const id = crypto.randomUUID();
    const r = await consumir(sqs("CorreoSolicitado", { plantilla: "confirmarCorreo", para: "a@example.com", datos: { enlace: "https://x" } }, id));
    assert.deepEqual(r.batchItemFailures, [{ itemIdentifier: id }]);
  });
});
