import { NestFactory } from "@nestjs/core";
import { NestExpressApplication }  from "@nestjs/platform-express";
import { SwaggerModule, DocumentBuilder, OpenAPIObject } from "@nestjs/swagger";
import { AppModule, ObserveInstrument } from "./app.module";
import { createProxyMiddleware } from "http-proxy-middleware";
import { ConfigService } from "@nestjs/config";
import { SwaggerService } from "./swagger/swagger.service";
import { LogLevel, Logger, NestApplicationOptions, VersioningType } from "@nestjs/common";
import { ConsoleLoggerService } from "./console-logger/console-logger.service";
import { HttpService } from "@nestjs/axios";
import { AxiosRequestConfig } from "axios";
import { MS_30_MIN, joinOnlyStrings, promisePipe } from "./utils";
import { RedisCacheService } from "./redis-cache/redis-cache.service";
import { Request, Response, NextFunction } from "express";
import { swaggerDescription } from "./swagger-description";
import { fixRequestBody } from "http-proxy-middleware";
import { createGatewayRuntime } from "@graphql-hive/gateway";
import { fixRequestBodyAndAuthHeader } from "./proxy-to-old-api/fix-request-body-and-auth-header";
import { IncomingMessage, Server, ServerResponse } from "http";
import { useResponseCache } from "@graphql-yoga/plugin-response-cache";
import { parse, visit } from "graphql";
import * as fs from "fs";
import * as path from "path";
import axiosRetry from "axios-retry";
import { Redis } from "ioredis";
import { createRedisCache } from "@envelop/response-cache-redis";

type App = NestExpressApplication<Server<typeof IncomingMessage, typeof ServerResponse>>;

export const createApp = (useLogger = true): Promise<App> => promisePipe(
	create(useLogger),
	configure,
	addLogger(useLogger),
	addAxiosRetry(useLogger),
	addSwagger,
	addGraphql,
	addOldApiBwCompatibility,
)(useLogger);

const create = (useLogger: boolean) => async (): Promise<App> => {
	const appOptions: NestApplicationOptions = {
		cors: true,
		instrument: ObserveInstrument
	};
	if (!useLogger) {
		appOptions.logger = false;
	}
	return NestFactory.create<NestExpressApplication>(AppModule, appOptions);
};

const configure = async (app: App) => {
	app.enableShutdownHooks();
	app.enableVersioning({
		type: VersioningType.HEADER,
		header: "API-Version",
	});
	app.useBodyParser("json", { limit: "10mb" });
	app.useStaticAssets("static");
	const server = app.getHttpServer();
	// Allow 10 minutes to receive the complete request body.
	server.requestTimeout = 10 * 60 * 1000;
	return app;
};

const addLogger = (useLogger: boolean) => (app: App) => {
	const logLevels = (process.env.LOG_LEVELS || "fatal,error,warn,log,verbose,debug").split(",");
	const logger = app.get(ConsoleLoggerService);
	if (!useLogger) {
		app.useLogger(false);
	} else {
		app.useLogger(logger);
		app.useLogger(logLevels as LogLevel[]);
		logOutgoingRequests(app.get(HttpService));
	}
	return app;
};

const addSwagger = async (app: App) => {
	const configService = app.get(ConfigService);
	const document = SwaggerModule.createDocument(app, new DocumentBuilder()
		.setTitle("Laji API")
		.addServer(configService.get("SELF_HOST") as string)
		.setDescription(swaggerDescription)
		.setVersion("1")
		.addBearerAuth({ type: "http", description: "Access token" }, "Access token")
		.addApiKey({
			type: "apiKey",
			name: "Accept-Language",
			in: "header",
			description: "Sets the 'Accept-Language' header. One of 'fi', 'sv,' 'en'. Defaults to 'en'."
		}, "Lang")
		.addApiKey({ type: "apiKey", name: "Person-Token", in: "header" }, "Person token")
		.addGlobalResponse(
			createErrorResponseSwaggerForStatus(400),
			createErrorResponseSwaggerForStatus(401),
			createErrorResponseSwaggerForStatus(403),
			createErrorResponseSwaggerForStatus(404),
			createErrorResponseSwaggerForStatus(406),
			createErrorResponseSwaggerForStatus(422),
			createErrorResponseSwaggerForStatus(500)
		)
		.build(),
	// The default factory appends the version (e.g. "_1") to ids of methods with @Version, but we want stable ids.
	{ operationIdFactory: (controllerKey, methodKey) => `${controllerKey}_${methodKey}` }
	);

	// These need to be initialized before SwaggerService can patch the document.
	await app.get(RedisCacheService).onModuleInit();
	await app.get(SwaggerService).warmup();

	const logger = app.get(ConsoleLoggerService);

	let patchedDocument: OpenAPIObject;
	try {
		patchedDocument = await app.get(SwaggerService).patchMutably(document);
	} catch (e) {
		logger.error("Patching swagger failed!", e.stack);
	}

	setInterval(async () => {
		try {
			patchedDocument = await app.get(SwaggerService).patchMutably(document);
		} catch (e) {
			logger.error("Patching swagger failed!");
		}
	}, MS_30_MIN);

	// Redirect from / to /openapi is done by AppController.
	SwaggerModule.setup("openapi", app, () => patchedDocument, {
		customSiteTitle: "Laji API" + (configService.get("STAGING") === "true" ? " (STAGING)" : ""),
		customCssUrl: "/swagger.css",
		swaggerOptions: {
			persistAuthorization: true,
			docExpansion: "none",
			tagsSorter: "alpha",
			operationsSorter: "alpha",
			tryItOutEnabled: true,
			requestInterceptor: (req: any) => {
				req.headers["API-Version"] = "1";
				return req;
			}
		},
		patchDocumentOnRequest: () => patchedDocument
	});
	return app;
};

const addGraphql = (app: App) => {
	const configService = app.get(ConfigService);
	const OLD_GRAPHQL_PORT = configService.get("OLD_GRAPHQL_PORT");

	const oldGraphqlProxy = createProxyMiddleware({
		target: `http://127.0.0.1:${OLD_GRAPHQL_PORT}/v0/graphql`,
		changeOrigin: true,
		on: {
			proxyReq: fixRequestBodyAndAuthHeader
		},
	});

	// Backward compatibity with old API graphql.
	app.use("/graphql", (req: any, res: any, next: any) => {
		if (req.body?.operationName === "IntrospectionQuery") {
			return next();
		}
		if (req.headers["api-version"] !== "1" && req.method === "POST") {
			return oldGraphqlProxy(req, res, next);
		}
		next();
	});

	const extractFieldsWithPersonTokenArgFromSDL = () => {
		const schemaPath = path.join(__dirname, "../schema.graphql");
		const sdl = fs.readFileSync(schemaPath, "utf-8");
		const document = parse(sdl);
		const privateFields = [] as string[];
		visit(document, {
			FieldDefinition: (node) => {
				const { arguments: args } = node;
				if (!args?.length) {
					return;
				}

				const hasPersonTokenArg = args.some(arg =>
					arg.name.value === "Person_Token"
				);

				if (hasPersonTokenArg) {
					privateFields.push(node.name.value);
				}
			}
		});

		return privateFields;
	};

	const FIELDS_WITH_PERSON_TOKEN_ARG = extractFieldsWithPersonTokenArgFromSDL();

	const cache = app.get(RedisCacheService);

	app.use("/graphql", createGatewayRuntime({
		supergraph: "./schema.graphql",
		propagateHeaders: {
			fromClientToSubgraphs({ request }) {
				return {
					authorization: request.headers.get("authorization"),
					"person-token": request.headers.get("person-token"),
					"api-version": request.headers.get("api-version"),
					"accept-language": request.headers.get("accept-language")
				};
			},
		},
		inboundInflightRequestDeduplication: true,
		cache: {
			set: async (key, value, { ttl } = {}) => {
				void cache.set(key, value, typeof ttl === "number" ? ttl * 1000 : undefined);
			},
			get: async (key) => {
				return cache.get(key);
			},
			delete: async (key) => {
				await cache.del(key);
				return true;
			},
			getKeysByPrefix: (prefix) => {
				return cache.getKeysByPrefix(prefix);
			}
		},
		plugins: () => [
			useResponseCache({
				ttl: 60_000,
				cache: createRedisCache({
					redis: new Redis(`redis://${configService.get("REDIS_URL") || "localhost:6379"}`)
				}),
				session: (request) => {
					return JSON.stringify({
						lang: request.headers.get("accept-language") ?? "en",
						personToken: request.headers.get("person-token") ?? "",
						authorization: request.headers.get("authorization") ?? "",
					});
				},
				buildResponseCacheKey: ({
					documentString,
					variableValues,
					operationName,
					sessionId
				}) => {
					const parsedSession = sessionId
						? JSON.parse(sessionId)
						: { lang: "en", personToken: "" };
					const { lang, personToken, authorization } = parsedSession;
					const accessToken = authorization.replace("Bearer ", "").replace("bearer ", "");
					const isPersonal = personToken
						&& FIELDS_WITH_PERSON_TOKEN_ARG.some(privateField => documentString.includes(privateField));
					const scopeKey = isPersonal
						? `${accessToken}:${lang}:${personToken}`
						: `${accessToken}:${lang}`;
					return JSON.stringify({
						query: documentString,
						vars: variableValues,
						op: operationName,
						scope: scopeKey
					});
				}
			})
		],
	}));
	return app;
};

const addOldApiBwCompatibility = (app: App) => {
	const configService = app.get(ConfigService);

	const port = configService.get("PORT") || 3005;

	app.use("/v0", (req: Request, res: Response, next: NextFunction) => {
		if (req.headers["api-version"] === "1") {
			return res.status(422).send(
				"Shouldn't use '/v0' in path when using API-Version: 1. " +
				`Use ${configService.get("MAIL_API_BASE")}${req.originalUrl} instead.`
			);
		}
		next();
	});

	// // ProxyToOldApiService handles redirection to old API. We just check that people don't try to access the new API with API-Version: 1.
	app.use("/v0", createProxyMiddleware({
		target: `http://127.0.0.1:${port}`,
		pathRewrite: {
			"^/v0": "",
		},
		on: {
			proxyReq: fixRequestBody
		},
	}));

	// Redirect from the old Swagger explorer to the new.
	app.use("/explorer", createProxyMiddleware({
		target: `http://127.0.0.1:${port}`
	}));

	// Backward compatibity to old API signature of form permissions.
	app.use("/formPermissions", createProxyMiddleware({
		target: `http://127.0.0.1:${port}/form-permissions`,
		pathRewrite: function (path: string, req: Request) {
			if (req.headers["api-version"] === "1") {
				// eslint-disable-next-line max-len
				throw "/formPermissions is deprecated for API V1. Use /form-permissions instead";
			}
			return path;
		}
	}));

	// Backward compatibity to old API signature of checklist versions.
	app.use("/checklistVersions", createProxyMiddleware({
		target: `http://127.0.0.1:${port}/checklist-versions`,
		pathRewrite: function (path: string, req: Request) {
			if (req.headers["api-version"] === "1") {
				// eslint-disable-next-line max-len
				throw "/checklistVersions is deprecated for API V1. Use /checklist-versions instead";
			}
			return path;
		}
	}));

	// Backward compatibity to old API signature of checklist versions.
	app.use("/api-users", createProxyMiddleware({
		target: `http://127.0.0.1:${port}/api-user`,
		pathRewrite: function (path: string, req: Request) {
			if (req.headers["api-version"] === "1") {
				// eslint-disable-next-line max-len
				throw "/api-users is deprecated for API V1. Use /api-user instead";
			}
			return path;
		}
	}));

	// Backward compatibity to old API signature of person-token.
	app.use("/person-token", createProxyMiddleware({
		target: `http://127.0.0.1:${port}/authentication-event`,
		pathRewrite: function (path: string, req: Request) {
			if (req.headers["api-version"] === "1") {
				// eslint-disable-next-line max-len
				throw "/person-token is deprecated for API V1. Use /authentication-event instead";
			}
			return path;
		}
	}));
	return app;
};

type LajiApiAxiosRequestConfig = AxiosRequestConfig & {
	meta: {
		logger: Logger;
		lajiApiTimeStamp?: number;
	};
}

const getLoggerFromAxiosConfig = (config: AxiosRequestConfig) => {
	const { logger = new Logger() } =
		((config as LajiApiAxiosRequestConfig).meta as { logger: Logger } | undefined)
		|| {};
	return logger;
};

const logOutgoingRequests = (httpService: HttpService) => {
	httpService.axiosRef.interceptors.request.use(config => {
		const logger = getLoggerFromAxiosConfig(config);
		if (!(config as any).meta) {
			(config as any).meta = {};
		}
		const customizedConfig = config as LajiApiAxiosRequestConfig;
		customizedConfig.meta.lajiApiTimeStamp = Date.now();
		const query = new URLSearchParams(config?.params).toString();
		logger.verbose(joinOnlyStrings("START", config.method?.toUpperCase(), config.url + (query ? `?${query}` : "")));
		return config;
	});

	const responseLogger = (config: any, method: "verbose" | "error", status?: number) => {
		if (!config) {
			return;
		}
		const logger = getLoggerFromAxiosConfig(config);
		const { lajiApiTimeStamp } = (config as any).meta || {};
		const query = new URLSearchParams(config?.params).toString();
		logger[method](joinOnlyStrings(
			"END",
			config.method?.toUpperCase(),
			config.url + (query ? `?${query}` : ""),
			status && `[STATUS ${status}]`,
			lajiApiTimeStamp && `[${Date.now() - lajiApiTimeStamp}ms]`
		));
	};

	httpService.axiosRef.interceptors.response.use(response => {
		responseLogger(response.config, "verbose", response.status);
		return response;
	}, error => {
		responseLogger(error.config, "error", error?.response?.status);
		return Promise.reject(error);
	});
};

const createErrorResponseSwaggerForStatus = (status: number) => ({
	status,
	schema: {
		type: "object",
		properties: {
			errorCode: { type: "string" },
			message: { type: "string" },
			localized: { type: "boolean" }
		}
	}
});

const addAxiosRetry = (useLogger: boolean) => (app: App): App => {
	const httpService = app.get(HttpService);
	axiosRetry(httpService.axiosRef, {
		retries: 5,
		retryDelay: (retryCount) => {
			const baseDelay = axiosRetry.exponentialDelay(retryCount);
			const jitter = Math.random() * 300;
			return baseDelay + jitter;
		},
		shouldResetTimeout: true,
		onRetry: (retryCount, error, config) => {
			if (!useLogger) {
				return;
			}
			const logger = getLoggerFromAxiosConfig(config);
			const query = new URLSearchParams(config?.params).toString();
			logger.verbose(joinOnlyStrings(
				`RETRY ${retryCount}`,
				config.method?.toUpperCase(),
				config.url + (query ? `?${query}` : "")
			));
		}
	});
	return app;
};
