/**
 * Consumer of the events (SNS -> Lambda directly, no queue) (adog_MS.md §3.5, §7):
 * - `CorreoSolicitado`: sends the email with the shared SES adapter (in dev it also logs the link).
 * - `RescatistaAprobado`: MIEMBRO -> RESCATISTA and live sessions (flow F3).
 *
 * Idempotency by `idEvento` lives in DynamoDB (not Aurora): sending an email must not wake the database.
 * Both handlers are also safe to repeat by themselves.
 */
import { crearConsumidorEventos, type Idempotencia } from "@adogtame/shared/events";
import type { ServicioCorreo } from "@adogtame/shared/email";
import type { Db } from "./db/client.js";
import { aplicarRescatistaAprobado } from "./roles.js";
import type { SessionStore } from "./sessions.js";

export interface DepsConsumidor {
  db: Db;
  sessions: SessionStore;
  correo: ServicioCorreo;
  eventos: Idempotencia;
}

export const crearConsumidor = ({ db, sessions, correo, eventos }: DepsConsumidor) =>
  crearConsumidorEventos({
    servicio: "auth",
    idempotencia: eventos,
    manejadores: {
      CorreoSolicitado: async ({ datos }) => {
        await correo.enviar({ plantilla: datos.plantilla, para: datos.para, datos: datos.datos });
      },
      RescatistaAprobado: async ({ datos }) => {
        const resultado = await aplicarRescatistaAprobado(db, sessions, datos.idUsuario);
        if (resultado === "rol-no-permitido" || resultado === "cuenta-inexistente") {
          console.warn(JSON.stringify({ servicio: "auth", mensaje: "RescatistaAprobado sin efecto", resultado, idSolicitud: datos.idSolicitud }));
        }
      },
    },
  });
