import {
	Module,
	type MiddlewareConsumer,
	type NestModule,
} from "@nestjs/common";
import { DrizzleProvider } from "~/infrastructure/DrizzleProvider.server";
import {
	ApiKeyAuthGuard,
	ApiKeyOrSessionAuthGuard,
	PermissionsGuard,
	SessionAuthGuard,
} from "~/infrastructure/guards";
import { RequestContextMiddleware } from "~/infrastructure/RequestContextMiddleware.server";
import type { IDivisionQueryRepository } from "../application/ports/IDivisionQueryRepository";
import { ListDivisionsUseCase } from "../application/use-cases/ListDivisions";
import {
	DIVISION_QUERY_REPOSITORY,
	DrizzleDivisionQueryRepository,
} from "./DrizzleDivisionQueryRepository.server";
import { DivisionsController } from "../presentation/DivisionsController.server";

@Module({
	controllers: [DivisionsController],
	providers: [
		DrizzleProvider,
		{
			provide: DIVISION_QUERY_REPOSITORY,
			useClass: DrizzleDivisionQueryRepository,
		},
		{
			provide: ListDivisionsUseCase,
			useFactory: (divisionQueryRepository: IDivisionQueryRepository) =>
				new ListDivisionsUseCase(divisionQueryRepository),
			inject: [DIVISION_QUERY_REPOSITORY],
		},
		ApiKeyAuthGuard,
		SessionAuthGuard,
		ApiKeyOrSessionAuthGuard,
		PermissionsGuard,
		RequestContextMiddleware,
	],
	exports: [ListDivisionsUseCase],
})
export class DivisionsModule implements NestModule {
	configure(consumer: MiddlewareConsumer) {
		consumer.apply(RequestContextMiddleware).forRoutes(DivisionsController);
	}
}
