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
        aws: { profile: process.env.CI ? undefined : "bier-personal", region: "us-east-1" },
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

    // Base of the web app (links sent by email: /confirmar-correo, /restablecer-contrasena, ...).
    const webBase = `https://${base}`;

    // Parameters of other services and of infra, read at deploy time. They are optional: if the service
    // is not deployed yet this deploy still works and the routes that need it answer 503 at runtime.
    const paramsDe = async (path: string) => {
      const r = await aws.ssm.getParametersByPath({ path: `/adogtame/${$app.stage}/${path}`, withDecryption: false });
      return (name: string) => r.values[r.names.indexOf(`/adogtame/${$app.stage}/${path}/${name}`)] as string | undefined;
    };
    const requestsParam = await paramsDe("requests");
    const dogsParam = await paramsDe("dogs");
    const emailParam = await paramsDe("email");
    const requestsFn = requestsParam("internal-fn");
    const requestsFnArn = requestsParam("internal-fn-arn");
    const dogsFn = dogsParam("internal-fn");
    const dogsFnArn = dogsParam("internal-fn-arn");
    const rootParams = await aws.ssm.getParametersByPath({ path: `/adogtame/${$app.stage}`, withDecryption: false });
    const photosBucket = rootParams.values[rootParams.names.indexOf(`/adogtame/${$app.stage}/photos-bucket-name`)] as string | undefined;
    const invokePermissions = [
      ...(requestsFnArn ? [{ actions: ["lambda:InvokeFunction"], resources: [requestsFnArn] }] : []),
      ...(dogsFnArn ? [{ actions: ["lambda:InvokeFunction"], resources: [dogsFnArn] }] : []),
    ];
    const storagePermissions = photosBucket
      ? [{ actions: ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"], resources: [`arn:aws:s3:::${photosBucket}/*`] }]
      : [];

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
      environment: {
        STAGE: $app.stage,
        SESSIONS_TABLE: sessions.name,
        WEB_BASE_URL: webBase,
        AUTH_EVENTS_TOPIC_ARN: authEventsTopicArn,
        ...dbEnvironment,
      },
      // crearCuentaRefugio leaves its CorreoSolicitado events in the outbox and publishes them afterwards.
      permissions: [{ actions: ["sns:Publish"], resources: [authEventsTopicArn] }, ...dbPermissions],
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
          WEB_BASE_URL: webBase,
          PHOTOS_BUCKET: photosBucket ?? "",
          PHOTOS_DOMAIN: base,
          INTERNAL_FN_REQUESTS: requestsFn ?? "",
          INTERNAL_FN_DOGS: dogsFn ?? "",
          ...dbEnvironment,
        },
        permissions: [
          { actions: ["sns:Publish"], resources: [authEventsTopicArn] },
          ...dbPermissions,
          ...invokePermissions,
          ...storagePermissions,
        ],
      },
      { auth: { lambda: sessionAuthorizer.id } },
    );

    // Events (adog_ARCH.md §4.2): the Lambda is subscribed directly to the SNS topics (no queue, no polling, zero
    // idle cost). Lambda retries asynchronously twice and then sends the event to a DLQ (no consumer).
    // The consumer sends the emails (SES) and applies RescatistaAprobado (Aurora + sessions). In dev it logs the
    // links because SES is in sandbox (PLAN.md, Email).
    const emailSender = emailParam("sender");
    const emailIdentityArn = emailParam("identity-arn");
    const { suscribirFuncionASns } = await import("@adogtame/shared/sst");
    const events = suscribirFuncionASns({
      sst,
      aws,
      nombre: "Events",
      funcion: {
        handler: "src/handlers/events.handler",
        timeout: "60 seconds",
        link: [sessions],
        environment: {
          STAGE: $app.stage,
          SESSIONS_TABLE: sessions.name,
          EMAIL_SENDER: emailSender ?? `no-reply@${base}`,
          EMAIL_LOG_LINKS: $app.stage === "dev" ? "true" : "false",
          ...dbEnvironment,
        },
        permissions: [
          ...dbPermissions,
          ...(emailIdentityArn ? [{ actions: ["ses:SendEmail"], resources: [emailIdentityArn, emailIdentityArn.replace(/identity\/.*$/, "identity/*")] }] : []),
        ],
      },
      suscripciones: [
        { nombre: "Requests", topicArn: topicArn("requests"), tipos: ["RescatistaAprobado"] },
        { nombre: "Auth", topicArn: topicArn("auth"), tipos: ["CorreoSolicitado"] },
      ],
    });

    return { api: api.url, authorizerArn: authorizerFn.arn, internalFn: internalFn.name, eventsFunction: events.funcion.name, eventsDlq: events.dlq.url, sessionsTable: sessions.name, database: db ? "auth" : "none" };
  },
});
