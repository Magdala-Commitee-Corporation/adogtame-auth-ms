/// <reference path="./.sst/platform/config.d.ts" />

const ROOT_DOMAIN = "vieerr.xyz";
const SERVICE = "auth";

export default $config({
  app(input) {
    return {
      name: "adogtame-auth",
      removal: input?.stage === "prod" ? "retain" : "remove",
      protect: input?.stage === "prod",
      home: "aws",
      providers: {
        aws: { profile: "bier-personal", region: "us-east-1" },
      },
    };
  },
  async run() {
    const isProd = $app.stage === "prod";
    const base = isProd ? `adogtame.${ROOT_DOMAIN}` : `${$app.stage}.adogtame.${ROOT_DOMAIN}`;

    const api = new sst.aws.ApiGatewayV2("Api", {
      domain: { name: `${SERVICE}-api.${base}`, dns: sst.aws.dns() },
      transform: {
        // RNF-23: 50 requests/s with bursts of 100; API Gateway answers 429 above that.
        stage: (args) => {
          args.defaultRouteSettings = {
            ...args.defaultRouteSettings,
            throttlingRateLimit: 50,
            throttlingBurstLimit: 100,
          };
        },
      },
    });

    const topicArn = (publisher: string) =>
      aws.ssm.getParameterOutput({
        name: `/adogtame/${$app.stage}/topics/${publisher}-events-arn`,
      }).value;

    // Aurora cluster from adogtame-infra, only in the stages that have it
    // (adog_ARCH.md §3.6). Without it the API answers DEPENDENCIA_NO_DISPONIBLE.
    const dbParams = await aws.ssm.getParametersByPath({ path: `/adogtame/${$app.stage}/db`, withDecryption: false });
    const dbParam = (name: string) => dbParams.values[dbParams.names.indexOf(`/adogtame/${$app.stage}/db/${name}`)];
    const db = dbParams.names.length ? { clusterArn: dbParam("cluster-arn"), secretArn: dbParam("secret-arn") } : undefined;

    // Sessions and email tokens (adog_MS.md §3.2): looked up by hash, cleaned by TTL.
    const sessions = new sst.aws.Dynamo("Sessions", {
      fields: { pk: "string", idUsuario: "string", tipoFecha: "string" },
      primaryIndex: { hashKey: "pk" },
      globalIndexes: { PorUsuario: { hashKey: "idUsuario", rangeKey: "tipoFecha" } },
      ttl: "expiraEn",
    });

    const authEventsTopicArn = topicArn("auth");

    const dbPermissions = db
      ? [
          {
            actions: [
              "rds-data:ExecuteStatement",
              "rds-data:BatchExecuteStatement",
              "rds-data:BeginTransaction",
              "rds-data:CommitTransaction",
              "rds-data:RollbackTransaction",
            ],
            resources: [db.clusterArn],
          },
          { actions: ["secretsmanager:GetSecretValue"], resources: [db.secretArn] },
        ]
      : [];
    const dbEnvironment = {
      DB_NAME: "auth",
      DB_RESOURCE_ARN: db?.clusterArn ?? "",
      DB_SECRET_ARN: db?.secretArn ?? "",
    };

    // Session authorizer (ADO-18). It always authorizes and hands the identity to the route
    // (empty strings for a visitor). It only reads DynamoDB, so it never wakes Aurora.
    // Every service attaches it from its ARN in SSM (see the README of @adogtame/shared).
    const authorizerFn = new sst.aws.Function("Authorizer", {
      handler: "src/handlers/authorizer.handler",
      timeout: "10 seconds",
      link: [sessions],
      environment: { SESSIONS_TABLE: sessions.name },
    });
    // No identity source and no cache: API Gateway runs it on every request, with or without cookie.
    const sessionAuthorizer = api.addAuthorizer({
      name: "Session",
      lambda: { function: authorizerFn.arn, identitySources: [], ttl: "0 seconds", payload: "2.0", response: "simple" },
    });
    new aws.ssm.Parameter("AuthorizerArn", {
      name: `/adogtame/${$app.stage}/auth/authorizer-arn`,
      type: "String",
      value: authorizerFn.arn,
    });

    // Internal operations (adog_MS.md §3.4): invoked by the other services, not behind API Gateway.
    const internalFn = new sst.aws.Function("Internal", {
      handler: "src/handlers/internal.handler",
      timeout: "30 seconds",
      link: [sessions],
      environment: { STAGE: $app.stage, SESSIONS_TABLE: sessions.name, ...dbEnvironment },
      permissions: dbPermissions,
    });
    new aws.ssm.Parameter("InternalFunctionName", {
      name: `/adogtame/${$app.stage}/auth/internal-fn`,
      type: "String",
      value: internalFn.name,
    });
    new aws.ssm.Parameter("InternalFunctionArn", {
      name: `/adogtame/${$app.stage}/auth/internal-fn-arn`,
      type: "String",
      value: internalFn.arn,
    });

    // One function for the whole HTTP API (Hono). Public functions: 30 s (adog_ARCH.md §4.4).
    api.route(
      "$default",
      {
        handler: "src/handlers/api.handler",
        timeout: "30 seconds",
        link: [sessions],
        environment: {
          STAGE: $app.stage,
          SESSIONS_TABLE: sessions.name,
          AUTH_EVENTS_TOPIC_ARN: authEventsTopicArn,
          ...dbEnvironment,
        },
        permissions: [{ actions: ["sns:Publish"], resources: [authEventsTopicArn] }, ...dbPermissions],
      },
      { auth: { lambda: sessionAuthorizer.id } },
    );

    // Events (adog_ARCH.md §4.2): one queue per consumer, DLQ after 5 attempts.
    // Consumers time out at 60 s; SQS hides a message for 6x that time.

    const eventsDlq = new sst.aws.Queue("EventsDlq");
    const events = new sst.aws.Queue("Events", {
      visibilityTimeout: "6 minutes",
      dlq: { queue: eventsDlq.arn, retry: 5 },
    });
    events.subscribe({ handler: "src/handlers/events.handler", timeout: "60 seconds" });
    sst.aws.SnsTopic.get("RequestsEvents", topicArn("requests")).subscribeQueue("RequestsEventsToQueue", events, {
      filter: { tipo: ["RescatistaAprobado"] },
    });
    sst.aws.SnsTopic.get("AuthEvents", topicArn("auth")).subscribeQueue("AuthEventsToQueue", events, {
      filter: { tipo: ["CorreoSolicitado"] },
    });

    return { api: api.url, authorizerArn: authorizerFn.arn, internalFn: internalFn.name, eventsQueue: events.url, eventsDlq: eventsDlq.url, sessionsTable: sessions.name, database: db ? "auth" : "none" };
  },
});
