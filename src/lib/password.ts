import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;
const KEY_LENGTH = 64;

/** Salted scrypt hash (RNF-03), stored as `scrypt$<salt>$<hash>` in base64. No native modules, so it runs on Lambda as is. */
export const hashPassword = async (password: string): Promise<string> => {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, KEY_LENGTH);
  return `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`;
};

export const verifyPassword = async (password: string, stored: string): Promise<boolean> => {
  const [scheme, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64");
  const actual = await scryptAsync(password, Buffer.from(salt, "base64"), expected.length);
  return timingSafeEqual(actual, expected);
};

// ---------- Rule (RNF-03, RN-54) ----------

export const MIN_CONTRASENA = 8;
export const MAX_CONTRASENA = 128;

/**
 * Same rule as the web client (`errorContrasena`): at least 8 characters with letters and digits.
 * The maximum bounds the scrypt cost of a request.
 */
export const errorDeContrasena = (c: string): string | undefined => {
  if (c.length < MIN_CONTRASENA) return `La contraseña debe tener al menos ${MIN_CONTRASENA} caracteres.`;
  if (c.length > MAX_CONTRASENA) return `La contraseña no puede superar los ${MAX_CONTRASENA} caracteres.`;
  if (!/[A-Za-z]/.test(c) || !/\d/.test(c)) return "La contraseña debe incluir letras y números.";
  return undefined;
};
