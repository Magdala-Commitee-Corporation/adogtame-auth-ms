/** Profile photo (RF-09): stored with the shared storage adapter under `perfiles/<idUsuario>/`; the column keeps the key. */
import type { AlmacenamientoImagenes } from "@adogtame/shared/storage";
import { eq } from "drizzle-orm";
import type { Db } from "./db/client.js";
import { persona, refugio } from "./db/schema.js";

const PREFIJO = "perfiles/";

/** Validates and stores the image (max 2 MB, jpeg/png/webp by magic bytes, metadata stripped) and replaces the previous one. */
export const guardarFotoDePerfil = async (
  db: Db,
  almacenamiento: AlmacenamientoImagenes,
  idUsuario: string,
  tipo: "persona" | "refugio",
  bytes: Uint8Array,
): Promise<string> => {
  const tabla = tipo === "persona" ? persona : refugio;
  const [actual] = await db.select({ foto: tabla.fotoPerfilUrl }).from(tabla).where(eq(tabla.idUsuario, idUsuario));
  const { clave: temporal } = await almacenamiento.subirTemporal(bytes);
  const clave = await almacenamiento.promover(temporal, `${PREFIJO}${idUsuario}`);
  await db.update(tabla).set({ fotoPerfilUrl: clave }).where(eq(tabla.idUsuario, idUsuario));
  // The old photo is only removed if it is one of ours (a shelter may arrive with a key from its request).
  if (actual?.foto?.startsWith(PREFIJO) && actual.foto !== clave) await almacenamiento.eliminar(actual.foto).catch(() => undefined);
  return clave;
};
