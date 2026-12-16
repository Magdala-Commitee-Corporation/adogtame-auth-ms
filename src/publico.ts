/**
 * Public side of the accounts (RF-03, RF-04): lists of verified rescuers and shelters, public profile,
 * and the batch queries that `Dogs` and `Requests` use (adog_MS.md §3.4).
 * Phone and email only go to a registered user (RN-15); a deleted account answers 404 (RN-16, RNF-07).
 */
import { type Identidad, noEncontrado } from "@adogtame/shared";
import type { CodigoRol } from "./db/schema.js";
import { and, asc, eq, ilike, inArray, or } from "drizzle-orm";
import { z } from "zod";
import type { ListadorDogs, PerroDePublicador } from "./contexto.js";
import type { Db } from "./db/client.js";
import { persona, refugio, rol, usuario, usuarioRol } from "./db/schema.js";
import { type Usuario, obtenerUsuario } from "./users.js";

const seleccionResumen = {
  idUsuario: usuario.idUsuario,
  correo: usuario.correo,
  eliminado: usuario.eliminado,
  rol: rol.codigo,
  nombrePersona: persona.nombre,
  telefonoPersona: persona.telefono,
  fotoPersona: persona.fotoPerfilUrl,
  descripcionPersona: persona.descripcion,
  nombreRefugio: refugio.nombreInstitucion,
  telefonoRefugio: refugio.telefono,
  fotoRefugio: refugio.fotoPerfilUrl,
  descripcionRefugio: refugio.descripcion,
  ubicacion: refugio.ubicacion,
  paginaWeb: refugio.paginaWeb,
};

const consulta = (db: Db) =>
  db
    .select(seleccionResumen)
    .from(usuario)
    .innerJoin(usuarioRol, eq(usuarioRol.idUsuario, usuario.idUsuario))
    .innerJoin(rol, eq(rol.idRol, usuarioRol.idRol))
    .leftJoin(persona, eq(persona.idUsuario, usuario.idUsuario))
    .leftJoin(refugio, eq(refugio.idUsuario, usuario.idUsuario));

type FilaPublica = Awaited<ReturnType<ReturnType<typeof consulta>["execute"]>>[number];

const nombreDe = (f: FilaPublica) => f.nombrePersona ?? f.nombreRefugio ?? "";
const telefonoDe = (f: FilaPublica) => f.telefonoPersona ?? f.telefonoRefugio ?? "";
const fotoDe = (f: FilaPublica) => f.fotoPersona ?? f.fotoRefugio ?? null;
const descripcionDe = (f: FilaPublica) => f.descripcionPersona ?? f.descripcionRefugio ?? null;
const rolDe = (f: FilaPublica) => f.rol as CodigoRol;
const esVerificado = (f: FilaPublica) => f.rol === "RESCATISTA" || f.rol === "REFUGIO";

/** Row of the lists of rescuers and shelters (the web's `PerfilResumen`). */
const aResumen = (f: FilaPublica) => ({
  idUsuario: f.idUsuario,
  rol: rolDe(f),
  nombre: nombreDe(f),
  fotoUrl: fotoDe(f),
  descripcion: descripcionDe(f),
  ubicacion: f.ubicacion ?? null,
});

export const filtroListadoSchema = z.object({ q: z.string().trim().max(120).optional() });

/** Verified accounts only: a RESCATISTA exists once approved (RN-37) and a REFUGIO only through approval or an administrator (RN-35, RN-38). */
export const listarVerificados = async (db: Db, codigo: "RESCATISTA" | "REFUGIO", q?: string) => {
  const filas = await consulta(db)
    .where(
      and(
        eq(rol.codigo, codigo),
        eq(usuario.eliminado, false),
        q ? or(ilike(persona.nombre, `%${q}%`), ilike(refugio.nombreInstitucion, `%${q}%`)) : undefined,
      ),
    )
    .orderBy(asc(usuario.fechaRegistro))
    .limit(200);
  return filas.map(aResumen);
};

export type PerfilPublicoRespuesta = ReturnType<typeof aResumen> & {
  verificado: boolean;
  paginaWeb: string | null;
  telefono?: string;
  correo?: string;
  perros: PerroDePublicador[];
} & Partial<Usuario>;

/**
 * Public profile with the dogs of the user (asked to `Dogs`; if `Dogs` fails the list is empty rather than
 * failing the profile). Contact only with a session. A deleted account is 404, except for an administrator,
 * who also gets the account data (state, role, profile) to manage it.
 */
export const perfilPublico = async (
  db: Db,
  dogs: ListadorDogs | undefined,
  id: string,
  identidad: Identidad | null,
  requestId?: string,
): Promise<PerfilPublicoRespuesta> => {
  if (!z.uuid().safeParse(id).success) throw noEncontrado("Usuario no encontrado.");
  const [fila] = await consulta(db).where(eq(usuario.idUsuario, id));
  const esAdmin = identidad?.rol === "ADMINISTRADOR";
  if (!fila || (fila.eliminado && !esAdmin)) throw noEncontrado("Usuario no encontrado.");
  const perros = fila.eliminado ? [] : await dogs?.listarPerrosDePublicador(id, requestId).catch((error) => {
    console.error(JSON.stringify({ servicio: "auth", mensaje: "no se pudieron pedir los perros a Dogs", error: String(error) }));
    return [];
  });
  return {
    ...aResumen(fila),
    verificado: esVerificado(fila),
    paginaWeb: fila.paginaWeb ?? null,
    ...(identidad ? { telefono: telefonoDe(fila), correo: fila.correo } : {}),
    perros: perros ?? [],
    ...(esAdmin ? await obtenerUsuario(db, id) : {}),
  };
};

// ---------- Internal queries (batch) ----------

/** Name, photo, account type, verification and, if asked, contact. Deleted accounts are included with `eliminado: true`. */
export const obtenerPublicadores = async (db: Db, ids: string[], conContacto: boolean) => {
  if (!ids.length) return [];
  const filas = await consulta(db).where(inArray(usuario.idUsuario, ids));
  return filas.map((f) => ({
    idUsuario: f.idUsuario,
    nombre: nombreDe(f),
    fotoPerfilUrl: fotoDe(f),
    tipoCuenta: rolDe(f),
    verificado: esVerificado(f),
    eliminado: f.eliminado,
    ...(conContacto ? { contacto: { correo: f.correo, telefono: telefonoDe(f) } } : {}),
  }));
};

/** Current name, photo and contact of the applicants (RN-30). */
export const obtenerSolicitantes = async (db: Db, ids: string[]) => {
  if (!ids.length) return [];
  const filas = await consulta(db).where(inArray(usuario.idUsuario, ids));
  return filas.map((f) => ({
    idUsuario: f.idUsuario,
    nombre: nombreDe(f),
    fotoPerfilUrl: fotoDe(f),
    telefono: telefonoDe(f),
    correo: f.correo,
    eliminado: f.eliminado,
  }));
};
