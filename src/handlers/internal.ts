import { createDynamoSessionStore } from "../lib/dynamo-sessions.js";
import { crearInternal } from "../internal.js";

export const handler = crearInternal(createDynamoSessionStore(process.env.SESSIONS_TABLE!));
