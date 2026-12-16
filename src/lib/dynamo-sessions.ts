import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { SessionStore, SesionItem } from "../sessions.js";

/** `SessionStore` sobre la tabla `Sessions` (clave `pk`, índice `PorUsuario`). */
export const createDynamoSessionStore = (tableName: string, client = DynamoDBDocumentClient.from(new DynamoDBClient({}))): SessionStore => ({
  async get(pk) {
    // Lectura fuertemente consistente: una sesión cerrada no debe volver a validarse.
    const r = await client.send(new GetCommand({ TableName: tableName, Key: { pk }, ConsistentRead: true }));
    return r.Item as SesionItem | undefined;
  },
  async put(item) {
    await client.send(new PutCommand({ TableName: tableName, Item: item }));
  },
  async touch(pk, ultimaActividad, expiraEn) {
    try {
      await client.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { pk },
          UpdateExpression: "SET ultimaActividad = :u, expiraEn = :e",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: { ":u": ultimaActividad, ":e": expiraEn },
        }),
      );
    } catch (error) {
      if ((error as Error).name !== "ConditionalCheckFailedException") throw error;
    }
  },
  async delete(pk) {
    await client.send(new DeleteCommand({ TableName: tableName, Key: { pk } }));
  },
  async listarPorUsuario(idUsuario) {
    const claves: string[] = [];
    let siguiente: Record<string, unknown> | undefined;
    do {
      const r = await client.send(
        new QueryCommand({
          TableName: tableName,
          IndexName: "PorUsuario",
          KeyConditionExpression: "idUsuario = :u AND begins_with(tipoFecha, :t)",
          ExpressionAttributeValues: { ":u": idUsuario, ":t": "SESION#" },
          ExclusiveStartKey: siguiente,
        }),
      );
      for (const i of r.Items ?? []) claves.push(i.pk as string);
      siguiente = r.LastEvaluatedKey;
    } while (siguiente);
    return claves;
  },
  async actualizarRol(pk, { rol, idPersona, idRefugio }) {
    try {
      await client.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { pk },
          UpdateExpression: "SET rol = :r, idPersona = :p, idRefugio = :f",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: { ":r": rol, ":p": idPersona, ":f": idRefugio },
        }),
      );
    } catch (error) {
      if ((error as Error).name !== "ConditionalCheckFailedException") throw error;
    }
  },
});
