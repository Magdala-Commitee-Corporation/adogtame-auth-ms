/**
 * Creates the first administrator in the `auth` database (ADO-26).
 *
 *   ADMIN_PASSWORD='<at least 12 chars>' npm run db:seed-admin -- <correo> <nombre> [stage]
 *
 * The password only comes from the environment and is never printed. Safe to repeat:
 * for an existing administrator it resets the password.
 */
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { createDataApiDb } from "../src/db/client.js";
import { crearAdministrador } from "../src/db/seed-admin.js";

const [correo, nombre, stage = "dev"] = process.argv.slice(2);
const contrasena = process.env.ADMIN_PASSWORD;
if (!correo || !nombre || !contrasena) {
  console.error("Usage: ADMIN_PASSWORD=... npm run db:seed-admin -- <correo> <nombre> [stage]");
  process.exit(1);
}

const ssm = new SSMClient({ region: "us-east-1" });
const param = async (name: string) =>
  (await ssm.send(new GetParameterCommand({ Name: `/adogtame/${stage}/db/${name}` }))).Parameter!.Value!;

const db = createDataApiDb({
  resourceArn: await param("cluster-arn"),
  secretArn: await param("secret-arn"),
  database: "auth",
});

const { idUsuario, creado } = await crearAdministrador(db, correo, nombre, contrasena);
console.log(`${creado ? "Administrator created" : "Administrator password reset"}: ${idUsuario} (${stage})`);
