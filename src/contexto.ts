/**
 * What the account flows need besides the request: database, sessions, email links and the
 * dependencies on other services. Built by `app.ts` (HTTP), `internal.ts` and the events consumer.
 */
import { dependenciaNoDisponible } from "@adogtame/shared";
import type { ClienteInterno } from "@adogtame/shared/internal";
import type { Db } from "./db/client.js";
import type { SessionStore } from "./sessions.js";
import type { TokenStore } from "./tokens.js";

export interface Contexto {
  db: Db;
  sessions: SessionStore;
  tokens: TokenStore;
  /** Undefined when `Requests` is not deployed: every flow that must check pending shelter requests answers 503. */
  requests?: VerificadorRequests;
  /** `https://dev.adogtame.vieerr.xyz`: base of the links sent by email. */
  webBase: string;
  requestId?: string;
}

/** Is there a pending shelter request with this email? (RN-01, flow F1) */
export interface VerificadorRequests {
  existeSolicitudRefugioPendiente(correo: string, requestId?: string): Promise<boolean>;
}

export interface PerroDePublicador {
  idPerro: string;
  nombre: string;
  estado: string;
  fotoPrincipal: string | null;
  fechaPublicacion: string;
}

export interface ListadorDogs {
  listarPerrosDePublicador(idPublicador: string, requestId?: string): Promise<PerroDePublicador[]>;
}

/** The call fails (service missing, timeout, error) -> 503 `DEPENDENCIA_NO_DISPONIBLE` (documented in the README). */
export const crearVerificadorRequests = (cliente: ClienteInterno<"requests">): VerificadorRequests => ({
  async existeSolicitudRefugioPendiente(correo, requestId) {
    try {
      return (await cliente.llamar("existeSolicitudRefugioPendiente", { correo }, { requestId })).existe;
    } catch (error) {
      console.error(JSON.stringify({ servicio: "auth", mensaje: "Requests no respondió", error: String(error) }));
      throw dependenciaNoDisponible(503, "No pudimos comprobar el correo. Inténtalo de nuevo en unos minutos.");
    }
  },
});

export const crearListadorDogs = (cliente: ClienteInterno<"dogs">): ListadorDogs => ({
  async listarPerrosDePublicador(idPublicador, requestId) {
    const r = await cliente.llamar("listarPerrosDePublicador", { idPublicador, limite: 50 }, { requestId });
    return r.perros.map(({ idPerro, nombre, estado, fotoPrincipal, fechaPublicacion }) => ({ idPerro, nombre, estado, fotoPrincipal, fechaPublicacion }));
  },
});
