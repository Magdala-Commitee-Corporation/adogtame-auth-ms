/**
 * Authorizer of the HTTP APIs (payload 2.0, simple responses, no cache).
 * It never rejects: a visitor or an invalid/expired session gets empty identity
 * values, so public routes keep working and each service decides with the guards
 * of `@adogtame/shared` (`requiereSesion`, `requiereRol`).
 * It only reads DynamoDB: it never wakes the Aurora cluster (adog_ARCH.md §3.6).
 */
import { contextoDeIdentidad } from "@adogtame/shared";
import { resolverSesion, leerTokenDeCookies, type SessionStore } from "./sessions.js";

export interface EventoAutorizador {
  cookies?: string[];
  headers?: Record<string, string | undefined>;
}

export const crearAutorizador = (store: SessionStore, ahora: () => Date = () => new Date()) =>
  async (evento: EventoAutorizador) => {
    const token = leerTokenDeCookies(evento);
    let identidad = null;
    try {
      identidad = await resolverSesion(store, token, ahora());
    } catch (error) {
      // DynamoDB no disponible: se trata como visitante; los guardas responderán 401.
      console.error(JSON.stringify({ servicio: "auth", mensaje: "autorizador sin acceso a sesiones", error: String(error) }));
    }
    return { isAuthorized: true, context: contextoDeIdentidad(identidad) };
  };
