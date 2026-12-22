import { crearClienteInterno } from "@adogtame/shared/internal";
import { crearPublicadorSns } from "@adogtame/shared/events";
import { crearAlmacenamientoS3 } from "@adogtame/shared/storage";
import { handle } from "hono/aws-lambda";
import { createApp } from "../app.js";
import { crearListadorDogs, crearVerificadorRequests } from "../contexto.js";
import { createDataApiDb, dataApiConfigFromEnv } from "../db/client.js";
import { createDynamoSessionStore, createDynamoTokenStore } from "../lib/dynamo-sessions.js";

const dbConfig = dataApiConfigFromEnv();
const topicArn = process.env.AUTH_EVENTS_TOPIC_ARN;
const tabla = process.env.SESSIONS_TABLE;
const { PHOTOS_BUCKET, PHOTOS_DOMAIN, INTERNAL_FN_REQUESTS, INTERNAL_FN_DOGS, WEB_BASE_URL } = process.env;

// Consumers filter by the `tipo` attribute (adog_ARCH.md §4.2).
// `Requests` and `Dogs` may not be deployed (empty function name): without them registration answers 503
// and public profiles show no dogs.
export const handler = handle(
  createApp({
    db: dbConfig ? createDataApiDb(dbConfig) : undefined,
    publish: topicArn ? crearPublicadorSns(topicArn) : undefined,
    sessions: tabla ? createDynamoSessionStore(tabla) : undefined,
    tokens: tabla ? createDynamoTokenStore(tabla) : undefined,
    requests: INTERNAL_FN_REQUESTS ? crearVerificadorRequests(crearClienteInterno("requests", { llamante: "auth" })) : undefined,
    dogs: INTERNAL_FN_DOGS ? crearListadorDogs(crearClienteInterno("dogs", { llamante: "auth" })) : undefined,
    storage: PHOTOS_BUCKET && PHOTOS_DOMAIN ? crearAlmacenamientoS3({ bucket: PHOTOS_BUCKET, dominio: PHOTOS_DOMAIN }) : undefined,
    webBase: WEB_BASE_URL,
    stage: process.env.STAGE,
  }),
);
