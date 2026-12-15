import { MaybeArray } from "src/typing.utils";
import { AllQueryParams, GetTaxaAggregateDto, GetTaxaPageDto, SimpleFilters, TaxonElastic } from "./taxa.dto";
import { firstFromNonEmptyArr, pipe } from "src/utils";
import { HttpException } from "@nestjs/common";
import { JSONSchemaObject } from "src/json-schema.utils";
import { ElasticQuery, ElasticQueryBoolNode } from "src/elastic/elastic.service";

export type TaxaFilters = Record<string, MaybeArray<string> | boolean | undefined>;

type AggregateNode = Record<string, { terms: { field: string, size: number }, aggs?: AggregateNode }>;

type QueryParamStrategy<T extends ElasticQuery = ElasticQuery> = (
	query: Partial<AllQueryParams>,
	queryParam: keyof AllQueryParams,
	elasticQ: T,
	taxon?: TaxonElastic
) => T;

export const buildElasticQuery = (
	query: Partial<AllQueryParams>,
	filters?: TaxaFilters,
	filtersSchema?: JSONSchemaObject,
	taxon?: TaxonElastic
): ElasticQuery => {
	return pipe(
		queryToElasticQuery(query, taxon),
		applyFiltersToElasticQuery(withSimpleFiltersFromQuery(query, filters), filtersSchema!)
	)({
		_source: { excludes: ["multimedia", "descriptions", "redListEvaluations", "latestRedListEvaluation"] },
		query: { },
		track_total_hits: true
	});
};

const queryToElasticQuery = (query: Partial<AllQueryParams>, taxon?: TaxonElastic) => (elasticQuery: ElasticQuery) =>
	(Object.keys(query) as (keyof AllQueryParams)[]).reduce((elasticQ: ElasticQuery, queryParam) => {
		const strategy = queryParamToEsQueryParam[queryParam];
		if (!strategy || query[queryParam] === undefined) {
			return elasticQ;
		}
		return strategy(query, queryParam, elasticQ, taxon);
	}, elasticQuery);

/** Map to given **elasticQParam with** the given strategy */
const mapToElasticParamAs = <T extends ElasticQuery, K extends keyof T>(
	elasticQParam: K
) => (
		injectionalStrategy: (query: Partial<AllQueryParams>, queryParam: keyof AllQueryParams) => T[K]
	): QueryParamStrategy<T> => (
		query, queryParam, elasticQ
	) => {
		elasticQ[elasticQParam] = injectionalStrategy(query, queryParam);
		return elasticQ;
	};

const mapAs = (elasticQParam: keyof ElasticQuery) =>
	mapToElasticParamAs(elasticQParam)((query, queryParam) => query[queryParam] as any);

const removeFromExclude = <T extends ElasticQuery>(...keys: string[])
	: QueryParamStrategy<T> => (query, queryParam, elasticQ) => {
		const arg = query[queryParam];
		if (arg === false) {
			return elasticQ;
		}
		// The defaults 'excludes' has been overridden by some other query param, so exclusion wouldn't make sense.
		if (!elasticQ._source || Array.isArray(elasticQ._source)) {
			return elasticQ;
		}
		return { ...elasticQ, _source: {
			...elasticQ._source,
			excludes: elasticQ._source.excludes.filter(s => !keys.includes(s))
		} };
	};

const addDepth: QueryParamStrategy = (query, _, elasticQ, taxon) => {
	const depthProp = query.includeHidden ? "depth" : "nonHiddenDepth";

	const { bool = { } } = elasticQ.query;
	elasticQ.query.bool = bool;
	bool.filter = bool.filter || [];
	bool.filter.push({
		range: {
			[depthProp]: { gte: taxon![depthProp], lte: taxon![depthProp] + 1 }
		}
	});
	return elasticQ;
};

const mapAggregates = ({ aggregateBy, aggregateSize }: GetTaxaAggregateDto) =>
	aggregateBy.reduce((aggs, aggsString) => {
		const aggsFields = firstFromNonEmptyArr(aggsString.split("=")).split(",");
		return mapAggs(aggs, aggsFields, aggregateSize!) as AggregateNode;
	}, {} as AggregateNode);

const sortOrders = {
	taxonomic: "taxonomicOrder",
	scientificName: "scientificName",
	finnishName: "vernacularName.fi",
	observationCountFinland: "observationCountFinland"
} as const;

const mapSortOrder = ({ sortOrder }: GetTaxaPageDto) => {
	if (!sortOrder) {
		return undefined;
	}
	// eslint-disable-next-line prefer-const
	let [sortField, order = "asc"] = sortOrder.split(" ") as [string, ...string[]];
	const mappedSortField: string = (sortOrders as any)[sortField] || sortField;
	order = order.toLowerCase();
	if (order !== "asc" && order !== "desc") {
		throw new HttpException("Bad sort direction in 'sortOrder'. Should be one of 'asc' | 'desc'", 422);
	}
	return [{ [mappedSortField]: { order: order as ("asc" | "desc") } }];
};

/**
 * The mapping between the incoming query and the elastic query.
 *
 * The keys are the incoming query params, and the values are strategies for how to map the query arguments into an elastic query.
 */
const queryParamToEsQueryParam: Partial<Record<keyof AllQueryParams, QueryParamStrategy>> = {
	aggregateBy: mapToElasticParamAs("aggs")(mapAggregates),
	page: mapToElasticParamAs("from")(({ page, pageSize }) => pageSize! * (page! - 1)),
	pageSize: mapAs("size"),
	sortOrder: mapToElasticParamAs("sort")(mapSortOrder),
	selectedFields: mapAs("_source"),
	includeMedia: removeFromExclude("multimedia"),
	includeRedListEvaluations: removeFromExclude("redListEvaluations", "latestRedListEvaluation"),
	includeDescriptions: removeFromExclude("descriptions"),
	depth: addDepth,
};

const mapAggs = (aggs: AggregateNode | undefined, fields: string[], size: number): AggregateNode | undefined => {
	const [field, ...remainingFields] = fields;
	if (!field) {
		return aggs;
	}

	const existingAggsForField = (aggs?.[field] || {}) as AggregateNode[string];
	return {
		...aggs,
		[field]: {
			terms: { field, size },
			aggs: mapAggs(existingAggsForField.aggs, remainingFields, size)
		}
	};
};

const applyFiltersToElasticQuery = (filters: TaxaFilters = {}, filtersSchema: JSONSchemaObject) =>
	(elasticQuery: ElasticQuery) => {
		for (const param of Object.keys(filters)) {
			if (!filtersSchema.properties![param]) {
				throw new HttpException(`Unknown filter '${param}'`, 422);
			}
			let arg = filters![param];
			if (arg === undefined) {
				continue;
			}
			if (typeof arg === "boolean") {
				addToBooleanQueryFilter(param, arg, elasticQuery);
				continue;
			}
			if (typeof arg === "string") {
				arg = [arg];
			}
			if (
				Array.isArray(arg)
				&& ["string", "boolean"].some(allowedType => arg.every(a => typeof a === allowedType))
			) {
				const inclusions: string[] = [];
				const exclusions: string[] = [];
				arg.forEach(subArg => {
					if (typeof subArg === "boolean") {
						inclusions.push(subArg);
					} else {
						(subArg[0] === "!" ? exclusions : inclusions).push(subArg.replace(/^!/, ""));
					}
				});
				inclusions.length && addToBooleanQueryFilter(param, inclusions, elasticQuery);
				exclusions.length && addToBooleanQueryFilterMustNot(param, exclusions, elasticQuery);
				continue;
			}
			// eslint-disable-next-line max-len
			throw new HttpException(`Unrecognized filter '${param}'. Should be a boolean, a string or an array of string`, 422);
		}
		return elasticQuery;
	};

const withSimpleFiltersFromQuery = (
	query: Partial<AllQueryParams>,
	filters: TaxaFilters = {}
) => {
	if (query.includeHidden === false)  {
		filters = { ...filters, hiddenTaxon: false };
	}
	if (!("darkTaxon" in filters)) {
		filters = { ...filters, darkTaxon: false };
	}
	(["invasiveSpecies", "informalTaxonGroups", "finnish", "id"] as (keyof SimpleFilters)[]).forEach(filter => {
		if (filter in query) {
			filters = { ...filters, [filter]: query[filter]! };
		}
	});
	if (query.checklist)  {
		filters = { ...filters, nameAccordingTo: query.checklist };
	}
	return filters;
};

const addToBooleanQueryFilter = (param: string, arg: boolean | string[], elasticQ: ElasticQuery) => {
	const { bool = {} } = elasticQ.query;
	elasticQ.query.bool = bool;
	bool.filter = bool.filter || [];
	bool.filter!.push({ [Array.isArray(arg) ? "terms" : "term"]: { [param]: arg } } as any);
	return elasticQ;
};

const addToBooleanQueryFilterMustNot = (param: string, arg: string[], elasticQ: ElasticQuery) => {
	const { bool = {} } = elasticQ.query;
	elasticQ.query.bool = bool;
	bool.filter = bool.filter || [];
	bool.filter!.push({ bool: { must_not: {
		[Array.isArray(arg) ? "terms" : "term"]: { [param]: arg }
	} as ElasticQueryBoolNode } });
	return elasticQ;
};
