CREATE TABLE "cuenta_por_solicitud" (
	"id_solicitud" uuid PRIMARY KEY NOT NULL,
	"id_usuario" uuid NOT NULL,
	"fecha_creacion" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cuenta_por_solicitud_id_usuario_unique" UNIQUE("id_usuario")
);
--> statement-breakpoint
ALTER TABLE "cuenta_por_solicitud" ADD CONSTRAINT "cuenta_por_solicitud_id_usuario_usuario_id_usuario_fk" FOREIGN KEY ("id_usuario") REFERENCES "public"."usuario"("id_usuario") ON DELETE no action ON UPDATE no action;