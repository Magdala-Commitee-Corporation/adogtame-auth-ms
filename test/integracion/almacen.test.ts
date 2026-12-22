/**
 * Integración del almacén real de sesiones y enlaces (`src/lib/dynamo-sessions.ts`) con DynamoDB Local
 * (`compose.yaml`). La tabla repite la de `sst.config.ts`: si cambia allí, hay que cambiarla aquí.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { setTimeout as esperar } from "node:timers/promises";
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, ListTablesCommand, waitUntilTableExists } from "@aws-sdk/client-dynamodb";
import type { Identidad } from "@adogtame/shared";
import { createDynamoSessionStore, createDynamoTokenStore } from "../../src/lib/dynamo-sessions.js";
import { actualizarRolDeSesiones, cerrarSesion, cerrarTodasLasSesiones, claveSesion, crearSesion, resolverSesion } from "../../src/sessions.js";
import { consumirEnlace, emitirEnlace } from "../../src/tokens.js";

// Se detiene antes de cualquier llamada si la base no es local.
const endpoint = process.env.AWS_ENDPOINT_URL_DYNAMODB;
if (!endpoint || !["localhost", "127.0.0.1"].includes(new URL(endpoint).hostname)) {
  throw new Error(`Las pruebas de integración solo corren contra DynamoDB local; endpoint: ${endpoint ?? "sin definir"}`);
}

const tabla = `auth-it-${Date.now()}`;
const admin = new DynamoDBClient({ endpoint });
// Sin cliente explícito: se prueba la misma configuración que usa la Lambda.
const sesiones = createDynamoSessionStore(tabla);
const enlaces = createDynamoTokenStore(tabla);

const miembro = (idUsuario: string): Identidad => ({ idUsuario, rol: "MIEMBRO", idPersona: idUsuario, idRefugio: null });

/** El contenedor puede tardar unos segundos en aceptar peticiones. */
const esperarBase = async () => {
  for (let intento = 1; ; intento++) {
    try {
      await admin.send(new ListTablesCommand({}));
      return;
    } catch (error) {
      if (intento === 30) throw error;
      await esperar(1000);
    }
  }
};

before(async () => {
  await esperarBase();
  await admin.send(
    new CreateTableCommand({
      TableName: tabla,
      BillingMode: "PAY_PER_REQUEST",
      AttributeDefinitions: [
        { AttributeName: "pk", AttributeType: "S" },
        { AttributeName: "idUsuario", AttributeType: "S" },
        { AttributeName: "tipoFecha", AttributeType: "S" },
      ],
      KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }],
      GlobalSecondaryIndexes: [
        {
          IndexName: "PorUsuario",
          KeySchema: [
            { AttributeName: "idUsuario", KeyType: "HASH" },
            { AttributeName: "tipoFecha", KeyType: "RANGE" },
          ],
          Projection: { ProjectionType: "ALL" },
        },
      ],
    }),
  );
  await waitUntilTableExists({ client: admin, maxWaitTime: 30 }, { TableName: tabla });
});

after(async () => {
  await admin.send(new DeleteTableCommand({ TableName: tabla }));
  admin.destroy();
});

describe("sesiones en DynamoDB", () => {
  test("crea, resuelve y cierra una sesión", async () => {
    const token = await crearSesion(sesiones, miembro("u-1"));
    assert.deepEqual(await resolverSesion(sesiones, token), miembro("u-1"));
    await cerrarSesion(sesiones, token);
    await cerrarSesion(sesiones, token);
    assert.equal(await resolverSesion(sesiones, token), null);
  });

  test("renueva la actividad y no crea sesiones que no existen", async () => {
    const inicio = new Date();
    const token = await crearSesion(sesiones, miembro("u-2"), inicio);
    const despues = new Date(inicio.getTime() + 5 * 60_000);
    assert.ok(await resolverSesion(sesiones, token, despues));
    assert.equal((await sesiones.get(claveSesion(token)))?.ultimaActividad, despues.toISOString());

    await sesiones.touch("SESSION#no-existe", despues.toISOString(), 0);
    await sesiones.actualizarRol("SESSION#no-existe", { rol: "RESCATISTA", idPersona: null, idRefugio: null });
    assert.equal(await sesiones.get("SESSION#no-existe"), undefined);
  });

  test("cambia el rol y cierra todas las sesiones de un usuario sin tocar las de otro", async () => {
    const a = await crearSesion(sesiones, miembro("u-3"), new Date("2030-01-01T00:00:00.000Z"));
    const b = await crearSesion(sesiones, miembro("u-3"), new Date("2030-01-01T00:00:01.000Z"));
    const ajena = await crearSesion(sesiones, miembro("u-4"));

    assert.equal(await actualizarRolDeSesiones(sesiones, "u-3", { rol: "RESCATISTA", idPersona: "u-3", idRefugio: null }), 2);
    assert.equal((await sesiones.get(claveSesion(a)))?.rol, "RESCATISTA");

    assert.equal(await cerrarTodasLasSesiones(sesiones, "u-3", claveSesion(b)), 1);
    assert.equal(await sesiones.get(claveSesion(a)), undefined);
    assert.ok(await sesiones.get(claveSesion(b)));
    assert.ok(await sesiones.get(claveSesion(ajena)));
  });
});

describe("enlaces de correo en DynamoDB", () => {
  const conflicto = { codigo: "CONFLICTO" };

  test("el enlace se usa una sola vez y solo para su tipo", async () => {
    const token = await emitirEnlace(enlaces, { idUsuario: "u-5", tipo: "confirmarCorreo" });
    await assert.rejects(consumirEnlace(enlaces, token, "restablecerContrasena"), conflicto);
    assert.equal((await consumirEnlace(enlaces, token, "confirmarCorreo")).idUsuario, "u-5");
    await assert.rejects(consumirEnlace(enlaces, token, "confirmarCorreo"), conflicto);
  });

  test("dos usos simultáneos: solo uno gana", async () => {
    const token = await emitirEnlace(enlaces, { idUsuario: "u-6", tipo: "definirContrasena" });
    const usos = await Promise.allSettled([1, 2].map(() => consumirEnlace(enlaces, token, "definirContrasena")));
    assert.deepEqual(usos.map((u) => u.status).sort(), ["fulfilled", "rejected"]);
  });

  test("emitir invalida el anterior del mismo tipo y un enlace caducado no sirve", async () => {
    const primero = await emitirEnlace(enlaces, { idUsuario: "u-7", tipo: "restablecerContrasena" });
    const segundo = await emitirEnlace(enlaces, { idUsuario: "u-7", tipo: "restablecerContrasena" });
    await assert.rejects(consumirEnlace(enlaces, primero, "restablecerContrasena"), conflicto);
    const tarde = new Date(Date.now() + 11 * 60_000);
    await assert.rejects(consumirEnlace(enlaces, segundo, "restablecerContrasena", tarde), conflicto);
  });

  test("registra los eventos ya procesados", async () => {
    assert.equal(await enlaces.yaProcesado("e-1"), false);
    await enlaces.marcarProcesado("e-1");
    assert.equal(await enlaces.yaProcesado("e-1"), true);
  });
});
