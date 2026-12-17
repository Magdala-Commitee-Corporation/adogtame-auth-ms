/**
 * Auth en local, sin AWS ni Docker: PostgreSQL embebido (PGlite) con las migraciones reales.
 *   npx tsx local-run.ts               aislado: Requests y Dogs simulados (API client)
 *   npx tsx local-run.ts --conectado   con los otros tres servicios encendidos (web local)
 * Sustituidos: DynamoDB (sesiones y enlaces en memoria), S3 (fotos en memoria) y SNS/SES (en la consola).
 * La sesión es real: cookie `adog_sesion` validada con `resolverSesion`, igual que el autorizador.
 * Los enlaces de correo salen en la consola. Los datos se pierden al cerrar.
 */
import { createServer } from "node:http";
import type { Identidad } from "@adogtame/shared";
import { type Servicio, SERVICIOS } from "@adogtame/shared/contracts";
import type { EventoSalida } from "@adogtame/shared/events";
import { crearClienteInterno, type RespuestaInterna } from "@adogtame/shared/internal";
import { crearAlmacenamientoS3 } from "@adogtame/shared/storage";
import { entornoConIdentidad } from "@adogtame/shared/testing";
import type { SQSEvent } from "aws-lambda";
import { createApp } from "./src/app.js";
import { crearConsumidor } from "./src/consumer.js";
import { crearListadorDogs, crearVerificadorRequests } from "./src/contexto.js";
import { crearAdministrador } from "./src/db/seed-admin.js";
import { crearInternal } from "./src/internal.js";
import { publishPending } from "./src/lib/outbox.js";
import { leerTokenDeCookies, resolverSesion } from "./src/sessions.js";
import { createFakeDogs, createFakeRequests, createMemorySessionStore, createMemoryTokenStore, createTestDb } from "./test/helpers.js";

const PUERTO = Number(process.env.PORT ?? 3001);

// ---------- Conexión con los demás `local-run.ts` (solo con --conectado) ----------

const CONECTADO = process.argv.includes("--conectado");
const PUERTOS: Record<Servicio, number> = { auth: 3001, dogs: 3002, requests: 3003, recommendation: 3004 };
const enviar = async (servicio: Servicio, ruta: string, cuerpo: unknown, signal?: AbortSignal) => {
  const r = await fetch(`http://127.0.0.1:${PUERTOS[servicio]}${ruta}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(cuerpo),
    signal,
  });
  if (!r.ok) throw new Error(`${servicio} respondió ${r.status}`);
  return r.json();
};
/** El mismo cliente interno de producción; solo cambia la invocación de Lambda por HTTP local. */
const clienteDe = <S extends Servicio>(servicio: S) =>
  crearClienteInterno(servicio, {
    llamante: "auth",
    funcion: () => servicio,
    invocar: (_, carga, signal) => enviar(servicio, "/_local/interno", carga, signal) as Promise<RespuestaInterna>,
  });
/** Correos enviados, para que `poblar:local` (adogtame-web) active sus cuentas sin copiar enlaces de la consola. */
const correos: EventoSalida[] = [];
/** Hace de SNS: muestra cada evento y lo entrega a los demás servicios. Los correos solo se muestran. */
const publicar = async (evento: EventoSalida) => {
  console.log("EVENTO", JSON.stringify(evento));
  if (evento.tipo === "CorreoSolicitado") correos.push(evento);
  if (!CONECTADO || evento.tipo === "CorreoSolicitado") return;
  for (const s of SERVICIOS.filter((x) => x !== "auth"))
    await enviar(s, "/_local/eventos", evento).catch((e) => console.log(`AVISO ${evento.tipo} no llegó a ${s}: ${e.message}`));
};

/** Hace de S3, en memoria. La validación y las claves son las del adaptador real. */
const fotos = new Map<string, Uint8Array>();
const almacenFotos = crearAlmacenamientoS3({
  bucket: "local",
  dominio: "localhost:5173",
  cliente: {
    send: async ({ input }: { input: { Key: string; Body?: Uint8Array; CopySource?: string } }) => {
      if (input.Body) return void fotos.set(input.Key, input.Body);
      if (!input.CopySource) return void fotos.delete(input.Key);
      const origen = fotos.get(input.CopySource.replace("local/", ""));
      if (!origen) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
      fotos.set(input.Key, origen);
    },
  } as never,
});

// ---------- Servicio ----------

const db = await createTestDb();
const { store: sessions } = createMemorySessionStore();
const tokens = createMemoryTokenStore().store;
const webBase = "http://localhost:5173";

// Cuenta solo para esta base temporal.
await crearAdministrador(db, "admin@example.com", "Admin Local", "AdminLocal1234");

const app = createApp({
  db,
  sessions,
  tokens,
  requests: CONECTADO ? crearVerificadorRequests(clienteDe("requests")) : createFakeRequests().requests,
  dogs: CONECTADO ? crearListadorDogs(clienteDe("dogs")) : createFakeDogs().dogs,
  storage: almacenFotos,
  webBase,
  stage: "local",
  publish: publicar,
});

const operaciones = crearInternal({ db, sessions, tokens, webBase });
/** Tras cada operación envía los eventos que dejó (el correo de `crearCuentaRefugio`), como `handlers/internal.ts`. */
const interno = async (cuerpo: string) => {
  const r = await operaciones(JSON.parse(cuerpo));
  await publishPending(db, publicar);
  return r;
};

const procesados = new Set<string>();
const consumidor = crearConsumidor({
  db,
  sessions,
  correo: { enviar: async () => undefined }, // los correos ya salen en la consola al publicarse
  eventos: { yaProcesado: async (id) => procesados.has(id), marcarProcesado: async (id) => void procesados.add(id) },
});
/** Aplica un evento con el consumidor real; si falla lanza, y quien lo publicó lo avisa. */
const recibir = async (cuerpo: string) => {
  const r = await consumidor({ Records: [{ messageId: "local", body: cuerpo }] } as SQSEvent);
  if (r.batchItemFailures.length) throw new Error("falló el evento");
  return {};
};

const identidadDe = (h: Headers): Promise<Identidad | null> =>
  resolverSesion(sessions, leerTokenDeCookies({ headers: { cookie: h.get("cookie") ?? undefined } }));

createServer(async (req, res) => {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (v) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  const trozos: Buffer[] = [];
  for await (const t of req) trozos.push(t as Buffer);
  const cuerpo = Buffer.concat(trozos);
  const ruta = req.url ?? "/";
  const responder = (estado: number, datos: unknown) => void res.writeHead(estado, { "content-type": "application/json" }).end(JSON.stringify(datos));
  try {
    if (ruta.startsWith("/fotos/")) {
      const foto = fotos.get(ruta.slice("/fotos/".length));
      return void (foto ? res.writeHead(200, { "content-type": `image/${ruta.split(".").pop()!.replace("jpg", "jpeg")}` }).end(foto) : responder(404, {}));
    }
    // Lo que en AWS son las funciones `Internal` y `Events`.
    if (CONECTADO && ruta === "/_local/interno") return responder(200, await interno(cuerpo.toString()));
    if (CONECTADO && ruta === "/_local/correos") return responder(200, correos);
    if (CONECTADO && ruta === "/_local/eventos") return responder(200, await recibir(cuerpo.toString()));
    const conCuerpo = req.method !== "GET" && req.method !== "HEAD" && cuerpo.length > 0;
    const peticion = new Request(`http://localhost:${PUERTO}${ruta}`, { method: req.method, headers, body: conCuerpo ? cuerpo : undefined });
    const r = await app.fetch(peticion, entornoConIdentidad(await identidadDe(headers)));
    res.writeHead(r.status, Object.fromEntries(r.headers)).end(Buffer.from(await r.arrayBuffer()));
    console.log(`${req.method} ${ruta} -> ${r.status}`);
  } catch (error) {
    console.error(`${req.method} ${ruta} -> 502`, error);
    responder(502, { codigo: "DEPENDENCIA_NO_DISPONIBLE", mensaje: "Un servicio local no responde. Revisa que los cuatro estén encendidos." });
  }
}).listen(PUERTO, "127.0.0.1", () => console.log(`Listo en http://localhost:${PUERTO}${CONECTADO ? " (conectado)" : ""}`));