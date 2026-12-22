import type { Identidad } from "@adogtame/shared";
import { entornoConIdentidad } from "@adogtame/shared/testing";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { createApp } from "../src/app.js";
import type { Db } from "../src/db/client.js";
import * as schema from "../src/db/schema.js";
import { seed } from "../src/db/seed.js";
import type { Evento } from "../src/lib/outbox.js";
import type { ListadorDogs, PerroDePublicador, VerificadorRequests } from "../src/contexto.js";
import type { SessionStore, SesionItem } from "../src/sessions.js";
import type { TokenItem, TokenStore } from "../src/tokens.js";
import { dependenciaNoDisponible } from "@adogtame/shared";
import type { AlmacenamientoImagenes } from "@adogtame/shared/storage";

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

/** In-memory `TokenStore` with the same conditions as the DynamoDB one (exists, type, not expired). */
export const createMemoryTokenStore = () => {
  const items = new Map<string, TokenItem>();
  const store: TokenStore = {
    put: async (item) => void items.set(item.pk, { ...item }),
    consumir: async (pk, tipo, ahoraSeg) => {
      const i = items.get(pk);
      if (!i || i.tipo !== tipo || i.expiraEn <= ahoraSeg) return undefined;
      items.delete(pk);
      return i;
    },
    listarPorUsuarioYTipo: async (idUsuario, tipo) =>
      [...items.values()].filter((i) => i.idUsuario === idUsuario && i.tipo === tipo).map((i) => i.pk),
    delete: async (pk) => void items.delete(pk),
  };
  return { store, items };
};

/** Fake of `Requests`: the emails with a pending shelter request; `caido` simulates a dependency failure. */
export const createFakeRequests = () => {
  const estado = { pendientes: new Set<string>(), caido: false, consultas: 0 };
  const requests: VerificadorRequests = {
    existeSolicitudRefugioPendiente: async (correo) => {
      estado.consultas++;
      if (estado.caido) throw dependenciaNoDisponible(503);
      return estado.pendientes.has(correo.toLowerCase());
    },
  };
  return { requests, estado };
};

export const createFakeDogs = () => {
  const estado = { perros: new Map<string, PerroDePublicador[]>(), caido: false };
  const dogs: ListadorDogs = {
    listarPerrosDePublicador: async (id) => {
      if (estado.caido) throw dependenciaNoDisponible(502);
      return estado.perros.get(id) ?? [];
    },
  };
  return { dogs, estado };
};

export const createFakeStorage = () => {
  const objetos = new Map<string, Uint8Array>();
  let n = 0;
  const storage: AlmacenamientoImagenes = {
    subirTemporal: async (bytes) => {
      const clave = `tmp/${++n}.png`;
      objetos.set(clave, bytes);
      return { clave, mime: "image/png" };
    },
    promover: async (clave, prefijo) => {
      const final = `${prefijo}/${n}.png`;
      objetos.set(final, objetos.get(clave)!);
      objetos.delete(clave);
      return final;
    },
    eliminar: async (clave) => void objetos.delete(clave),
    urlPublica: (clave) => `https://test/fotos/${clave}`,
  };
  return { storage, objetos };
};

export const createTestApp = async () => {
  const db = await createTestDb();
  const { store, items } = createMemorySessionStore();
  const { store: tokens, items: tokenItems } = createMemoryTokenStore();
  const { requests, estado: estadoRequests } = createFakeRequests();
  const { dogs, estado: estadoDogs } = createFakeDogs();
  const { storage, objetos } = createFakeStorage();
  const published: Evento[] = [];
  let failPublish = false;
  const app = createApp({
    db,
    sessions: store,
    tokens,
    requests,
    dogs,
    storage,
    webBase: "https://web.test",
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
  /** The raw token of the last email link of that template sent to `para` (read from the outbox events). */
  const enlaceDe = (plantilla: string, para?: string) => {
    const evento = [...published]
      .reverse()
      .find((e) => e.tipo === "CorreoSolicitado" && (e.datos as any).plantilla === plantilla && (!para || (e.datos as any).para === para));
    const enlace = (evento?.datos as any)?.datos?.enlace as string | undefined;
    return enlace ? new URL(enlace).searchParams.get("token")! : undefined;
  };
  return {
    app,
    db,
    call,
    published,
    sessions: store,
    items,
    tokens,
    tokenItems,
    requests: estadoRequests,
    dogs: estadoDogs,
    objetos,
    enlaceDe,
    setFailPublish: (v: boolean) => (failPublish = v),
  };
};

export const persona = (extra: Record<string, unknown> = {}) => ({
  nombre: "Ana Pérez",
  telefono: "0991234567",
  fechaNacimiento: "1995-05-10",
  ...extra,
});
