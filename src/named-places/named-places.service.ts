import { Inject, Injectable, forwardRef } from "@nestjs/common";
import { StoreService } from "src/store/store.service";
import { NamedPlace } from "./named-places.dto";
import { PersonsService } from "src/persons/persons.service";
import { getQueryVocabulary, Query, QueryLiteralMap } from "src/store/lucene-query";
import { FormsService } from "src/forms/forms.service";
import { FormPermissionsService } from "src/form-permissions/form-permissions.service";
import { PrepopulatedDocumentService } from "./prepopulated-document/prepopulated-document.service";
import { DocumentsService } from "src/documents/documents.service";
import { CollectionsService } from "src/collections/collections.service";
import { QueryCacheOptions } from "src/store/lucene-cache";
import { isValidDate, dateToISODate, LocalizedException, ErrorCodeException } from "src/utils";
import { MailService } from "src/mail/mail.service";
import { Person } from "src/persons/person.dto";
const { or, and, not, exists } = getQueryVocabulary<NamedPlace>();

export const AllowedPageQueryKeys = [
	  "id"
	, "alternativeIDs"
	, "municipality"
	, "birdAssociationArea"
	, "collectionID"
	, "tags"
	, "public"
] as const;

@Injectable()
export class NamedPlacesService {

	constructor(
		@Inject("STORE_RESOURCE_SERVICE") public store: StoreService<NamedPlace>,
		private personsService: PersonsService,
		private formsService: FormsService,
		private formPermissionsService: FormPermissionsService,
		private prepopulatedDocumentService: PrepopulatedDocumentService,
		@Inject(forwardRef(() => DocumentsService)) private documentsService: DocumentsService,
		private collectionsService: CollectionsService,
		private mailService: MailService
	) {}

	async getQuery(
		query: QueryLiteralMap<Pick<NamedPlace, typeof AllowedPageQueryKeys[number]>, "AND">,
		person?: Person,
		includePublic?: boolean,
	): Promise<[Query<NamedPlace>, QueryCacheOptions<NamedPlace>]> {
		if (typeof query.collectionID === "string") {
			query.collectionID = await this.getCollectionIDs(query.collectionID);
		}

		let storeQuery: Query<NamedPlace>;
		let cacheConfig: QueryCacheOptions<NamedPlace> = { primaryKeys: [ "collectionID" ] };

		if (person) {
			const readAllowedClause = or({ owners: person.id, editors: person.id });
			if (includePublic) {
				readAllowedClause.public = true;
			}
			storeQuery = and(query, readAllowedClause);
		} else {
			query.public = true;
			storeQuery = query;
		}

		if (!query.collectionID && !query.id) {
			storeQuery = and(storeQuery, not({ collectionID: exists }));
		}

		if (!query.collectionID && query.id) { // The only configuration where collectionID is not in the query.
			cacheConfig = { primaryKeys: ["id"] };
		}

		return [storeQuery, cacheConfig];
	}

	async getPage(
		query: QueryLiteralMap<Pick<NamedPlace, typeof AllowedPageQueryKeys[number]>, "AND">,
		person?: Person,
		includePublic?: boolean,
		page?: number,
		pageSize = 20,
		selectedFields?: (keyof NamedPlace)[]
	) {
		const [storeQuery, cacheConfig] = await this.getQuery(query, person, includePublic);

		return this.store.getPage(storeQuery, page, pageSize, selectedFields, undefined, cacheConfig);
	}

	async getAll(
		query: QueryLiteralMap<Pick<NamedPlace, typeof AllowedPageQueryKeys[number]>, "AND">,
		person?: Person,
		includePublic?: boolean,
		selectedFields?: (keyof NamedPlace)[]
	) {
		const [storeQuery, cacheConfig] = await this.getQuery(query, person, includePublic);
		return this.store.getAll(storeQuery, selectedFields, undefined, cacheConfig);
	}

	private async getCollectionIDs(collectionID: string) {
		const forms = await this.formsService.findListedByCollectionID(collectionID);
		if (forms.some(f => f?.options.namedPlaceOptions?.includeDescendantCollections === false)) {
			return collectionID;
		}
		const children = (await this.collectionsService.findDescendants(collectionID)).map(c => c.id);
		return [ collectionID, ...children ];
	}

	async get(id: string, person?: Person) {
		let place: Awaited<ReturnType<typeof this.store.get>>;
		try {
			place = await this.store.get(id);
		} catch (e) {
			if (e.status === 404) {
				throw new LocalizedException("NAMED_PLACE_NOT_FOUND", 404, { id });
			}
			throw e;
		}

		if (place.public) {
			return place;
		}

		if (!person) {
			throw new LocalizedException("PRIVATE_NAMED_PLACES_PERSON_TOKEN_REQUIRED", 403);
		}

		if (!placeIsReadableFor(place, person)) {
			throw new LocalizedException("NAMED_PLACE_NOT_EDITOR_OR_OWNER", 403);
		}

		return place;
	}

	async create(place: NamedPlace, person: Person) {
		if (!person.isImporter() && !place.owners.includes(person.id)) {
			place.owners.push(person.id);
		}

		await this.checkWriteAccess(place, person);

		place = await this.prepopulatedDocumentService.getAugmented(place);

		return this.store.create(place);
	}

	async update(id: string, place: NamedPlace, person?: Person) {
		const existing = await this.get(id, person);

		await this.checkWriteAccess(existing, person);

		if (!person?.isImporter()) {
			if (place.collectionID !== existing.collectionID) {
				throw new LocalizedException("NAMED_PLACE_CANT_CHANGE_COLLECTION", 422);
			}
			if (place.public !== existing.public) {
				throw new LocalizedException("NAMED_PLACE_CANT_CHANGE_PUBLIC", 422);
			}
		}

		if (person
			&& !person.isImporter()
			&& existing.owners.includes(person.id)
			&& !place.owners.includes(person.id)
		) {
			place.owners.push(person.id);
		}

		place = await this.prepopulatedDocumentService.getAugmented(place);
		return this.store.update(id, place);
	}

	async delete(id: string, person: Person) {
		const existing = await this.get(id, person);
		await this.checkWriteAccess(existing, person);

		if (existing.public) {
			const hasDocuments = await this.documentsService.existsByNamedPlaceID(id);
			if (hasDocuments) {
				throw new LocalizedException("NAMED_PLACE_CANT_DELETE_PUBLIC_WITH_DOCUMENTS", 422);
			}
		}

		return this.store.delete(id);
	}

	async reserve(id: string, person: Person, personID?: string, until?: string) {
		const place = await this.get(id);

		if (!place.collectionID) {
			throw new ErrorCodeException("NAMED_PLACE_CANT_RESERVE_IF_NO_COLLECTION", 422);
		}

		const isAdmin = await this.formPermissionsService.isAdminOf(place.collectionID, person);

		if (!isAdmin && place.reserve?.until && new Date(place.reserve.until) >= new Date()) {
			throw new LocalizedException("NAMED_PLACE_RESERVED_ALREADY", 400);
		}

		let untilDate: Date;
		if (until) {
			untilDate = new Date(until);
			if (!isValidDate(untilDate)) {
				throw new LocalizedException("NAMED_PLACE_RESERVATION_UNTIL_BAD_FORMAT", 422);
			}
			if (untilDate < new Date()) {
				throw new LocalizedException("NAMED_PLACE_RESERVATION_CANT_RESERVE_TO_PAST", 422);
			}
			if (!isAdmin) {
				const oneYearAway = new Date();
				oneYearAway.setFullYear(oneYearAway.getFullYear() + 1);
				if (untilDate > oneYearAway) {
					throw new LocalizedException("NAMED_PLACE_RESERVATION_TOO_FAR", 400);
				}
			}
		} else {
			untilDate = new Date();
			untilDate.setMonth(untilDate.getMonth() + 1);
		}

		if (personID && !isAdmin) {
			throw new LocalizedException("NAMED_PLACE_RESERVATION_ONLY_ADMIN_CAN_RESERVE_TO_OTHERS", 403);
		}

		await this.formsService.checkWriteAccessIfDisabled(place.collectionID, person);

		if (!await this.formPermissionsService.hasEditRightsOf(place.collectionID, person)) {
			throw new LocalizedException("NAMED_PLACE_RESERVATION_NO_FORM_PERMISSION", 403);
		}

		const forPerson = personID
			? await this.personsService.get(personID)
			: person;
		place.reserve = { reserver: forPerson.id, until: dateToISODate(untilDate) };

		const updated = await this.store.update(id, place);
		void this.mailService.sendNamedPlaceReserved(person, { place, until: dateToISODate(untilDate) });
		return updated;
	}

	async cancelReservation(id: string, person: Person) {
		const place = await this.get(id, person);
		if (place.reserve?.reserver !== person.id
			&& !(place.collectionID && await this.formPermissionsService.isAdminOf(place.collectionID, person))
		) {
			throw new LocalizedException("NAMED_PLACE_RESERVATION_CANT_REMOVE_OTHERS_IF_NOT_ADMIN", 403);
		}
		delete place.reserve;
		return this.store.update(id, place);
	}

	private async checkWriteAccess(place: NamedPlace, person?: Person): Promise<void> {
		const { collectionID, public: isPublic, owners } = place;

		if (!collectionID && person && owners.includes(person.id)) {
			return;
		}

		if (!collectionID) {
			throw new LocalizedException("NAMED_PLACE_NO_WRITE_ACCESS", 403);
		}

		await this.formsService.checkWriteAccessIfDisabled(collectionID, person);

		if (!isPublic || person && await this.formPermissionsService.isAdminOf(collectionID, person)) {
			return;
		}

		if (person && !await this.formPermissionsService.hasEditRightsOf(collectionID, person)) {
			throw new LocalizedException("NAMED_PLACE_NO_FORM_PERMISSION_FOR_CREATING_PUBLIC", 403);
		}
		const allowedToAddPublic = !!await this.formsService.findFor(
			collectionID,
			f => f.options.namedPlaceOptions?.allowAddingPublic
		);
		if (!allowedToAddPublic) {
			throw new LocalizedException("NAMED_PLACE_ADDING_PUBLIC_NOT_ALLOWED_FOR_FORM", 403);
		}
	}
}

const placeIsReadableFor = (place: NamedPlace, person: Person) =>
	place.owners.includes(person.id) || (place.editors?.includes(person.id));
