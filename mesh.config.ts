import { defineConfig } from "@graphql-mesh/compose-cli";
import { loadOpenAPISubgraph } from "@omnigraph/openapi";
import "dotenv";
import { GraphQLObjectType, GraphQLSchema, GraphQLString, getNamedType, isEnumType } from "graphql";
import { mapSchema, MapperKind } from "@graphql-tools/utils";

const PORT = process.env.PORT || "3005";

export const composeConfig = defineConfig({
	subgraphs: [
		{
			sourceHandler: loadOpenAPISubgraph("Laji-API", {
				source: `http://localhost:${PORT}/openapi-json`,
				operationHeaders: {
					"Accept": "application/json",
				},
				ignoreErrorResponses: true,
			}),
			transforms: [
				// We do this because GraphQL enums don't allow dot character in enums. The generated schema would have the
				// enums with dots replaced with lower dash. Our enums have dots (like `MY.collectionQuality`), and we want to
				// keep them to keep ids stable.
				replaceEnumsWithStrings,
				moveReadOnlyPostsToQuery
			]
		}
	],
});

// POST endpoints that only read data (search with filters in the body) are exposed as GraphQL queries instead of
// mutations. The @httpOperation directive keeps the HTTP method, so the request is still sent as POST.
const isReadOnlyPost = (fieldName: string) => /^TaxaController_\w+WithFilters(_\d+)?$/.test(fieldName);

export function moveReadOnlyPostsToQuery(schema: GraphQLSchema) {
	const mutationType = schema.getMutationType();
	if (!mutationType) {
		return schema;
	}
	const moved = Object.fromEntries(
		Object.entries(mutationType.toConfig().fields).filter(([name]) => isReadOnlyPost(name))
	);
	return mapSchema(schema, {
		[MapperKind.QUERY]: (type) => new GraphQLObjectType({
			...type.toConfig(),
			fields: { ...type.toConfig().fields, ...moved }
		}),
		[MapperKind.MUTATION]: (type) => {
			const config = type.toConfig();
			return new GraphQLObjectType({
				...config,
				fields: Object.fromEntries(Object.entries(config.fields).filter(([name]) => !isReadOnlyPost(name)))
			});
		}
	});
}

export function replaceEnumsWithStrings(schema: GraphQLSchema) {
	return mapSchema(schema, {
		[MapperKind.OBJECT_FIELD]: (fieldConfig) => {
			const namedType = getNamedType(fieldConfig.type);

			if (!isEnumType(namedType)) {
				return fieldConfig;
			}

			fieldConfig.type = GraphQLString;

			const source =
				(fieldConfig.extensions as any)?.directives?.source;

			if (source?.type) {
				source.type = "String";
			}

			return fieldConfig;
		},
	});
}
