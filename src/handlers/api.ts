import { crearPublicadorSns } from "@adogtame/shared/events";
import { handle } from "hono/aws-lambda";
import { createApp } from "../app.js";
import { createDataApiDb, dataApiConfigFromEnv } from "../db/client.js";
import { createDynamoSessionStore } from "../lib/dynamo-sessions.js";

const dbConfig = dataApiConfigFromEnv();
const topicArn = process.env.AUTH_EVENTS_TOPIC_ARN;
const tabla = process.env.SESSIONS_TABLE;

// Consumers filter by the `tipo` attribute (adog_ARCH.md §4.2).
export const handler = handle(
  createApp({
    db: dbConfig ? createDataApiDb(dbConfig) : undefined,
    publish: topicArn ? crearPublicadorSns(topicArn) : undefined,
    sessions: tabla ? createDynamoSessionStore(tabla) : undefined,
    stage: process.env.STAGE,
  }),
);
