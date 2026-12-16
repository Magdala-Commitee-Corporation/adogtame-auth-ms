/**
 * Accounts, roles and profiles (adog_MS.md §3). Functional style: each
 * function receives the database and controls its own transaction.
 */
import { and, asc, eq, ilike, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "./db/client.js";
import { type CodigoRol, ROLES, persona, refugio, rol, usuario, usuarioRol } from "./db/schema.js";
import {
  ApiError,
  conflicto,
  esViolacionUnica as isUniqueViolation,
  noEncontrado,
  edadEnAnios,
  sanitizarTexto,
  telefonoSchema as telefono,
} from "@adogtame/shared";
import { enqueue, type Tx } from "./lib/outbox.js";
import { parsearCampos } from "./lib/zod.js";
import { type SessionStore, cerrarTodasLasSesiones } from "./sessions.js";

// ---------- Validation (RNF-21) ----------

const CODIGOS_ROL = ROLES.map((r) => r.codigo) as [CodigoRol, ...CodigoRol[]];
// RNF-21: every free text is sanitized (no HTML, no control characters) before validating its length.
const texto = (max: number) => z.string().transform(sanitizarTexto).pipe(z.string().min(1).max(max));
const vacioANull = (v: string | null | undefined) => (v === undefined ? undefined : v || null);
/** Optional text: the web sends "" for an empty field, which is stored as NULL. */
const opcional = (max: number) =>
  z.string().transform(sanitizarTexto).pipe(z.string().max(max)).nullish().transform(vacioANull);

const datosPersona = z.object({
  nombre: texto(120),
  telefono,
  fechaNacimiento: z.iso.date().refine((f) => edadEnAnios(f) >= 18, "Debe ser mayor de 18 años."),
  descripcion: opcional(500),
});

const datosRefugio = z.object({
  nombreInstitucion: texto(120),
  ubicacion: texto(255),
  telefono,
  descripcion: opcional(500),
  fechaCreacion: z
    .string()
    .transform((v) => v || null)
    .pipe(
      z.iso
        .date()
        .refine((f) => new Date(`${f}T00:00:00Z`) <= new Date(), "La fecha de creación no puede ser futura.")
        .nullable(),
    )
    .nullish(),
  paginaWeb: z
    .string()
    .trim()
    .max(255)
    .transform((v) => v || null)
    .pipe(z.string().regex(/^https?:\/\//, "La página web debe iniciar con http o https.").nullable())
    .nullish(),
});

/** Shelter data as it arrives from `Requests` (internal, trusted): it may carry the photo key. */
export const datosRefugioInterno = datosRefugio.extend({ fotoPerfilUrl: opcional(255) });
export { datosPersona, datosRefugio };

/**
 * The web sends the profile fields at the top level (`{ nombre, telefono, ... }`); the first version of
 * this API nested them (`{ persona: {...} }`). Both are accepted: flat fields are wrapped by account type.
 */
export const perfilAnidado = (cuerpo: unknown, tipo: "persona" | "refugio" | undefined, omitirClaves: string[] = []) => {
  if (!cuerpo || typeof cuerpo !== "object" || Array.isArray(cuerpo)) return cuerpo;
  const c = cuerpo as Record<string, unknown>;
  if ("persona" in c || "refugio" in c || !tipo) return cuerpo;
  const resto = Object.fromEntries(Object.entries(c).filter(([k]) => !omitirClaves.includes(k)));
  const base = Object.fromEntries(Object.entries(c).filter(([k]) => omitirClaves.includes(k)));
  return { ...base, [tipo]: resto };
};

export const crearUsuarioSchema = z.preprocess(
  (c) => {
    const rolDe = (c as { rol?: unknown } | null)?.rol;
    return perfilAnidado(c, rolDe === "REFUGIO" ? "refugio" : rolDe ? "persona" : undefined, ["correo", "rol"]);
  },
  z
    .object({
      correo: z.string().trim().toLowerCase().pipe(z.email().max(120)),
      rol: z.enum(CODIGOS_ROL),
      persona: datosPersona.optional(),
      refugio: datosRefugio.optional(),
    })
    .strict()
    .refine((d) => (d.rol === "REFUGIO" ? d.refugio && !d.persona : d.persona && !d.refugio), {
      message: "El perfil no corresponde al rol: REFUGIO lleva `refugio`; los demás roles llevan `persona`.",
    }),
);

// Email, password and role are not editable here (RF-27, RN-04, RN-08): `strict` rejects them.
export const editarUsuarioSchema = z
  .object({
    persona: datosPersona.partial().strict().optional(),
    refugio: datosRefugio.partial().strict().optional(),
  })
  .strict()
  .refine((d) => !(d.persona && d.refugio), { message: "Envía solo `persona` o solo `refugio`." });

export type CrearUsuario = z.output<typeof crearUsuarioSchema>;
export type EditarUsuario = z.infer<typeof editarUsuarioSchema>;

/** Validates an edit body (flat or nested) for an account of the given type; field errors come without the `persona.` prefix. */
export const leerEdicion = (cuerpo: unknown, tipo: "persona" | "refugio" | undefined): EditarUsuario =>
  parsearCampos(editarUsuarioSchema, perfilAnidado(cuerpo, tipo), ["persona", "refugio"]);

export const leerCreacion = (cuerpo: unknown): CrearUsuario => parsearCampos(crearUsuarioSchema, cuerpo, ["persona", "refugio"]);

// ---------- Queries ----------

const ROL_POR_CODIGO = Object.fromEntries(ROLES.map((r) => [r.codigo, r.idRol])) as Record<CodigoRol, number>;
const ID_ADMIN = ROL_POR_CODIGO.ADMINISTRADOR;

const seleccion = {
  usuario: {
    idUsuario: usuario.idUsuario,
    correo: usuario.correo,
    correoConfirmado: usuario.correoConfirmado,
    eliminado: usuario.eliminado,
    fechaEliminacion: usuario.fechaEliminacion,
    fechaRegistro: usuario.fechaRegistro,
  },
  rol: { codigo: rol.codigo },
  persona,
  refugio,
};

const consultaBase = (db: Db) =>
  db
    .select(seleccion)
    .from(usuario)
    .innerJoin(usuarioRol, eq(usuarioRol.idUsuario, usuario.idUsuario))
    .innerJoin(rol, eq(rol.idRol, usuarioRol.idRol))
    .leftJoin(persona, eq(persona.idUsuario, usuario.idUsuario))
    .leftJoin(refugio, eq(refugio.idUsuario, usuario.idUsuario));

type Fila = Awaited<ReturnType<ReturnType<typeof consultaBase>["execute"]>>[number];

/** The photo column holds the storage key; the API calls it `fotoUrl` (the web builds the URL from the key). */
const conFoto = <T extends { fotoPerfilUrl: string | null }>({ fotoPerfilUrl, ...resto }: T) => ({ ...resto, fotoUrl: fotoPerfilUrl });

/** Account as the web reads it (`Usuario` / `UsuarioAdmin`): `rol` is the code, `nombre` and `telefono` are on top. */
const aRespuesta = ({ usuario: u, rol: r, persona: p, refugio: f }: Fila) => ({
  ...u,
  rol: r.codigo as CodigoRol,
  nombre: p?.nombre ?? f?.nombreInstitucion ?? "",
  telefono: (p ?? f)?.telefono ?? "",
  perfil: p
    ? { tipo: "persona" as const, ...conFoto(omitir(p, "idUsuario")) }
    : f
      ? { tipo: "refugio" as const, ...conFoto(omitir(f, "idUsuario")) }
      : null,
});

const omitir = <T extends object, K extends keyof T>(obj: T, clave: K): Omit<T, K> => {
  const { [clave]: _, ...resto } = obj;
  return resto;
};

export type Usuario = ReturnType<typeof aRespuesta>;

export const listarRoles = (db: Db) => db.select().from(rol).orderBy(asc(rol.idRol));

export const obtenerUsuario = async (db: Db, idUsuario: string): Promise<Usuario> => {
  if (!z.uuid().safeParse(idUsuario).success) throw noEncontrado();
  const [fila] = await consultaBase(db).where(eq(usuario.idUsuario, idUsuario));
  if (!fila) throw noEncontrado();
  return aRespuesta(fila);
};

export interface FiltroUsuarios {
  rol?: CodigoRol;
  q?: string;
  incluirEliminados?: boolean;
}

export const listarUsuarios = async (db: Db, filtro: FiltroUsuarios = {}) => {
  const condiciones = [
    filtro.rol ? eq(rol.codigo, filtro.rol) : undefined,
    filtro.incluirEliminados ? undefined : eq(usuario.eliminado, false),
    filtro.q
      ? or(
          ilike(usuario.correo, `%${filtro.q}%`),
          ilike(persona.nombre, `%${filtro.q}%`),
          ilike(refugio.nombreInstitucion, `%${filtro.q}%`),
        )
      : undefined,
  ];
  const filas = await consultaBase(db)
    .where(and(...condiciones))
    .orderBy(asc(usuario.fechaRegistro))
    .limit(100);
  return filas.map(aRespuesta);
};

// ---------- Commands ----------

export const correoEnUso = () =>
  new ApiError(409, "CORREO_EN_USO", "El correo ya está registrado.", [{ campo: "correo", mensaje: "El correo ya está registrado." }]);

/** Does any account (active or deleted) use this email? (RN-01, RN-07) */
export const existeCorreo = async (db: Db | Tx, correo: string, excepto?: string): Promise<boolean> => {
  const filas = await db
    .select({ id: usuario.idUsuario })
    .from(usuario)
    .where(and(sql`lower(${usuario.correo}) = ${correo.toLowerCase()}`, excepto ? ne(usuario.idUsuario, excepto) : undefined))
    .limit(1);
  return filas.length > 0;
};

export interface NuevaCuenta {
  idUsuario?: string;
  correo: string;
  rol: CodigoRol;
  persona?: z.output<typeof datosPersona>;
  refugio?: z.output<typeof datosRefugio> & { fotoPerfilUrl?: string | null };
  contrasenaHash?: string | null;
  correoConfirmado?: boolean;
}

/** Inserts user, role and profile inside the caller's transaction. */
export const insertarCuenta = async (tx: Tx, c: NuevaCuenta) => {
  const [creado] = await tx
    .insert(usuario)
    .values({
      ...(c.idUsuario ? { idUsuario: c.idUsuario } : {}),
      correo: c.correo,
      contrasenaHash: c.contrasenaHash ?? null,
      correoConfirmado: c.correoConfirmado ?? false,
    })
    .returning({ id: usuario.idUsuario });
  await tx.insert(usuarioRol).values({ idUsuario: creado.id, idRol: ROL_POR_CODIGO[c.rol] });
  const [p] = c.persona ? await tx.insert(persona).values({ ...c.persona, idUsuario: creado.id }).returning({ id: persona.idPersona }) : [];
  const [f] = c.refugio ? await tx.insert(refugio).values({ ...c.refugio, idUsuario: creado.id }).returning({ id: refugio.idRefugio }) : [];
  return { idUsuario: creado.id, idPersona: p?.id ?? null, idRefugio: f?.id ?? null };
};

/**
 * Creates the account, its role and its profile in one transaction, without password or email link.
 * Low level (seed, tests); the administrator's route uses `crearUsuarioAdmin` (RF-26), which also sends the link.
 */
export const crearUsuario = async (db: Db, datos: CrearUsuario): Promise<Usuario> => {
  try {
    const { idUsuario } = await db.transaction((tx) => insertarCuenta(tx, datos));
    return obtenerUsuario(db, idUsuario);
  } catch (error) {
    if (isUniqueViolation(error)) throw correoEnUso();
    throw error;
  }
};

export const editarUsuario = async (db: Db, idUsuario: string, cambios: EditarUsuario): Promise<Usuario> => {
  const actual = await obtenerUsuario(db, idUsuario);
  const tipo = actual.perfil?.tipo;
  if ((cambios.persona && tipo !== "persona") || (cambios.refugio && tipo !== "refugio")) {
    throw new ApiError(400, "VALIDACION", "El perfil no corresponde al tipo de cuenta.");
  }
  if (cambios.persona && Object.keys(cambios.persona).length) {
    await db.update(persona).set(cambios.persona).where(eq(persona.idUsuario, idUsuario));
  }
  if (cambios.refugio && Object.keys(cambios.refugio).length) {
    await db.update(refugio).set(cambios.refugio).where(eq(refugio.idUsuario, idUsuario));
  }
  return obtenerUsuario(db, idUsuario);
};

/**
 * Logical deletion (RF-28, RNF-10). Never leaves the system without an
 * active administrator (RN-11): the active administrators are locked inside
 * the transaction so two simultaneous deletions cannot both pass.
 * Publishes `CuentaEliminada` through the outbox and closes the user's sessions.
 */
export const eliminarUsuario = async (
  db: Db,
  idUsuario: string,
  sessions?: SessionStore,
  /** Administrator who asks for it (RN-11: nobody deletes their own account from the administration). */
  actor?: string,
): Promise<Usuario> => {
  if (actor && actor === idUsuario) throw conflicto("No puedes eliminar tu propia cuenta.");
  const actual = await obtenerUsuario(db, idUsuario);
  if (actual.eliminado) throw noEncontrado();

  await db.transaction(async (tx) => {
    if (actual.rol === "ADMINISTRADOR") {
      const otros = await tx
        .select({ id: usuario.idUsuario })
        .from(usuario)
        .innerJoin(usuarioRol, eq(usuarioRol.idUsuario, usuario.idUsuario))
        .where(and(eq(usuarioRol.idRol, ID_ADMIN), eq(usuario.eliminado, false), ne(usuario.idUsuario, idUsuario)))
        .for("update", { of: usuario });
      if (otros.length === 0) {
        throw new ApiError(409, "ULTIMO_ADMINISTRADOR", "No se puede eliminar al único administrador activo.");
      }
    }
    const fecha = new Date();
    await tx
      .update(usuario)
      .set({ eliminado: true, fechaEliminacion: fecha })
      .where(and(eq(usuario.idUsuario, idUsuario), eq(usuario.eliminado, false)));
    await enqueue(tx, "CuentaEliminada", { idUsuario, fechaCambio: fecha.toISOString() });
  });
  // Cierra sus sesiones (flujo F6). Si DynamoDB fallara, la cuenta ya está eliminada y las sesiones vencen a los 30 min.
  if (sessions) {
    await cerrarTodasLasSesiones(sessions, idUsuario).catch((error) =>
      console.error(JSON.stringify({ servicio: "auth", mensaje: "no se cerraron las sesiones", error: String(error) })),
    );
  }
  return obtenerUsuario(db, idUsuario);
};

/** Restores a deleted account (RF-28) and publishes `CuentaRestaurada`. */
export const restaurarUsuario = async (db: Db, idUsuario: string): Promise<Usuario> => {
  const actual = await obtenerUsuario(db, idUsuario);
  if (!actual.eliminado) return actual;
  await db.transaction(async (tx) => {
    await tx
      .update(usuario)
      .set({ eliminado: false, fechaEliminacion: null })
      .where(eq(usuario.idUsuario, idUsuario));
    await enqueue(tx, "CuentaRestaurada", { idUsuario, fechaCambio: new Date().toISOString() });
  });
  return obtenerUsuario(db, idUsuario);
};
