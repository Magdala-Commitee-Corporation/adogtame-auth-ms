/**
 * The only role change in the system: MIEMBRO -> RESCATISTA when a verification is approved
 * (manejo_roles.md §6, flow F3). Idempotent by account: repeating the event changes nothing more.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "./db/client.js";
import { persona, usuario, usuarioRol } from "./db/schema.js";
import { type SessionStore, actualizarRolDeSesiones } from "./sessions.js";

const ID_MIEMBRO = 1;
const ID_RESCATISTA = 2;

export type ResultadoRol = "cambiado" | "ya-era-rescatista" | "cuenta-inexistente" | "rol-no-permitido";

/** Applies `RescatistaAprobado`: updates the role and, without a new login, the live sessions of the user. */
export const aplicarRescatistaAprobado = async (db: Db, sessions: SessionStore, idUsuario: string): Promise<ResultadoRol> => {
  const [fila] = await db
    .select({ idRol: usuarioRol.idRol, idPersona: persona.idPersona })
    .from(usuario)
    .innerJoin(usuarioRol, eq(usuarioRol.idUsuario, usuario.idUsuario))
    .leftJoin(persona, eq(persona.idUsuario, usuario.idUsuario))
    .where(eq(usuario.idUsuario, idUsuario));
  if (!fila) return "cuenta-inexistente";
  if (fila.idRol !== ID_MIEMBRO && fila.idRol !== ID_RESCATISTA) return "rol-no-permitido";
  if (fila.idRol === ID_MIEMBRO) {
    await db
      .update(usuarioRol)
      .set({ idRol: ID_RESCATISTA, fechaAsignacion: new Date() })
      .where(and(eq(usuarioRol.idUsuario, idUsuario), eq(usuarioRol.idRol, ID_MIEMBRO)));
  }
  // Also when it already was RESCATISTA: a previous attempt may have changed the role and failed before the sessions.
  await actualizarRolDeSesiones(sessions, idUsuario, { rol: "RESCATISTA", idPersona: fila.idPersona, idRefugio: null });
  return fila.idRol === ID_MIEMBRO ? "cambiado" : "ya-era-rescatista";
};
