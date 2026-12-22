import { crearCorreoSes } from "@adogtame/shared/email";
import { createDataApiDb, dataApiConfigFromEnv, dbNoDisponible } from "../db/client.js";
import { crearConsumidor } from "../consumer.js";
import { createDynamoSessionStore, createDynamoTokenStore } from "../lib/dynamo-sessions.js";

const dbConfig = dataApiConfigFromEnv();
const tabla = process.env.SESSIONS_TABLE!;

export const handler = crearConsumidor({
  db: dbConfig ? createDataApiDb(dbConfig) : dbNoDisponible(),
  sessions: createDynamoSessionStore(tabla),
  eventos: createDynamoTokenStore(tabla),
  correo: crearCorreoSes({
    remitente: process.env.EMAIL_SENDER ?? "no-reply@adogtame.vieerr.xyz",
    registrarEnlaces: process.env.EMAIL_LOG_LINKS === "true",
  }),
});
