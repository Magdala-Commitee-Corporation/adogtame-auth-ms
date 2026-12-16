import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { Idempotencia } from "@adogtame/shared/events";
import type { SessionStore, SesionItem } from "../sessions.js";
import type { TokenItem, TokenStore } from "../tokens.js";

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

const DIAS_EVENTO_SEG = 7 * 24 * 60 * 60;

/**
 * `TokenStore` sobre la misma tabla (`TOKEN#hash`) y registro de eventos ya procesados (`EVENT#id`, TTL 7 días)
 * sin tocar Aurora: enviar un correo no debe despertar la base.
 */
export const createDynamoTokenStore = (
  tableName: string,
  client = DynamoDBDocumentClient.from(new DynamoDBClient({})),
): TokenStore & Idempotencia => ({
  async put(item) {
    await client.send(new PutCommand({ TableName: tableName, Item: item }));
  },
  async consumir(pk, tipo, ahoraSeg) {
    try {
      const r = await client.send(
        new DeleteCommand({
          TableName: tableName,
          Key: { pk },
          ConditionExpression: "attribute_exists(pk) AND tipo = :t AND expiraEn > :ahora",
          ExpressionAttributeValues: { ":t": tipo, ":ahora": ahoraSeg },
          ReturnValues: "ALL_OLD",
        }),
      );
      return r.Attributes as TokenItem | undefined;
    } catch (error) {
      if ((error as Error).name === "ConditionalCheckFailedException") return undefined;
      throw error;
    }
  },
  async listarPorUsuarioYTipo(idUsuario, tipo) {
    const claves: string[] = [];
    let siguiente: Record<string, unknown> | undefined;
    do {
      const r = await client.send(
        new QueryCommand({
          TableName: tableName,
          IndexName: "PorUsuario",
          KeyConditionExpression: "idUsuario = :u AND begins_with(tipoFecha, :t)",
          ExpressionAttributeValues: { ":u": idUsuario, ":t": `TOKEN#${tipo}#` },
          ExclusiveStartKey: siguiente,
        }),
      );
      for (const i of r.Items ?? []) claves.push(i.pk as string);
      siguiente = r.LastEvaluatedKey;
    } while (siguiente);
    return claves;
  },
  async delete(pk) {
    await client.send(new DeleteCommand({ TableName: tableName, Key: { pk } }));
  },
  async yaProcesado(idEvento) {
    const r = await client.send(new GetCommand({ TableName: tableName, Key: { pk: `EVENT#${idEvento}` }, ConsistentRead: true }));
    return !!r.Item;
  },
  async marcarProcesado(idEvento) {
    await client.send(
      new PutCommand({
        TableName: tableName,
        Item: { pk: `EVENT#${idEvento}`, expiraEn: Math.floor(Date.now() / 1000) + DIAS_EVENTO_SEG },
      }),
    );
  },
});
