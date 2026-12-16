/**
 * Internal operations of Auth (adog_MS.md §3.4), exposed by the `Internal` Lambda.
 * `validarSesion` is implemented; the others throw until the Auth feature work fills them in.
 */
import { crearManejadorInterno, type ImplementacionesInternas } from "@adogtame/shared/internal";
import { resolverSesion, type SessionStore } from "./sessions.js";

const noImplementado = (nombre: string) => async (): Promise<never> => {
  throw new Error(`${nombre}: no implementado`);
};

export const operacionesAuth = (store: SessionStore): ImplementacionesInternas<"auth"> => ({
  validarSesion: async ({ token }) => ({ identidad: await resolverSesion(store, token) }),
  obtenerPublicadores: noImplementado("obtenerPublicadores"),
  obtenerContactoSolicitante: noImplementado("obtenerContactoSolicitante"),
  existeCuentaConCorreo: noImplementado("existeCuentaConCorreo"),
  crearCuentaRefugio: noImplementado("crearCuentaRefugio"),
});

export const crearInternal = (store: SessionStore) => crearManejadorInterno("auth", operacionesAuth(store));
