import { ApiError, type DetalleError } from "@adogtame/shared";
import type { z } from "zod";

/**
 * Details per field. Unlike the shared `parsear`, an unknown key of a strict schema is reported with its own
 * name (`correo`, `rol`...) so the client can point at the field that cannot be sent.
 */
export const detallesDe = (error: z.ZodError, prefijosOmitidos: string[] = []): DetalleError[] =>
  error.issues.flatMap((i) => {
    const ruta = i.path.filter((p) => !prefijosOmitidos.includes(String(p))).map(String);
    if (i.code === "unrecognized_keys") {
      return i.keys.map((k) => ({ campo: [...ruta, k].join("."), mensaje: "Este campo no se puede enviar." }));
    }
    return [{ campo: ruta.join("."), mensaje: i.message }];
  });

export const parsearCampos = <S extends z.ZodType>(esquema: S, valor: unknown, prefijosOmitidos: string[] = []): z.output<S> => {
  const r = esquema.safeParse(valor);
  if (r.success) return r.data;
  throw new ApiError(400, "VALIDACION", "Revisa los datos ingresados.", detallesDe(r.error, prefijosOmitidos));
};
