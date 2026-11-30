import { Controller, Get, HttpCode, Res, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiExcludeEndpoint, ApiTags } from "@nestjs/swagger";
import { Response } from "express";
import { BypassAccessTokenAuth } from "src/decorators/bypass-access-token-auth.decorator";
import { IctAdminGuard } from "./persons/ict-admin/ict-admin.guard";
import { intelligentInMemoryCacheRegister } from "./decorators/intelligent-in-memory-cache.decorator";
import { RedisCacheService } from "./redis-cache/redis-cache.service";
import { RequestPerson } from "./decorators/request-person.decorator";
import { Person } from "./persons/person.dto";

@Controller()
export class AppController {

	constructor(private cache: RedisCacheService) {}

	@Get("/")
	@BypassAccessTokenAuth()
	@ApiExcludeEndpoint()
	redirectToExplorer(@Res() res: Response) {
		res.redirect("/openapi");
	}

	/** Flush API Redis cache and in-memory cache */
	@Get("flush-cache")
	@UseGuards(IctAdminGuard)
	@ApiBearerAuth("Access token")
	@ApiBearerAuth("Person Token")
	@ApiTags("Flush")
	@HttpCode(200)
	async flush(
		@RequestPerson({ required: true, description: "Only for ICT-admins" }) _: Person
	) {
		intelligentInMemoryCacheRegister.forEach(instance => {
			instance.warmup();
		});
		await this.cache.flush();
	}
}
