/**
 * Pruebas de contrato Auth <-> Dogs y Auth <-> Requests (ADO-27). Los dos lados se validan contra los esquemas
 * de zod de `@adogtame/shared/contracts`:
 * - Auth como **servidor**: lo que responde cada operación interna se parsea con el esquema de resultado, y los
 *   argumentos inválidos se rechazan con `VALIDACION`.
 * - Auth como **llamante**: lo que envía cumple el esquema de argumentos y maneja las respuestas y errores
 *   documentados del otro servicio (perfil sin perros si Dogs falla; 503 si Requests falla).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ApiError } from "@adogtame/shared";
import { contratos } from "@adogtame/shared/contracts";
import { type RespuestaInterna, type SolicitudInterna, crearClienteInterno } from "@adogtame/shared/internal";
import { crearListadorDogs, crearVerificadorRequests } from "../src/contexto.js";
import { crearInternal } from "../src/internal.js";
import { perfilPublico } from "../src/publico.js";
import { crearSesion } from "../src/sessions.js";
import { createTestApp, persona } from "./helpers.js";

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const FECHA = "2026-01-01T00:00:00.000Z";

type Contrato = { args: { safeParse: (v: unknown) => { success: boolean } }; resultado: { safeParse: (v: unknown) => { success: boolean; error?: unknown } } };
const op = (servicio: "auth" | "dogs" | "requests", nombre: string) => (contratos[servicio] as unknown as Record<string, Contrato>)[nombre];
const cumple = (servicio: "auth" | "dogs" | "requests", nombre: string, tipo: "args" | "resultado", valor: unknown) => {
  const r = op(servicio, nombre)[tipo].safeParse(valor);
  assert.ok(r.success, `${servicio}.${nombre}.${tipo} no cumple el contrato: ${JSON.stringify((r as { error?: unknown }).error)}`);
};

describe("contrato: Auth como servidor (lo que consumen Dogs, Requests y el autorizador)", () => {
  const preparar = async () => {
    const t = await createTestApp();
    const handler = crearInternal({ db: t.db, sessions: t.sessions, tokens: t.tokens, webBase: "https://web.test" });
    const llamar = async (nombre: string, args: unknown, caller: SolicitudInterna["caller"] = "dogs") => {
      cumple("auth", nombre, "args", args);
      return handler({ op: nombre, args, caller, requestId: "r" });
    };
    const crear = async (correo: string, rol: string) =>
      (await (await t.call("POST", "/users", rol === "REFUGIO" ? { correo, rol, nombreInstitucion: "Huellitas", ubicacion: "Quito", telefono: "0987654321" } : { correo, rol, ...persona() })).json()) as Record<string, any>;
    return { t, llamar, crear, handler };
  };

  test("obtenerPublicadores y obtenerContactoSolicitante devuelven lo que dicen sus esquemas", async () => {
    const { llamar, crear } = await preparar();
    const r = await crear("resc@example.com", "RESCATISTA");
    const s = await crear("huellitas@example.com", "REFUGIO");
    for (const conContacto of [false, true]) {
      const res = (await llamar("obtenerPublicadores", { ids: [r.idUsuario, s.idUsuario, ID(99)], conContacto })) as Extract<RespuestaInterna, { ok: true }>;
      assert.equal(res.ok, true);
      cumple("auth", "obtenerPublicadores", "resultado", res.data);
      assert.equal((res.data as any).publicadores.length, 2, "los ids desconocidos no aparecen");
    }
    const sol = (await llamar("obtenerContactoSolicitante", { ids: [r.idUsuario] }, "requests")) as Extract<RespuestaInterna, { ok: true }>;
    cumple("auth", "obtenerContactoSolicitante", "resultado", sol.data);
  });

  test("existeCuentaConCorreo, validarSesion y crearCuentaRefugio cumplen su contrato", async () => {
    const { t, llamar } = await preparar();
    const existe = (await llamar("existeCuentaConCorreo", { correo: "nadie@example.com" }, "requests")) as any;
    cumple("auth", "existeCuentaConCorreo", "resultado", existe.data);
    const identidad = { idUsuario: ID(1), rol: "MIEMBRO" as const, idPersona: ID(2), idRefugio: null };
    const token = await crearSesion(t.sessions, identidad);
    for (const t2 of [token, "inexistente"]) {
      const v = (await llamar("validarSesion", { token: t2 }, "authorizer")) as any;
      cumple("auth", "validarSesion", "resultado", v.data);
    }
    const refugio = (await llamar(
      "crearCuentaRefugio",
      { idSolicitud: ID(7), correo: "refugio@example.com", refugio: { nombreInstitucion: "Huellitas", ubicacion: "Quito", telefono: "0987654321" } },
      "requests",
    )) as any;
    assert.equal(refugio.ok, true, JSON.stringify(refugio));
    cumple("auth", "crearCuentaRefugio", "resultado", refugio.data);
  });

  test("argumentos fuera del contrato se rechazan con VALIDACION y un llamante desconocido con SIN_PERMISO", async () => {
    const { handler } = await preparar();
    for (const [nombre, args] of [
      ["obtenerPublicadores", { ids: ["no-uuid"] }],
      ["obtenerPublicadores", { ids: Array.from({ length: 101 }, (_, i) => ID(i + 1)) }],
      ["existeCuentaConCorreo", { correo: "no-es-correo" }],
      ["crearCuentaRefugio", { idSolicitud: "x" }],
    ] as const) {
      const r = (await handler({ op: nombre, args, caller: "dogs", requestId: "r" })) as any;
      assert.equal(r.ok, false);
      assert.equal(r.error.codigo, "VALIDACION", nombre);
    }
    const desconocido = (await handler({ op: "validarSesion", args: { token: "t" }, caller: "web" as never, requestId: "r" })) as any;
    assert.equal(desconocido.error.codigo, "SIN_PERMISO");
  });
});

describe("contrato: Auth como llamante de Dogs (perfil público)", () => {
  /** Dogs simulado: valida los argumentos contra el contrato y responde con datos que cumplen el esquema de resultado. */
  const clienteDogs = (responder: (args: any) => RespuestaInterna) => {
    const recibidos: SolicitudInterna[] = [];
    const cliente = crearClienteInterno("dogs", {
      llamante: "auth",
      funcion: () => "dogs-internal",
      invocar: async (_f, carga) => {
        recibidos.push(carga);
        cumple("dogs", carga.op, "args", carga.args);
        return responder(carga.args);
      },
    });
    return { cliente, recibidos };
  };
  const tarjeta = (extra: Record<string, unknown> = {}) => ({
    idPerro: ID(10),
    nombre: "Rex",
    estado: "disponible",
    idPublicador: ID(1),
    publicadorEliminado: false,
    fotoPrincipal: "perros/x/1.jpg",
    fechaPublicacion: FECHA,
    fechaNacimiento: "2022-03-10",
    tamano: "mediano",
    sexo: "macho",
    ...extra,
  });

  test("envía idPublicador y limite válidos y expone las tarjetas con los campos que usa la web", async () => {
    const { cliente, recibidos } = clienteDogs(() => ({ ok: true, data: { perros: [tarjeta(), tarjeta({ idPerro: ID(11), estado: "adoptado", fotoPrincipal: null })] } }));
    cumple("dogs", "listarPerrosDePublicador", "resultado", { perros: [tarjeta()] });
    const perros = await crearListadorDogs(cliente).listarPerrosDePublicador(ID(1), "req-1");
    assert.equal(recibidos[0].op, "listarPerrosDePublicador");
    assert.equal(recibidos[0].caller, "auth");
    assert.equal(recibidos[0].requestId, "req-1");
    assert.deepEqual(Object.keys(perros[0]).sort(), ["estado", "fechaNacimiento", "fechaPublicacion", "fotoPrincipal", "idPerro", "nombre", "sexo", "tamano"]);
    assert.equal(perros[1].estado, "adoptado");
  });

  test("si Dogs falla o responde un error, el perfil público se entrega sin perros", async () => {
    const t = await createTestApp();
    const res = await t.call("POST", "/users", { correo: "resc@example.com", rol: "RESCATISTA", ...persona() });
    const { idUsuario } = (await res.json()) as { idUsuario: string };
    for (const respuesta of [
      { ok: false, error: { codigo: "ERROR_INTERNO", mensaje: "x" } },
      { ok: false, error: { codigo: "NO_ENCONTRADO", mensaje: "x" } },
    ] as RespuestaInterna[]) {
      const { cliente } = clienteDogs(() => respuesta);
      const perfil = await perfilPublico(t.db, crearListadorDogs(cliente), idUsuario, null);
      assert.deepEqual(perfil.perros, []);
      assert.equal(perfil.verificado, true);
    }
    const roto = crearClienteInterno("dogs", { llamante: "auth", funcion: () => "f", invocar: async () => { throw new Error("Lambda caída"); } });
    assert.deepEqual((await perfilPublico(t.db, crearListadorDogs(roto), idUsuario, null)).perros, []);
  });
});

describe("contrato: Auth como llamante de Requests (correo reservado)", () => {
  const clienteRequests = (responder: () => RespuestaInterna | Promise<RespuestaInterna>) =>
    crearClienteInterno("requests", {
      llamante: "auth",
      funcion: () => "requests-internal",
      invocar: async (_f, carga) => {
        cumple("requests", carga.op, "args", carga.args);
        return responder();
      },
    });

  test("pregunta con un correo válido y entiende { existe }", async () => {
    cumple("requests", "existeSolicitudRefugioPendiente", "resultado", { existe: true });
    const v = crearVerificadorRequests(clienteRequests(() => ({ ok: true, data: { existe: true } })));
    assert.equal(await v.existeSolicitudRefugioPendiente("ana@example.com"), true);
    const no = crearVerificadorRequests(clienteRequests(() => ({ ok: true, data: { existe: false } })));
    assert.equal(await no.existeSolicitudRefugioPendiente("ana@example.com"), false);
  });

  test("cualquier fallo de Requests (error interno, de negocio o caída) es 503 DEPENDENCIA_NO_DISPONIBLE", async () => {
    for (const respuesta of [
      () => ({ ok: false, error: { codigo: "ERROR_INTERNO", mensaje: "x" } }) as RespuestaInterna,
      () => ({ ok: false, error: { codigo: "NO_ENCONTRADO", mensaje: "x" } }) as RespuestaInterna,
      () => {
        throw new Error("timeout");
      },
    ]) {
      const v = crearVerificadorRequests(clienteRequests(respuesta));
      await assert.rejects(v.existeSolicitudRefugioPendiente("ana@example.com"), (e: ApiError) => e.status === 503 && e.codigo === "DEPENDENCIA_NO_DISPONIBLE");
    }
  });
});
