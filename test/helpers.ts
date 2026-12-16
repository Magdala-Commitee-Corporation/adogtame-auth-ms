import { type Identidad } from "@adogtame/shared";
import { entornoConIdentidad } from "@adogtame/shared/testing";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/client.js";
import * as schema from "../src/db/schema.js";
import { seed } from "../src/db/seed.js";
import type { Evento } from "../src/lib/outbox.js";
import type { SessionStore, SesionItem } from "../src/sessions.js";

export const ID_ADMIN = "00000000-0000-4000-8000-0000000000aa";
export const ADMIN: Identidad = { idUsuario: ID_ADMIN, rol: "ADMINISTRADOR", idPersona: ID_ADMIN, idRefugio: null };

/** In-process PostgreSQL (PGlite) with the real migrations and seed: no Docker, no AWS. */
export const createTestDb = async (): Promise<Db> => {
  const db = drizzle(new PGlite(), { schema });
  await migrate(db, { migrationsFolder: "./drizzle" });
  await seed(db as unknown as Db);
  return db as unknown as Db;
};

/** In-memory `SessionStore` (the real one is DynamoDB, verified by the smoke test against `dev`). */
export const createMemorySessionStore = () => {
  const items = new Map<string, SesionItem>();
  const store: SessionStore = {
    get: async (pk) => {
      const i = items.get(pk);
      return i ? { ...i } : undefined;
    },
    put: async (item) => void items.set(item.pk, { ...item }),
    touch: async (pk, ultimaActividad, expiraEn) => {
      const i = items.get(pk);
      if (i) Object.assign(i, { ultimaActividad, expiraEn });
    },
    delete: async (pk) => void items.delete(pk),
    listarPorUsuario: async (idUsuario) => [...items.values()].filter((i) => i.idUsuario === idUsuario).map((i) => i.pk),
    actualizarRol: async (pk, datos) => {
      const i = items.get(pk);
      if (i) Object.assign(i, datos);
    },
  };
  return { store, items };
};

export const createTestApp = async () => {
  const db = await createTestDb();
  const { store, items } = createMemorySessionStore();
  const published: Evento[] = [];
  let failPublish = false;
  const app = createApp({
    db,
    sessions: store,
    stage: "test",
    publish: async (evento) => {
      if (failPublish) throw new Error("SNS down");
      published.push(evento);
    },
  });
  /** `identidad`: lo que entregaría el autorizador. Por omisión, un administrador. `null` = visitante. */
  const call = (
    method: string,
    path: string,
    body?: unknown,
    identidad: Identidad | null = ADMIN,
    headers: Record<string, string> = {},
  ) =>
    app.request(
      path,
      {
        method,
        headers: { "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      entornoConIdentidad(identidad),
    );
  return { app, db, call, published, sessions: store, items, setFailPublish: (v: boolean) => (failPublish = v) };
};

export const persona = (extra: Record<string, unknown> = {}) => ({
  nombre: "Ana Pérez",
  telefono: "0991234567",
  fechaNacimiento: "1995-05-10",
  ...extra,
});
