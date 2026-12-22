import { crearOutboxDrizzle } from "@adogtame/shared/outbox";
import type { Publicador } from "@adogtame/shared/events";
import type { TipoEvento } from "@adogtame/shared";
import type { Db } from "../db/client.js";
import { outbox } from "../db/schema.js";

export type { EventoSalida as Evento, Publicador } from "@adogtame/shared/events";
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const { encolar, publicarPendientes } = crearOutboxDrizzle(outbox, { servicio: "auth" });

/** Guarda un evento en la misma transacción que el cambio (outbox, adog_ARCH.md §4.2). */
export const enqueue = (tx: Tx, tipo: TipoEvento, datos: Record<string, unknown>) => encolar(tx, tipo, datos);

/** Publica los pendientes (hasta 10, el más antiguo primero); la siguiente petición reintenta los que fallen. */
export const publishPending = (db: Db, publish: Publicador) => publicarPendientes(db, publish);
