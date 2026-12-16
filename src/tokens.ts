/**
 * Enlaces de correo (adog_MS.md §3.2, RNF-06). Solo se guarda el hash: `pk = TOKEN#sha256(token)`.
 * Un solo uso (`DeleteItem` condicional), 24 h para confirmar el registro y 10 min para el resto.
 * Emitir un enlace invalida el anterior del mismo tipo para ese usuario (RN-06), con el índice `PorUsuario`.
 * Cada lectura vuelve a comprobar `expiraEn`: el TTL de DynamoDB borra con retraso.
 *
 * La lógica es pura sobre `TokenStore`: DynamoDB en AWS, un fake en memoria en las pruebas.
 */
import { createHash, randomBytes } from "node:crypto";
import { ApiError } from "@adogtame/shared";

export type TipoEnlace = "confirmarCorreo" | "restablecerContrasena" | "definirContrasena" | "confirmarCambioCorreo";

export const VIGENCIA_ENLACE_SEG: Record<TipoEnlace, number> = {
  confirmarCorreo: 24 * 60 * 60,
  restablecerContrasena: 10 * 60,
  definirContrasena: 10 * 60,
  confirmarCambioCorreo: 10 * 60,
};

export interface TokenItem {
  pk: string;
  idUsuario: string;
  /** `TOKEN#<tipo>#<fecha ISO>`: rango del índice `PorUsuario`. */
  tipoFecha: string;
  tipo: TipoEnlace;
  /** Solo en `confirmarCambioCorreo`. */
  correoNuevo?: string;
  creadoEn: string;
  /** Epoch en segundos (TTL de DynamoDB). */
  expiraEn: number;
}

export interface TokenStore {
  put(item: TokenItem): Promise<void>;
  /** `DeleteItem` condicional: borra y devuelve el elemento solo si existe, es del tipo y no expiró. */
  consumir(pk: string, tipo: TipoEnlace, ahoraSeg: number): Promise<TokenItem | undefined>;
  /** Claves de los enlaces del usuario de ese tipo. */
  listarPorUsuarioYTipo(idUsuario: string, tipo: TipoEnlace): Promise<string[]>;
  delete(pk: string): Promise<void>;
}

export const claveToken = (token: string) => `TOKEN#${createHash("sha256").update(token).digest("hex")}`;
const epoch = (fecha: Date) => Math.floor(fecha.getTime() / 1000);

export const enlaceInvalido = () => new ApiError(409, "CONFLICTO", "El enlace no es válido o ha caducado.");

/** Crea un enlace de un solo uso, invalida el anterior del mismo tipo y devuelve el token (se entrega una sola vez). */
export const emitirEnlace = async (
  store: TokenStore,
  datos: { idUsuario: string; tipo: TipoEnlace; correoNuevo?: string },
  ahora = new Date(),
): Promise<string> => {
  const anteriores = await store.listarPorUsuarioYTipo(datos.idUsuario, datos.tipo);
  await Promise.all(anteriores.map((pk) => store.delete(pk)));
  const token = randomBytes(32).toString("base64url");
  const iso = ahora.toISOString();
  await store.put({
    pk: claveToken(token),
    idUsuario: datos.idUsuario,
    tipoFecha: `TOKEN#${datos.tipo}#${iso}`,
    tipo: datos.tipo,
    ...(datos.correoNuevo ? { correoNuevo: datos.correoNuevo } : {}),
    creadoEn: iso,
    expiraEn: epoch(ahora) + VIGENCIA_ENLACE_SEG[datos.tipo],
  });
  return token;
};

/** Usa el enlace una sola vez. Cualquier fallo (no existe, usado, caducado, reemplazado, de otro tipo) es el mismo 409. */
export const consumirEnlace = async (store: TokenStore, token: string, tipo: TipoEnlace, ahora = new Date()): Promise<TokenItem> => {
  if (!token || token.length > 200) throw enlaceInvalido();
  const item = await store.consumir(claveToken(token), tipo, epoch(ahora));
  if (!item) throw enlaceInvalido();
  return item;
};

/** Descarta un enlace que no llegó a usarse (por ejemplo, si la transacción falló). */
export const descartarEnlace = (store: TokenStore, token: string) => store.delete(claveToken(token)).catch(() => undefined);
