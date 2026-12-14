import {
	InsertUserCountryAccounts,
	userCountryAccountsTable,
} from "~/drizzle/schema/userCountryAccountsTable";
import { organizationTable, userTable } from "~/drizzle/schema";
import {
	and,
	asc,
	count,
	desc,
	eq,
	ilike,
	inArray,
	ne,
	or,
	sql,
} from "drizzle-orm";
import { dr, Tx } from "~/db.server";
import {
	countryAccountsTable,
	countryAccountStatuses,
} from "~/drizzle/schema/countryAccountsTable";

export type AccessManagementSortColumn =
	| "name"
	| "status"
	| "org"
	| "role"
	| "added";

export type SortDirection = "asc" | "desc";

export interface AccessManagementListFilters {
	search?: string;
	role?: string;
	organizationIds?: string[];
	sort?: AccessManagementSortColumn;
	dir?: SortDirection;
}

export interface AccessManagementUserRow {
	id: string;
	userId: string;
	countryAccountsId: string;
	role: string;
	isPrimaryAdmin: boolean;
	addedAt: Date;
	organizationId: string | null;
	user: {
		id: string;
		firstName: string;
		lastName: string;
		email: string;
		emailVerified: boolean;
	};
	organization: {
		id: string;
		name: string;
	} | null;
}

function escapeLikePattern(value: string): string {
	return value.replace(/[\\%_]/g, "\\$&");
}

function buildSortOrder(
	sort: AccessManagementSortColumn = "added",
	dir: SortDirection = "desc",
) {
	const direction = dir === "asc" ? asc : desc;
	switch (sort) {
		case "name":
			return direction(
				sql`lower(coalesce(nullif(trim(concat_ws(' ', ${userTable.firstName}, ${userTable.lastName})), ''), ${userTable.email}))`,
			);
		case "status":
			return direction(userTable.emailVerified);
		case "org":
			return direction(sql`lower(coalesce(${organizationTable.name}, ''))`);
		case "role":
			return direction(userCountryAccountsTable.role);
		case "added":
		default:
			return direction(userCountryAccountsTable.addedAt);
	}
}

export async function getUserCountryAccountsWithUserByCountryAccountsId(
	pageNumber: number,
	pageSize: number,
	countryAccountsId: string,
	filters?: AccessManagementListFilters,
) {
	if (filters?.organizationIds && filters.organizationIds.length === 0) {
		return {
			items: [] as AccessManagementUserRow[],
			pagination: {
				total: 0,
				pageNumber,
				pageSize,
				totalPages: 0,
				extraParams: {},
			},
		};
	}

	const offset = (pageNumber - 1) * pageSize;
	const conditions = [
		eq(userCountryAccountsTable.countryAccountsId, countryAccountsId),
	];

	if (filters?.role) {
		conditions.push(eq(userCountryAccountsTable.role, filters.role));
	}

	if (filters?.organizationIds?.length) {
		conditions.push(
			inArray(userCountryAccountsTable.organizationId, filters.organizationIds),
		);
	}

	const trimmedSearch = filters?.search?.trim();
	if (trimmedSearch) {
		const pattern = `%${escapeLikePattern(trimmedSearch)}%`;
		const searchCondition = or(
			ilike(userTable.firstName, pattern),
			ilike(userTable.lastName, pattern),
			ilike(
				sql`concat_ws(' ', ${userTable.firstName}, ${userTable.lastName})`,
				pattern,
			),
			ilike(userTable.email, pattern),
			ilike(organizationTable.name, pattern),
		);
		if (searchCondition) {
			conditions.push(searchCondition);
		}
	}

	const where = and(...conditions);
	const primaryOrder = buildSortOrder(filters?.sort, filters?.dir);

	const rows = await dr
		.select({
			id: userCountryAccountsTable.id,
			userId: userCountryAccountsTable.userId,
			countryAccountsId: userCountryAccountsTable.countryAccountsId,
			role: userCountryAccountsTable.role,
			isPrimaryAdmin: userCountryAccountsTable.isPrimaryAdmin,
			addedAt: userCountryAccountsTable.addedAt,
			organizationId: userCountryAccountsTable.organizationId,
			user: {
				id: userTable.id,
				firstName: userTable.firstName,
				lastName: userTable.lastName,
				email: userTable.email,
				emailVerified: userTable.emailVerified,
			},
			organization: {
				id: organizationTable.id,
				name: organizationTable.name,
			},
		})
		.from(userCountryAccountsTable)
		.innerJoin(userTable, eq(userTable.id, userCountryAccountsTable.userId))
		.leftJoin(
			organizationTable,
			eq(organizationTable.id, userCountryAccountsTable.organizationId),
		)
		.where(where)
		.orderBy(primaryOrder, asc(userCountryAccountsTable.id))
		.limit(pageSize)
		.offset(offset);

	const items: AccessManagementUserRow[] = rows.map((row) => ({
		...row,
		organization: row.organization?.id ? row.organization : null,
	}));

	const [countRow] = await dr
		.select({ total: count() })
		.from(userCountryAccountsTable)
		.innerJoin(userTable, eq(userTable.id, userCountryAccountsTable.userId))
		.leftJoin(
			organizationTable,
			eq(organizationTable.id, userCountryAccountsTable.organizationId),
		)
		.where(where);

	const total = Number(countRow?.total ?? 0);

	return {
		items,
		pagination: {
			total,
			pageNumber,
			pageSize,
			totalPages: Math.ceil(total / pageSize),
			extraParams: {},
		},
	};
}

export async function doesUserCountryAccountExistByEmailAndCountryAccountsId(
	email: string,
	countryAccountsId: string,
	tx?: Tx,
): Promise<boolean> {
	const db = tx || dr;
	const result = await db
		.select({ count: sql`count(*)`.mapWith(Number) })
		.from(userTable)
		.innerJoin(
			userCountryAccountsTable,
			eq(userTable.id, userCountryAccountsTable.userId),
		)
		.where(
			and(
				eq(userTable.email, email),
				eq(userCountryAccountsTable.countryAccountsId, countryAccountsId),
			),
		)
		.execute();

	return result[0].count > 0;
}

export async function getUserCountryAccountsByUserIdAndCountryAccountsId(
	userId: string,
	countryAccountsId: string,
	tx?: Tx,
) {
	const db = tx || dr;
	const result = await db
		.select()
		.from(userCountryAccountsTable)
		.where(
			and(
				eq(userCountryAccountsTable.userId, userId),
				eq(userCountryAccountsTable.countryAccountsId, countryAccountsId),
			),
		)
		.execute();
	return result.length > 0 ? result[0] : null;
}

export async function deleteUserCountryAccountsByUserIdAndCountryAccountsId(
	userId: string,
	countryAccountsId: string,
	tx?: Tx,
) {
	const db = tx || dr;
	const result = await db
		.delete(userCountryAccountsTable)
		.where(
			and(
				eq(userCountryAccountsTable.userId, userId),
				eq(userCountryAccountsTable.countryAccountsId, countryAccountsId),
			),
		)
		.execute();
	return result.rowCount;
}

export async function getUserCountryAccountsWithValidatorRole(
	countryAccountsId: string,
) {
	const users = await dr
		.select({
			id: userTable.id,
			email: userTable.email,
			firstName: userTable.firstName,
			lastName: userTable.lastName,
			role: userCountryAccountsTable.role,
			isPrimaryAdmin: userCountryAccountsTable.isPrimaryAdmin,
			// organization: userTable.organization,
		})
		.from(userCountryAccountsTable)
		.where(
			and(
				eq(userCountryAccountsTable.countryAccountsId, countryAccountsId),
				eq(userCountryAccountsTable.role, "data-validator"),
				eq(userTable.emailVerified, true),
			),
		)
		.innerJoin(userTable, eq(userTable.id, userCountryAccountsTable.userId))
		.orderBy(userTable.firstName, userTable.lastName);

	return users;
}

export async function getUserCountryAccountsWithAdminRole(
	countryAccountsId: string,
) {
	const users = await dr
		.select({
			id: userTable.id,
			email: userTable.email,
			firstName: userTable.firstName,
			lastName: userTable.lastName,
			role: userCountryAccountsTable.role,
			isPrimaryAdmin: userCountryAccountsTable.isPrimaryAdmin,
			// organization: userTable.organization,
		})
		.from(userCountryAccountsTable)
		.where(
			and(
				eq(userCountryAccountsTable.countryAccountsId, countryAccountsId),
				eq(userCountryAccountsTable.role, "admin"),
				eq(userTable.emailVerified, true),
			),
		)
		.innerJoin(userTable, eq(userTable.id, userCountryAccountsTable.userId))
		.orderBy(userTable.firstName, userTable.lastName);

	return users;
}

export async function getReturnAssigneeUsers(
	countryAccountsId: string,
	currentUserId?: string | null,
) {
	const users = await dr
		.select({
			id: userTable.id,
			email: userTable.email,
			firstName: userTable.firstName,
			lastName: userTable.lastName,
			role: userCountryAccountsTable.role,
			isPrimaryAdmin: userCountryAccountsTable.isPrimaryAdmin,
		})
		.from(userCountryAccountsTable)
		.innerJoin(userTable, eq(userTable.id, userCountryAccountsTable.userId))
		.where(
			and(
				eq(userCountryAccountsTable.countryAccountsId, countryAccountsId),
				eq(userTable.emailVerified, true),
				ne(userCountryAccountsTable.role, "data-viewer"),
			),
		)
		.orderBy(userTable.firstName, userTable.lastName);

	if (!currentUserId) {
		return users;
	}

	return users.filter((userAccount) => userAccount.id !== currentUserId);
}

export async function updateUserCountryAccountsById(
	id: string,
	data: Partial<Omit<InsertUserCountryAccounts, "id">>,
	tx?: Tx,
): Promise<InsertUserCountryAccounts> {
	const db = tx || dr;
	const [updatedUserCountryAccounts] = await db
		.update(userCountryAccountsTable)
		.set({
			...data,
			organizationId: data.organizationId ?? null,
		})
		.where(eq(userCountryAccountsTable.id, id))
		.returning();
	if (!updatedUserCountryAccounts) {
		throw new Error(`UserCountryAccount with id ${id} not found`);
	}

	return updatedUserCountryAccounts;
}

export const UserCountryAccountRepository = {
	deleteByCountryAccountId: (countryAccountsId: string, tx?: Tx) => {
		return (tx ?? dr)
			.delete(userCountryAccountsTable)
			.where(eq(userCountryAccountsTable.countryAccountsId, countryAccountsId));
	},
	deleteByCountryAccountIdAndIsPrimaryAdmin: (
		countryAccountsId: string,
		isPrimaryAdmin: boolean,
		tx?: Tx,
	) => {
		return (tx ?? dr)
			.delete(userCountryAccountsTable)
			.where(
				and(
					eq(userCountryAccountsTable.countryAccountsId, countryAccountsId),
					eq(userCountryAccountsTable.isPrimaryAdmin, isPrimaryAdmin),
				),
			);
	},
	getByUserId: (userId: string, tx?: Tx) => {
		return (tx ?? dr)
			.select()
			.from(userCountryAccountsTable)
			.where(eq(userCountryAccountsTable.userId, userId));
	},
	getActiveByUserId: async (userId: string, tx?: Tx) => {
		const rows = await (tx ?? dr)
			.select({
				userCountryAccount: userCountryAccountsTable,
			})
			.from(userCountryAccountsTable)
			.innerJoin(
				countryAccountsTable,
				eq(userCountryAccountsTable.countryAccountsId, countryAccountsTable.id),
			)
			.where(
				and(
					eq(userCountryAccountsTable.userId, userId),
					eq(countryAccountsTable.status, countryAccountStatuses.ACTIVE),
				),
			);
		return rows.map((row) => row.userCountryAccount);
	},
	countActiveByUserId: async (userId: string) => {
		const [row] = await dr
			.select({ count: count() })
			.from(userCountryAccountsTable)
			.innerJoin(
				countryAccountsTable,
				eq(userCountryAccountsTable.countryAccountsId, countryAccountsTable.id),
			)
			.where(
				and(
					eq(userCountryAccountsTable.userId, userId),
					eq(countryAccountsTable.status, countryAccountStatuses.ACTIVE),
				),
			);
		return row?.count ?? 0;
	},
	getByCountryAccountsId: (countryAccountsId: string, tx?: Tx) => {
		return (tx ?? dr)
			.select()
			.from(userCountryAccountsTable)
			.where(eq(userCountryAccountsTable.countryAccountsId, countryAccountsId));
	},
	create: (
		data: Omit<InsertUserCountryAccounts, "id" | "addedAt">,
		tx?: Tx,
	) => {
		return (tx ?? dr)
			.insert(userCountryAccountsTable)
			.values(data)
			.returning()
			.execute()
			.then((r) => r[0]);
	},
	createMany: (data: Omit<InsertUserCountryAccounts, "addedAt">[], tx?: Tx) => {
		return (tx ?? dr)
			.insert(userCountryAccountsTable)
			.values(data)
			.returning()
			.execute();
	},
};
