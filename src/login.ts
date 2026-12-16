/**
 * Inicio y cierre de sesión (RF-07, RF-34) y consulta de la propia cuenta.
 * Los mensajes de inicio de sesión no revelan si un correo está registrado (RN-03).
 */
import { type Identidad, noAutenticado, parsear, correoSchema } from "@adogtame/shared";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "./db/client.js";
import { persona, refugio, rol, usuario, usuarioRol } from "./db/schema.js";
import { hashPassword, verifyPassword } from "./lib/password.js";
import { type SessionStore, cerrarSesion, cerrarTodasLasSesiones, crearSesion } from "./sessions.js";

export const loginSchema = z.object({ correo: correoSchema, contrasena: z.string().min(1).max(200) }).strict();
export const logoutSchema = z.object({ todas: z.boolean().optional() }).strict();

const CREDENCIALES_INVALIDAS = "Usuario o contraseña incorrectos.";
const credencialesInvalidas = () => noAutenticado(CREDENCIALES_INVALIDAS);

// Hash falso para gastar el mismo tiempo cuando el correo no existe y no delatarlo por la demora.
let hashFalso: Promise<string> | undefined;

interface CuentaLogin {
  idUsuario: string;
  contrasenaHash: string | null;
  correoConfirmado: boolean;
  eliminado: boolean;
  rol: Identidad["rol"];
  idPersona: string | null;
  idRefugio: string | null;
}

const buscarCuenta = async (db: Db, correo: string): Promise<CuentaLogin | undefined> => {
  const [fila] = await db
    .select({
      idUsuario: usuario.idUsuario,
      contrasenaHash: usuario.contrasenaHash,
      correoConfirmado: usuario.correoConfirmado,
      eliminado: usuario.eliminado,
      rol: rol.codigo,
      idPersona: persona.idPersona,
      idRefugio: refugio.idRefugio,
    })
    .from(usuario)
    .innerJoin(usuarioRol, eq(usuarioRol.idUsuario, usuario.idUsuario))
    .innerJoin(rol, eq(rol.idRol, usuarioRol.idRol))
    .leftJoin(persona, eq(persona.idUsuario, usuario.idUsuario))
    .leftJoin(refugio, eq(refugio.idUsuario, usuario.idUsuario))
    .where(sql`lower(${usuario.correo}) = ${correo.toLowerCase()}`);
  return fila as CuentaLogin | undefined;
};

/**
 * Valida credenciales, correo confirmado y cuenta no eliminada, y abre la sesión.
 * Devuelve el token (para la cookie) y la identidad.
 */
export const iniciarSesion = async (
  db: Db,
  store: SessionStore,
  datos: z.infer<typeof loginSchema>,
): Promise<{ token: string; identidad: Identidad }> => {
  const cuenta = await buscarCuenta(db, datos.correo);
  if (!cuenta || !cuenta.contrasenaHash) {
    await verifyPassword(datos.contrasena, await (hashFalso ??= hashPassword("contrasena-falsa")));
    throw credencialesInvalidas();
  }
  const coincide = await verifyPassword(datos.contrasena, cuenta.contrasenaHash);
  if (!coincide || cuenta.eliminado) throw credencialesInvalidas();
  // Solo se avisa con la contraseña correcta: no revela nada a quien no la conoce.
  if (!cuenta.correoConfirmado) throw noAutenticado("Debes confirmar tu correo antes de iniciar sesión.");
  const identidad: Identidad = {
    idUsuario: cuenta.idUsuario,
    rol: cuenta.rol,
    idPersona: cuenta.idPersona,
    idRefugio: cuenta.idRefugio,
  };
  return { token: await crearSesion(store, identidad), identidad };
};

/** Cierra la sesión actual o todas las del usuario (RF-34). */
export const cerrarSesionDe = async (
  store: SessionStore,
  identidad: Identidad,
  token: string | undefined,
  datos: z.infer<typeof logoutSchema>,
) => {
  if (datos.todas) await cerrarTodasLasSesiones(store, identidad.idUsuario);
  else if (token) await cerrarSesion(store, token);
};

export const leerLogin = (cuerpo: unknown) => parsear(loginSchema, cuerpo);
export const leerLogout = (cuerpo: unknown) => parsear(logoutSchema, cuerpo ?? {});
