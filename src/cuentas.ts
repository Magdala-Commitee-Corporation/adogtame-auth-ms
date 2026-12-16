/**
 * Account flows (adog_MS.md §3.3, flows F1, F2): registration, email links, passwords, own email,
 * accounts created by an administrator and the shelter account created by `Requests`.
 *
 * Email links: the token goes to DynamoDB (`tokens.ts`) and the `CorreoSolicitado` event to the outbox
 * in the same PostgreSQL transaction as the account change; the Events consumer sends the email.
 * If the transaction fails the unused token is discarded (it would expire anyway).
 */
import { randomUUID } from "node:crypto";
import { type Identidad, conflicto, dependenciaNoDisponible, esViolacionUnica, validacion } from "@adogtame/shared";
import { construirEnlace } from "@adogtame/shared/email";
import { eq, sql } from "drizzle-orm";
import type { Contexto } from "./contexto.js";
import type { Db } from "./db/client.js";
import { cuentaPorSolicitud, persona, refugio, usuario } from "./db/schema.js";
import { enqueue, type Tx } from "./lib/outbox.js";
import { hashPassword, verifyPassword } from "./lib/password.js";
import { cerrarTodasLasSesiones, claveSesion } from "./sessions.js";
import { type TipoEnlace, consumirEnlace, descartarEnlace, emitirEnlace, enlaceInvalido } from "./tokens.js";
import {
  type CrearUsuario,
  correoEnUso,
  datosRefugioInterno,
  existeCorreo,
  insertarCuenta,
  obtenerUsuario,
} from "./users.js";

type PlantillaConEnlace = Extract<TipoEnlace, "confirmarCorreo" | "restablecerContrasena" | "definirContrasena" | "confirmarCambioCorreo">;

/** Writes the `CorreoSolicitado` event of an email link inside the transaction of the change. */
const encolarEnlace = (tx: Tx, ctx: Contexto, plantilla: PlantillaConEnlace, para: string, nombre: string, token: string) =>
  enqueue(tx, "CorreoSolicitado", { plantilla, para, datos: { nombre, enlace: construirEnlace(ctx.webBase, plantilla, token) } });

// ---------- Helpers ----------

interface CuentaCredenciales {
  idUsuario: string;
  correo: string;
  contrasenaHash: string | null;
  correoConfirmado: boolean;
  eliminado: boolean;
  nombre: string;
}

const buscarCuenta = async (db: Db, donde: ReturnType<typeof eq> | ReturnType<typeof sql>): Promise<CuentaCredenciales | undefined> => {
  const [fila] = await db
    .select({
      idUsuario: usuario.idUsuario,
      correo: usuario.correo,
      contrasenaHash: usuario.contrasenaHash,
      correoConfirmado: usuario.correoConfirmado,
      eliminado: usuario.eliminado,
      nombrePersona: persona.nombre,
      nombreRefugio: refugio.nombreInstitucion,
    })
    .from(usuario)
    .leftJoin(persona, eq(persona.idUsuario, usuario.idUsuario))
    .leftJoin(refugio, eq(refugio.idUsuario, usuario.idUsuario))
    .where(donde);
  if (!fila) return undefined;
  const { nombrePersona, nombreRefugio, ...resto } = fila;
  return { ...resto, nombre: nombrePersona ?? nombreRefugio ?? "" };
};

const porCorreo = (db: Db, correo: string) => buscarCuenta(db, sql`lower(${usuario.correo}) = ${correo.toLowerCase()}`);
const porId = (db: Db, idUsuario: string) => buscarCuenta(db, eq(usuario.idUsuario, idUsuario));

/**
 * The email must not belong to any account, active or deleted (RN-01, RN-07), nor to a pending shelter
 * request (asks `Requests`). Without `Requests` (not deployed, timeout, error) it answers 503: it is
 * better to refuse than to risk a duplicate of a reserved email.
 */
export const verificarCorreoDisponible = async (ctx: Contexto, correo: string, excepto?: string) => {
  if (await existeCorreo(ctx.db, correo, excepto)) throw correoEnUso();
  if (!ctx.requests) throw dependenciaNoDisponible(503, "No pudimos comprobar el correo. Inténtalo de nuevo en unos minutos.");
  if (await ctx.requests.existeSolicitudRefugioPendiente(correo, ctx.requestId)) throw correoEnUso();
};

const contrasenaActualIncorrecta = () =>
  validacion("Revisa los datos ingresados.", [{ campo: "contrasenaActual", mensaje: "La contraseña actual no es correcta." }]);

const exigirContrasenaActual = async (ctx: Contexto, idUsuario: string, contrasena: string): Promise<CuentaCredenciales> => {
  const cuenta = await porId(ctx.db, idUsuario);
  if (!cuenta || cuenta.eliminado || !cuenta.contrasenaHash) throw contrasenaActualIncorrecta();
  if (!(await verifyPassword(contrasena, cuenta.contrasenaHash))) throw contrasenaActualIncorrecta();
  return cuenta;
};

/** Runs the transaction; if it fails the unused token is discarded and a unique-email violation becomes 409. */
const conTokenDescartable = async <T>(ctx: Contexto, token: string, trabajo: () => Promise<T>): Promise<T> => {
  try {
    return await trabajo();
  } catch (error) {
    await descartarEnlace(ctx.tokens, token);
    if (esViolacionUnica(error)) throw correoEnUso();
    throw error;
  }
};

// ---------- Registration (RF-05, flow F1) ----------

/** Creates a MIEMBRO with its person profile and sends the confirmation link (24 h). */
export const registrar = async (
  ctx: Contexto,
  datos: { nombre: string; correo: string; contrasena: string; telefono: string; fechaNacimiento: string; descripcion?: string | null },
) => {
  await verificarCorreoDisponible(ctx, datos.correo);
  const idUsuario = randomUUID();
  const contrasenaHash = await hashPassword(datos.contrasena);
  const token = await emitirEnlace(ctx.tokens, { idUsuario, tipo: "confirmarCorreo" });
  const { contrasena: _omitida, correo, ...perfil } = datos;
  await conTokenDescartable(ctx, token, () =>
    ctx.db.transaction(async (tx) => {
      await insertarCuenta(tx, { idUsuario, correo, rol: "MIEMBRO", persona: perfil as never, contrasenaHash });
      await encolarEnlace(tx, ctx, "confirmarCorreo", correo, datos.nombre, token);
    }),
  );
  return { idUsuario };
};

/** Confirms the email with the link (one use, 24 h). */
export const confirmarCorreo = async (ctx: Contexto, token: string) => {
  const enlace = await consumirEnlace(ctx.tokens, token, "confirmarCorreo");
  await ctx.db.update(usuario).set({ correoConfirmado: true }).where(eq(usuario.idUsuario, enlace.idUsuario));
};

/**
 * Sends the confirmation link again (the first email may not have arrived, flow F1). Same answer whether
 * the account exists, is already confirmed or not.
 */
export const reenviarConfirmacion = async (ctx: Contexto, correo: string) => {
  const cuenta = await porCorreo(ctx.db, correo);
  if (!cuenta || cuenta.eliminado || cuenta.correoConfirmado) return;
  const tipo: PlantillaConEnlace = cuenta.contrasenaHash ? "confirmarCorreo" : "definirContrasena";
  const token = await emitirEnlace(ctx.tokens, { idUsuario: cuenta.idUsuario, tipo });
  await conTokenDescartable(ctx, token, () =>
    ctx.db.transaction((tx) => encolarEnlace(tx, ctx, tipo, cuenta.correo, cuenta.nombre, token)),
  );
};

// ---------- Passwords (RF-08, RF-10, RF-25) ----------

/** Always the same outcome, whether the email exists or not (RN-03). Link valid for 10 min. */
export const olvidoContrasena = async (ctx: Contexto, correo: string) => {
  const cuenta = await porCorreo(ctx.db, correo);
  if (!cuenta || cuenta.eliminado) return;
  const token = await emitirEnlace(ctx.tokens, { idUsuario: cuenta.idUsuario, tipo: "restablecerContrasena" });
  await conTokenDescartable(ctx, token, () =>
    ctx.db.transaction((tx) => encolarEnlace(tx, ctx, "restablecerContrasena", cuenta.correo, cuenta.nombre, token)),
  );
};

const fijarContrasena = async (ctx: Contexto, tipo: "restablecerContrasena" | "definirContrasena", token: string, contrasena: string) => {
  const enlace = await consumirEnlace(ctx.tokens, token, tipo);
  const cuenta = await porId(ctx.db, enlace.idUsuario);
  if (!cuenta || cuenta.eliminado) throw enlaceInvalido();
  // The link was delivered to the account's email, so using it also confirms the email (RN-13).
  await ctx.db
    .update(usuario)
    .set({ contrasenaHash: await hashPassword(contrasena), correoConfirmado: true })
    .where(eq(usuario.idUsuario, enlace.idUsuario));
  return enlace.idUsuario;
};

/** Defines the password with the recovery link and closes every session of the account (RN-54). */
export const restablecerContrasena = async (ctx: Contexto, token: string, contrasena: string) => {
  const idUsuario = await fijarContrasena(ctx, "restablecerContrasena", token, contrasena);
  await cerrarTodasLasSesiones(ctx.sessions, idUsuario);
};

/** Defines the password of an account created by approval or by an administrator; the link also confirms the email (RN-13). */
export const definirContrasena = async (ctx: Contexto, token: string, contrasena: string) => {
  await fijarContrasena(ctx, "definirContrasena", token, contrasena);
};

/** Changes the own password (needs the current one) and closes the other sessions, keeping this one (RN-54). */
export const cambiarContrasena = async (
  ctx: Contexto,
  identidad: Identidad,
  tokenActual: string | undefined,
  contrasenaActual: string,
  contrasenaNueva: string,
) => {
  await exigirContrasenaActual(ctx, identidad.idUsuario, contrasenaActual);
  await ctx.db
    .update(usuario)
    .set({ contrasenaHash: await hashPassword(contrasenaNueva) })
    .where(eq(usuario.idUsuario, identidad.idUsuario));
  await cerrarTodasLasSesiones(ctx.sessions, identidad.idUsuario, tokenActual ? claveSesion(tokenActual) : undefined);
};

// ---------- Own email (RF-31) ----------

/** Asks for the change: checks the password and uniqueness, and sends the link to the NEW email (10 min). */
export const cambiarCorreo = async (ctx: Contexto, identidad: Identidad, contrasenaActual: string, correoNuevo: string) => {
  const cuenta = await exigirContrasenaActual(ctx, identidad.idUsuario, contrasenaActual);
  if (cuenta.correo.toLowerCase() === correoNuevo) {
    throw validacion("Revisa los datos ingresados.", [{ campo: "correoNuevo", mensaje: "El correo nuevo es igual al actual." }]);
  }
  await verificarCorreoDisponible(ctx, correoNuevo);
  // A new request invalidates the previous link (RN-06). The current email stays until it is confirmed (RN-05).
  const token = await emitirEnlace(ctx.tokens, { idUsuario: cuenta.idUsuario, tipo: "confirmarCambioCorreo", correoNuevo });
  await conTokenDescartable(ctx, token, () =>
    ctx.db.transaction((tx) => encolarEnlace(tx, ctx, "confirmarCambioCorreo", correoNuevo, cuenta.nombre, token)),
  );
};

/** Confirms the change from the new email; checks the uniqueness again (RN-07). */
export const confirmarCambioCorreo = async (ctx: Contexto, token: string) => {
  const enlace = await consumirEnlace(ctx.tokens, token, "confirmarCambioCorreo");
  const cuenta = await porId(ctx.db, enlace.idUsuario);
  if (!cuenta || cuenta.eliminado || !enlace.correoNuevo) throw enlaceInvalido();
  await verificarCorreoDisponible(ctx, enlace.correoNuevo, cuenta.idUsuario);
  try {
    await ctx.db.update(usuario).set({ correo: enlace.correoNuevo, correoConfirmado: true }).where(eq(usuario.idUsuario, cuenta.idUsuario));
  } catch (error) {
    if (esViolacionUnica(error)) throw correoEnUso();
    throw error;
  }
};

// ---------- Created by an administrator (RF-26) and by approval (flow F2) ----------

/**
 * The administrator creates an account of any type. RESCATISTA and REFUGIO are verified by their role
 * (RN-38). The account has no password: the link (10 min) defines it and confirms the email (RN-13).
 */
export const crearUsuarioAdmin = async (ctx: Contexto, datos: CrearUsuario) => {
  await verificarCorreoDisponible(ctx, datos.correo);
  const idUsuario = randomUUID();
  const token = await emitirEnlace(ctx.tokens, { idUsuario, tipo: "definirContrasena" });
  const nombre = datos.persona?.nombre ?? datos.refugio?.nombreInstitucion ?? "";
  await conTokenDescartable(ctx, token, () =>
    ctx.db.transaction(async (tx) => {
      await insertarCuenta(tx, { ...datos, idUsuario });
      await encolarEnlace(tx, ctx, "definirContrasena", datos.correo, nombre, token);
    }),
  );
  return obtenerUsuario(ctx.db, idUsuario);
};

export interface ArgsCrearCuentaRefugio {
  idSolicitud: string;
  correo: string;
  refugio: unknown;
}

const buscarPorSolicitud = async (db: Db, idSolicitud: string) => {
  const [fila] = await db
    .select({ idUsuario: cuentaPorSolicitud.idUsuario, idRefugio: refugio.idRefugio })
    .from(cuentaPorSolicitud)
    .innerJoin(refugio, eq(refugio.idUsuario, cuentaPorSolicitud.idUsuario))
    .where(eq(cuentaPorSolicitud.idSolicitud, idSolicitud));
  return fila;
};

/**
 * Flow F2: creates the shelter account of an approved request in its own transaction, idempotent by the
 * request id (repeating it returns the same account with `creada: false` and sends nothing again).
 * Confirmed email, no password, role REFUGIO, shelter profile, and two events: the approval notice and the
 * link to define the password (10 min). It does NOT ask `Requests` (the request is the origin).
 * Fails with 409 `CONFLICTO` if the email already belongs to an account.
 */
export const crearCuentaRefugio = async (ctx: Contexto, args: ArgsCrearCuentaRefugio) => {
  const previa = await buscarPorSolicitud(ctx.db, args.idSolicitud);
  if (previa) return { ...previa, creada: false };

  const datosRefugio = datosRefugioInterno.safeParse(args.refugio);
  if (!datosRefugio.success) {
    throw validacion(
      "Los datos del refugio no son válidos.",
      datosRefugio.error.issues.map((i) => ({ campo: i.path.join("."), mensaje: i.message })),
    );
  }
  if (await existeCorreo(ctx.db, args.correo)) throw conflicto("El correo ya pertenece a una cuenta.");

  const idUsuario = randomUUID();
  const token = await emitirEnlace(ctx.tokens, { idUsuario, tipo: "definirContrasena" });
  const nombre = datosRefugio.data.nombreInstitucion;
  try {
    const { idRefugio } = await ctx.db.transaction(async (tx) => {
      const cuenta = await insertarCuenta(tx, { idUsuario, correo: args.correo, rol: "REFUGIO", refugio: datosRefugio.data, correoConfirmado: true });
      await tx.insert(cuentaPorSolicitud).values({ idSolicitud: args.idSolicitud, idUsuario });
      await enqueue(tx, "CorreoSolicitado", { plantilla: "verificacionAprobada", para: args.correo, datos: { nombre, tipo: "refugio" } });
      await encolarEnlace(tx, ctx, "definirContrasena", args.correo, nombre, token);
      return { idRefugio: cuenta.idRefugio! };
    });
    return { idUsuario, idRefugio, creada: true };
  } catch (error) {
    await descartarEnlace(ctx.tokens, token);
    if (!esViolacionUnica(error)) throw error;
    // Two calls for the same request at once: the other one won; or the email was taken in between.
    const ganadora = await buscarPorSolicitud(ctx.db, args.idSolicitud);
    if (ganadora) return { ...ganadora, creada: false };
    throw conflicto("El correo ya pertenece a una cuenta.");
  }
};
