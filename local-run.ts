/**
 * Auth en local, sin AWS ni Docker: PostgreSQL embebido (PGlite) con las migraciones reales.
 * Ejecutar desde la raíz de adogtame-auth-ms:  npx tsx local-auth.ts
 * Sustituidos: DynamoDB (sesiones y enlaces en memoria), Requests, Dogs, S3 y SNS/SES.
 * La sesión es real: cookie `adog_sesion` validada con `resolverSesion`, igual que el autorizador.
 * Los enlaces de correo salen en la consola. Los datos se pierden al cerrar.
 */
import { createServer } from "node:http";
import type { Identidad } from "@adogtame/shared";
import { entornoConIdentidad } from "@adogtame/shared/testing";
import { createApp } from "./src/app.js";
import { crearAdministrador } from "./src/db/seed-admin.js";
import { leerTokenDeCookies, resolverSesion } from "./src/sessions.js";
import { createFakeDogs, createFakeRequests, createFakeStorage, createMemorySessionStore, createMemoryTokenStore, createTestDb } from "./test/helpers.js";

const PUERTO = Number(process.env.PORT ?? 3001);
const db = await createTestDb();
const { store: sessions } = createMemorySessionStore();

// Cuenta solo para esta base temporal.
await crearAdministrador(db, "admin@example.com", "Admin Local", "AdminLocal1234");

const app = createApp({
  db,
  sessions,
  tokens: createMemoryTokenStore().store,
  requests: createFakeRequests().requests,
  dogs: createFakeDogs().dogs,
  storage: createFakeStorage().storage,
  webBase: "http://localhost:5173",
  stage: "local",
  publish: async (evento) => console.log("EVENTO", JSON.stringify(evento)),
});

/** Adapta node:http a la app de Hono, entregando la identidad como lo haría el autorizador de API Gateway. */
const servir = (identidadDe: (h: Headers) => Promise<Identidad | null>) =>
  createServer(async (req, res) => {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
    const trozos: Buffer[] = [];
    for await (const t of req) trozos.push(t as Buffer);
    const conCuerpo = req.method !== "GET" && req.method !== "HEAD" && trozos.length > 0;
    const peticion = new Request(`http://localhost:${PUERTO}${req.url}`, { method: req.method, headers, body: conCuerpo ? Buffer.concat(trozos) : undefined });
    const r = await app.fetch(peticion, entornoConIdentidad(await identidadDe(headers)));
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
    console.log(`${req.method} ${req.url} -> ${r.status}`);
  }).listen(PUERTO, "127.0.0.1", () => console.log(`Listo en http://localhost:${PUERTO}`));

servir((h) => resolverSesion(sessions, leerTokenDeCookies({ headers: { cookie: h.get("cookie") ?? undefined } })));