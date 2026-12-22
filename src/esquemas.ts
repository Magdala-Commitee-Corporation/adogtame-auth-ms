/** Request bodies of the account routes. Strict: unknown fields (role, email in a profile edit, ...) are rejected (RN-04, RN-08). */
import { correoSchema } from "@adogtame/shared";
import { z } from "zod";
import { errorDeContrasena } from "./lib/password.js";
import { datosPersona } from "./users.js";

export const contrasenaSchema = z.string().superRefine((c, ctx) => {
  const error = errorDeContrasena(c);
  if (error) ctx.addIssue({ code: "custom", message: error });
});

const token = z.string().min(1, "El enlace no es válido.").max(200, "El enlace no es válido.");
const actual = z.string().min(1, "Ingresa tu contraseña actual.").max(200);

/** The web sends the person's fields flat plus `correo` and `contrasena`. */
export const registroSchema = datosPersona.extend({ correo: correoSchema, contrasena: contrasenaSchema }).strict();
export const tokenSchema = z.object({ token }).strict();
export const correoSolicitudSchema = z.object({ correo: correoSchema }).strict();
export const nuevaContrasenaSchema = z.object({ token, contrasena: contrasenaSchema }).strict();
export const cambiarContrasenaSchema = z.object({ contrasenaActual: actual, contrasenaNueva: contrasenaSchema }).strict();
export const cambiarCorreoSchema = z.object({ contrasenaActual: actual, correoNuevo: correoSchema }).strict();
