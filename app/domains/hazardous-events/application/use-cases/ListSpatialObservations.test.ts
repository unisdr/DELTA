import { describe, it, expect, vi } from "vitest";
import { ListSpatialObservationsUseCase } from "./ListSpatialObservations";
import type { SpatialObservationRecord } from "../ports/IHazardousEventRepository";
import { NotFoundError, ValidationError } from "~/shared/errors";

describe("ListSpatialObservationsUseCase", () => {
	const tenantId = "tenant-a";
	const eventId = "11111111-1111-4111-8111-111111111111";
	const div1 = "0402be90-28bf-4bb0-bc7a-bed7b1f2b33a";
	const div2 = "e9975616-c7ae-4b36-be79-e6fad18297ec";

	function makeObservation(
		overrides: Partial<SpatialObservationRecord> = {},
	): SpatialObservationRecord {
		return {
			id: "5997586a-ebe0-4777-817b-8528ecdfb4d5",
			hazardousEventId: eventId,
			observationTime: new Date("2026-12-03T03:39:06.018Z"),
			note: "Latest observation",
			geometries: [
				{
					type: "Polygon",
					coordinates: [
						[
							[0, 0],
							[1, 0],
							[1, 1],
							[0, 0],
						],
					],
				},
			],
			divisionIds: [div1, div2],
			createdAt: new Date("2026-12-03T03:39:06.018Z"),
			updatedAt: new Date("2026-12-03T03:39:06.018Z"),
			...overrides,
		};
	}

	it("returns observations with geometries, divisionIds, and resolved division names", async () => {
		const latest = makeObservation();
		const earlier = makeObservation({
			id: "18882a96-6fdb-48fb-8e04-88271a16a365",
			observationTime: new Date("2026-12-03T03:35:13.340Z"),
			note: null,
			geometries: [],
			divisionIds: [],
		});

		const findById = vi.fn().mockResolvedValue({ id: eventId });
		const findSpatialObservations = vi
			.fn()
			.mockResolvedValue([latest, earlier]);
		const findNamesByIds = vi.fn().mockResolvedValue(
			new Map([
				[div1, { en: "Al Mahrah Governorate", ar: "المهرة" }],
				[div2, { en: "Ad Dali' Governorate", ar: "الضالع" }],
			]),
		);

		const useCase = new ListSpatialObservationsUseCase(
			{ findById, findSpatialObservations },
			{ findNamesByIds },
		);

		const result = await useCase.execute({
			tenantId,
			hazardousEventId: eventId,
		});

		expect(findById).toHaveBeenCalledWith(eventId, tenantId);
		expect(findSpatialObservations).toHaveBeenCalledWith(eventId, tenantId);
		expect(findNamesByIds).toHaveBeenCalledWith([div1, div2], tenantId);

		expect(result).toHaveLength(2);
		expect(result[0]).toEqual({
			id: latest.id,
			hazardousEventId: eventId,
			geometries: latest.geometries,
			divisionIds: [div1, div2],
			divisions: [
				{ id: div1, name: { en: "Al Mahrah Governorate", ar: "المهرة" } },
				{ id: div2, name: { en: "Ad Dali' Governorate", ar: "الضالع" } },
			],
			createdAt: "2026-12-03T03:39:06.018Z",
			updatedAt: "2026-12-03T03:39:06.018Z",
		});
		expect(result[0]).not.toHaveProperty("observationTime");
		expect(result[0]).not.toHaveProperty("note");
		expect(result[1].divisions).toEqual([]);
	});

	it("skips division lookup when observations have no divisionIds", async () => {
		const findById = vi.fn().mockResolvedValue({ id: eventId });
		const findSpatialObservations = vi.fn().mockResolvedValue([]);
		const findNamesByIds = vi.fn();

		const useCase = new ListSpatialObservationsUseCase(
			{ findById, findSpatialObservations },
			{ findNamesByIds },
		);

		const result = await useCase.execute({
			tenantId,
			hazardousEventId: eventId,
		});

		expect(result).toEqual([]);
		expect(findNamesByIds).not.toHaveBeenCalled();
	});

	it("propagates NotFoundError when event does not exist in tenant", async () => {
		const findById = vi
			.fn()
			.mockRejectedValue(new NotFoundError("HazardousEvent", eventId));
		const findSpatialObservations = vi.fn();
		const findNamesByIds = vi.fn();

		const useCase = new ListSpatialObservationsUseCase(
			{ findById, findSpatialObservations },
			{ findNamesByIds },
		);

		await expect(
			useCase.execute({ tenantId, hazardousEventId: eventId }),
		).rejects.toThrow(NotFoundError);
		expect(findSpatialObservations).not.toHaveBeenCalled();
	});

	it("rejects empty tenantId or hazardousEventId with ValidationError", async () => {
		const useCase = new ListSpatialObservationsUseCase(
			{ findById: vi.fn(), findSpatialObservations: vi.fn() },
			{ findNamesByIds: vi.fn() },
		);

		await expect(
			useCase.execute({ tenantId: "", hazardousEventId: eventId }),
		).rejects.toThrow(ValidationError);
		await expect(
			useCase.execute({ tenantId, hazardousEventId: "" }),
		).rejects.toThrow(ValidationError);
	});
});
