import { crearAutorizador } from "../authorizer.js";
import { createDynamoSessionStore } from "../lib/dynamo-sessions.js";

export const handler = crearAutorizador(createDynamoSessionStore(process.env.SESSIONS_TABLE!));
