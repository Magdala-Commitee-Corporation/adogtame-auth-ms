import { crearPublicadorSns } from "@adogtame/shared/events";
import { createDataApiDb, dataApiConfigFromEnv, dbNoDisponible } from "../db/client.js";
import { crearInternal } from "../internal.js";
import { createDynamoSessionStore, createDynamoTokenStore } from "../lib/dynamo-sessions.js";
import { publishPending } from "../lib/outbox.js";

const dbConfig = dataApiConfigFromEnv();
const tabla = process.env.SESSIONS_TABLE!;
const db = dbConfig ? createDataApiDb(dbConfig) : dbNoDisponible();
const topicArn = process.env.AUTH_EVENTS_TOPIC_ARN;
const publicar = topicArn ? crearPublicadorSns(topicArn) : undefined;

const internal = crearInternal({
  db,
  sessions: createDynamoSessionStore(tabla),
  tokens: createDynamoTokenStore(tabla),
  webBase: process.env.WEB_BASE_URL ?? "https://adogtame.vieerr.xyz",
});

/** After each operation, sends the outbox events it left (the approval emails of `crearCuentaRefugio`). */
export const handler: typeof internal = async (evento) => {
  const respuesta = await internal(evento);
  if (publicar && dbConfig && evento.op === "crearCuentaRefugio") {
    await publishPending(db, publicar).catch((error) =>
      console.error(JSON.stringify({ servicio: "auth", outbox: "flush-failed", error: String(error) })),
    );
  }
  return respuesta;
};
