/**
 * Sesiones en DynamoDB (adog_MS.md §3.2, PLAN.md ADO-18). Solo se guarda el hash del token:
 * `pk = SESSION#<sha256(token)>`. Inactividad de 30 min con `expiraEn` (TTL nativo, que borra con
 * retraso: cada lectura vuelve a comprobarlo). La última actividad se actualiza como máximo una vez
 * por minuto. El índice `PorUsuario` (idUsuario / tipoFecha) permite cerrar todas las sesiones de un usuario.
 *
 * La lógica es pura sobre `SessionStore`: en AWS lo implementa DynamoDB (`dynamo-sessions.ts`) y en
 * las pruebas un fake en memoria.
 */
import { createHash, randomBytes } from "node:crypto";
import { type Identidad, type Rol, ROLES } from "@adogtame/shared";

export const COOKIE_SESION = "adog_sesion";
export const INACTIVIDAD_SEG = 30 * 60;
export const ACTUALIZAR_CADA_SEG = 60;

export interface SesionItem {
  pk: string;
  idUsuario: string;
  /** `SESION#<fecha de creación ISO>`: rango del índice `PorUsuario`. */
  tipoFecha: string;
  rol: Rol;
  idPersona: string | null;
  idRefugio: string | null;
  creadaEn: string;
  ultimaActividad: string;
  /** Epoch en segundos (TTL de DynamoDB). */
  expiraEn: number;
}

export interface SessionStore {
  get(pk: string): Promise<SesionItem | undefined>;
  put(item: SesionItem): Promise<void>;
  /** Actualiza la actividad solo si la sesión existe. */
  touch(pk: string, ultimaActividad: string, expiraEn: number): Promise<void>;
  delete(pk: string): Promise<void>;
  /** Claves de todas las sesiones del usuario. */
  listarPorUsuario(idUsuario: string): Promise<string[]>;
  /** Cambia el rol y los perfiles de una sesión existente. */
  actualizarRol(pk: string, datos: Pick<SesionItem, "rol" | "idPersona" | "idRefugio">): Promise<void>;
}

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
export const claveSesion = (token: string) => `SESSION#${hashToken(token)}`;
export const nuevoToken = () => randomBytes(32).toString("base64url");

const epoch = (fecha: Date) => Math.floor(fecha.getTime() / 1000);

/** Crea una sesión y devuelve el token (se entrega una sola vez, en la cookie). */
export const crearSesion = async (store: SessionStore, identidad: Identidad, ahora = new Date()): Promise<string> => {
  const token = nuevoToken();
  const iso = ahora.toISOString();
  await store.put({
    pk: claveSesion(token),
    idUsuario: identidad.idUsuario,
    tipoFecha: `SESION#${iso}`,
    rol: identidad.rol,
    idPersona: identidad.idPersona,
    idRefugio: identidad.idRefugio,
    creadaEn: iso,
    ultimaActividad: iso,
    expiraEn: epoch(ahora) + INACTIVIDAD_SEG,
  });
  return token;
};

const identidadDe = (s: SesionItem): Identidad | null =>
  ROLES.includes(s.rol) ? { idUsuario: s.idUsuario, rol: s.rol, idPersona: s.idPersona, idRefugio: s.idRefugio } : null;

/**
 * Valida un token. Devuelve la identidad o `null` si no existe o expiró (se comprueba `expiraEn`
 * aunque el TTL aún no haya borrado el elemento). Renueva la actividad como máximo una vez por minuto.
 */
export const resolverSesion = async (store: SessionStore, token: string | undefined, ahora = new Date()): Promise<Identidad | null> => {
  if (!token || token.length > 200) return null;
  const pk = claveSesion(token);
  const sesion = await store.get(pk);
  if (!sesion) return null;
  const ahoraSeg = epoch(ahora);
  if (sesion.expiraEn <= ahoraSeg) return null;
  if (ahoraSeg - Math.floor(Date.parse(sesion.ultimaActividad) / 1000) >= ACTUALIZAR_CADA_SEG) {
    await store.touch(pk, ahora.toISOString(), ahoraSeg + INACTIVIDAD_SEG).catch(() => undefined);
  }
  return identidadDe(sesion);
};

/** Cierra la sesión del token (idempotente). */
export const cerrarSesion = (store: SessionStore, token: string) => store.delete(claveSesion(token));

/** Cierra todas las sesiones de un usuario (logout de todos los dispositivos, baja de cuenta, cambio de contraseña). */
export const cerrarTodasLasSesiones = async (store: SessionStore, idUsuario: string, excepto?: string): Promise<number> => {
  const claves = (await store.listarPorUsuario(idUsuario)).filter((k) => k !== excepto);
  await Promise.all(claves.map((k) => store.delete(k)));
  return claves.length;
};

/** Cambia el rol en todas las sesiones del usuario, sin que tenga que volver a iniciar sesión (RescatistaAprobado). */
export const actualizarRolDeSesiones = async (
  store: SessionStore,
  idUsuario: string,
  datos: Pick<SesionItem, "rol" | "idPersona" | "idRefugio">,
): Promise<number> => {
  const claves = await store.listarPorUsuario(idUsuario);
  await Promise.all(claves.map((k) => store.actualizarRol(k, datos)));
  return claves.length;
};

// ---------- Cookie ----------

/** Lee la cookie de sesión de un evento de API Gateway (payload 2.0: `cookies[]` o cabecera `cookie`). */
export const leerTokenDeCookies = (evento: { cookies?: string[]; headers?: Record<string, string | undefined> }): string | undefined => {
  const lista = evento.cookies?.length
    ? evento.cookies
    : (evento.headers?.cookie ?? evento.headers?.Cookie ?? "").split(";");
  for (const parte of lista) {
    const i = parte.indexOf("=");
    if (i > 0 && parte.slice(0, i).trim() === COOKIE_SESION) return decodeURIComponent(parte.slice(i + 1).trim());
  }
  return undefined;
};

/** `Set-Cookie` de la sesión: HttpOnly; Secure; SameSite=Lax; Path=/. Sin `Max-Age` fijo: la inactividad la controla el servidor. */
export const cookieDeSesion = (token: string) => `${COOKIE_SESION}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/`;
export const cookieCerrada = () => `${COOKIE_SESION}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
