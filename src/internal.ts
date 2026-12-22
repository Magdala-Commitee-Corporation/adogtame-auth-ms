/**
 * Internal operations of Auth (adog_MS.md §3.4), exposed by the `Internal` Lambda to the other services.
 * `validarSesion` only reads DynamoDB (it never wakes Aurora); the others use PostgreSQL.
 */
import { crearManejadorInterno, type ImplementacionesInternas } from "@adogtame/shared/internal";
import type { Contexto } from "./contexto.js";
import { crearCuentaRefugio } from "./cuentas.js";
import { obtenerPublicadores, obtenerSolicitantes } from "./publico.js";
import { resolverSesion } from "./sessions.js";
import { existeCorreo } from "./users.js";

export const operacionesAuth = (ctx: Contexto): ImplementacionesInternas<"auth"> => ({
  validarSesion: async ({ token }) => ({ identidad: await resolverSesion(ctx.sessions, token) }),
  obtenerPublicadores: async ({ ids, conContacto }) => ({ publicadores: await obtenerPublicadores(ctx.db, ids, conContacto) }),
  obtenerContactoSolicitante: async ({ ids }) => ({ solicitantes: await obtenerSolicitantes(ctx.db, ids) }),
  existeCuentaConCorreo: async ({ correo }) => ({ existe: await existeCorreo(ctx.db, correo) }),
  crearCuentaRefugio: async (args, { requestId }) => crearCuentaRefugio({ ...ctx, requestId }, args),
});

export const crearInternal = (ctx: Contexto) => crearManejadorInterno("auth", operacionesAuth(ctx));
