import { eq, sql } from "drizzle-orm";
import { ApiError } from "@adogtame/shared";
import { hashPassword } from "../lib/password.js";
import { crearUsuario, obtenerUsuario } from "../users.js";
import type { Db } from "./client.js";
import { usuario } from "./schema.js";

/**
 * Creates an ADMINISTRADOR with a confirmed email and a password (first administrator, ADO-26).
 * Idempotent: if the email already belongs to an administrator, only the password is reset.
 * The password is never logged or returned.
 */
export const crearAdministrador = async (db: Db, correo: string, nombre: string, contrasena: string) => {
  if (contrasena.length < 12) throw new Error("ADMIN_PASSWORD debe tener al menos 12 caracteres.");
  const hash = await hashPassword(contrasena);
  const [existente] = await db.select().from(usuario).where(sql`lower(${usuario.correo}) = ${correo.toLowerCase()}`);
  if (existente) {
    const cuenta = await obtenerUsuario(db, existente.idUsuario);
    if (cuenta.rol.codigo !== "ADMINISTRADOR") throw new ApiError(409, "CORREO_EN_USO", "El correo ya pertenece a una cuenta que no es administrador.");
    await db.update(usuario).set({ contrasenaHash: hash, correoConfirmado: true }).where(eq(usuario.idUsuario, existente.idUsuario));
    return { idUsuario: existente.idUsuario, creado: false };
  }
  const creado = await crearUsuario(db, {
    correo,
    rol: "ADMINISTRADOR",
    // The profile is required by the schema; the administrator edits it after the first login.
    persona: { nombre, telefono: "0999999999", fechaNacimiento: "1990-01-01" },
  } as never);
  await db.update(usuario).set({ contrasenaHash: hash, correoConfirmado: true }).where(eq(usuario.idUsuario, creado.idUsuario));
  return { idUsuario: creado.idUsuario, creado: true };
};
