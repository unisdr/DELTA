-- Repair workflow_instance invariants, misplaced rejection attribution, missing HE instances,
-- and cross-tenant workflow_history acting_user_id using tenant-scoped primary-admin fallbacks.
-- Decisions 3.1, 3.2, 3.3, 3.4, and 4.5 (see openspec/changes/ca-workflow-data-repair-and-integrity-report/).

-- 1) Fail loudly if any HE tenant requiring fallback attribution has zero users.
DO $$
DECLARE
	missing_tenants text;
BEGIN
	WITH tenants_needing_fallback AS (
		-- Missing HE workflow_instance rows without any user on hazardous_event
		SELECT DISTINCT he.country_accounts_id
		FROM public.hazardous_event he
		LEFT JOIN public.workflow_instance wi
			ON wi.entity_id = he.id
			AND wi.entity_type = 'HE'
		WHERE wi.id IS NULL
			AND he.country_accounts_id IS NOT NULL
			AND (
				(
					he."approvalStatus" IN ('waiting-for-validation', 'needs-revision')
					AND COALESCE(
						he.submitted_by_user_id,
						he.updated_by_user_id,
						he.created_by_user_id
					) IS NULL
				)
				OR (
					he."approvalStatus" = 'published'
					AND COALESCE(
						he.validated_by_user_id,
						he.published_by_user_id,
						he.updated_by_user_id,
						he.created_by_user_id
					) IS NULL
				)
				OR (
					he."approvalStatus" NOT IN ('waiting-for-validation', 'needs-revision', 'published')
					AND COALESCE(
						he.published_by_user_id,
						he.validated_by_user_id,
						he.submitted_by_user_id,
						he.updated_by_user_id,
						he.created_by_user_id
					) IS NULL
				)
			)

		UNION

		-- Existing HE workflow_instance rows needing stage backfill without stage/HE user
		SELECT DISTINCT he.country_accounts_id
		FROM public.workflow_instance wi
		JOIN public.hazardous_event he
			ON he.id = wi.entity_id
		WHERE wi.entity_type = 'HE'
			AND he.country_accounts_id IS NOT NULL
			AND (
				(
					wi.status IN ('SUBMITTED', 'REVISION_REQUESTED')
					AND (wi.submitted_by_user_id IS NULL OR wi.submitted_at IS NULL)
					AND COALESCE(
						wi.submitted_by_user_id,
						he.submitted_by_user_id,
						he.updated_by_user_id,
						he.created_by_user_id
					) IS NULL
				)
				OR (
					wi.status = 'PUBLISHED'
					AND (
						wi.validated_by_user_id IS NULL
						OR wi.validated_at IS NULL
						OR wi.published_by_user_id IS NULL
						OR wi.published_at IS NULL
						OR EXISTS (
							SELECT 1
							FROM public.entity_validation_rejection evr
							WHERE evr.entity_id = wi.entity_id
								AND evr.entity_type = 'hazardous_event'
								AND evr.rejected_by_user_id = wi.validated_by_user_id
								AND (
									evr.rejected_at::timestamptz = wi.validated_at
									OR (evr.rejected_at AT TIME ZONE 'UTC') = wi.validated_at
								)
						)
					)
					AND (
						COALESCE(
							he.validated_by_user_id,
							he.published_by_user_id,
							wi.published_by_user_id,
							wi.approved_by_user_id,
							he.updated_by_user_id,
							he.created_by_user_id
						) IS NULL
						AND (
							wi.validated_by_user_id IS NULL
							OR EXISTS (
								SELECT 1
								FROM public.entity_validation_rejection evr
								WHERE evr.entity_id = wi.entity_id
									AND evr.entity_type = 'hazardous_event'
									AND evr.rejected_by_user_id = wi.validated_by_user_id
									AND (
										evr.rejected_at::timestamptz = wi.validated_at
										OR (evr.rejected_at AT TIME ZONE 'UTC') = wi.validated_at
									)
							)
						)
					)
				)
			)

		UNION

		-- Cross-tenant workflow_history rows without HE author/editor fallback
		SELECT DISTINCT he.country_accounts_id
		FROM public.workflow_history wh
		JOIN public.workflow_instance wi
			ON wi.id = wh.instance_id
		JOIN public.hazardous_event he
			ON he.id = wi.entity_id
		WHERE wi.entity_type = 'HE'
			AND he.country_accounts_id IS NOT NULL
			AND NOT EXISTS (
				SELECT 1
				FROM public.user_country_accounts uca
				WHERE uca.user_id = wh.acting_user_id
					AND uca.country_accounts_id = he.country_accounts_id
			)
			AND wh.acting_user_id IS DISTINCT FROM he.created_by_user_id
			AND wh.acting_user_id IS DISTINCT FROM he.updated_by_user_id
			AND wh.acting_user_id IS DISTINCT FROM he.submitted_by_user_id
			AND wh.acting_user_id IS DISTINCT FROM he.validated_by_user_id
			AND wh.acting_user_id IS DISTINCT FROM he.published_by_user_id
			AND COALESCE(he.updated_by_user_id, he.created_by_user_id) IS NULL
	)
	SELECT string_agg(tnf.country_accounts_id::text, ', ' ORDER BY tnf.country_accounts_id::text)
	INTO missing_tenants
	FROM tenants_needing_fallback tnf
	WHERE NOT EXISTS (
		SELECT 1
		FROM public.user_country_accounts uca
		WHERE uca.country_accounts_id = tnf.country_accounts_id
	);

	IF missing_tenants IS NOT NULL THEN
		RAISE EXCEPTION 'Cannot repair workflow data: tenant(s) % have zero users in user_country_accounts for fallback attribution', missing_tenants;
	END IF;
END $$;
--> statement-breakpoint
-- 2) Insert missing HE workflow_instance rows mapped from hazardous_event."approvalStatus" (Decision 4.5).
WITH tenant_fallback AS (
	SELECT DISTINCT ON (uca.country_accounts_id)
		uca.country_accounts_id,
		uca.user_id
	FROM public.user_country_accounts uca
	ORDER BY
		uca.country_accounts_id,
		uca.is_primary_admin DESC,
		(uca.role = 'admin') DESC,
		uca.added_at ASC,
		uca.user_id ASC
),
missing_he AS (
	SELECT
		he.id AS entity_id,
		'HE'::text AS entity_type,
		CASE he."approvalStatus"
			WHEN 'draft' THEN 'DRAFT'
			WHEN 'waiting-for-validation' THEN 'SUBMITTED'
			WHEN 'needs-revision' THEN 'REVISION_REQUESTED'
			WHEN 'validated' THEN 'APPROVED'
			WHEN 'published' THEN 'PUBLISHED'
			ELSE 'DRAFT'
		END AS status,
		he.created_by_user_id,
		he.updated_by_user_id,
		he.submitted_by_user_id,
		(he.submitted_at AT TIME ZONE 'UTC') AS he_submitted_at,
		he.validated_by_user_id,
		(he.validated_at AT TIME ZONE 'UTC') AS he_validated_at,
		he.published_by_user_id,
		(he.published_at AT TIME ZONE 'UTC') AS he_published_at,
		COALESCE((he.created_at AT TIME ZONE 'UTC'), CURRENT_TIMESTAMP) AS created_at,
		COALESCE((he.updated_at AT TIME ZONE 'UTC'), (he.created_at AT TIME ZONE 'UTC'), CURRENT_TIMESTAMP) AS updated_at,
		tf.user_id AS fallback_user_id
	FROM public.hazardous_event he
	LEFT JOIN public.workflow_instance wi
		ON wi.entity_id = he.id
		AND wi.entity_type = 'HE'
	LEFT JOIN tenant_fallback tf
		ON tf.country_accounts_id = he.country_accounts_id
	WHERE wi.id IS NULL
		AND he.country_accounts_id IS NOT NULL
)
INSERT INTO public.workflow_instance (
	entity_id,
	entity_type,
	status,
	submitted_by_user_id,
	submitted_at,
	validated_by_user_id,
	validated_at,
	approved_by_user_id,
	approved_at,
	published_by_user_id,
	published_at,
	created_at,
	updated_at
)
SELECT
	m.entity_id,
	m.entity_type,
	m.status,
	CASE
		WHEN m.status IN ('SUBMITTED', 'REVISION_REQUESTED')
			THEN COALESCE(m.submitted_by_user_id, m.updated_by_user_id, m.created_by_user_id, m.fallback_user_id)
		WHEN m.status IN ('APPROVED', 'PUBLISHED')
			AND m.submitted_by_user_id IS NOT NULL
			AND m.he_submitted_at IS NOT NULL
			THEN m.submitted_by_user_id
		ELSE NULL
	END AS submitted_by_user_id,
	CASE
		WHEN m.status IN ('SUBMITTED', 'REVISION_REQUESTED')
			THEN COALESCE(m.he_submitted_at, m.updated_at, m.created_at)
		WHEN m.status IN ('APPROVED', 'PUBLISHED')
			AND m.submitted_by_user_id IS NOT NULL
			AND m.he_submitted_at IS NOT NULL
			THEN m.he_submitted_at
		ELSE NULL
	END AS submitted_at,
	CASE
		WHEN m.status = 'PUBLISHED'
			THEN COALESCE(m.validated_by_user_id, m.published_by_user_id, m.updated_by_user_id, m.created_by_user_id, m.fallback_user_id)
		WHEN m.status = 'APPROVED'
			AND m.validated_by_user_id IS NOT NULL
			AND m.he_validated_at IS NOT NULL
			THEN m.validated_by_user_id
		ELSE NULL
	END AS validated_by_user_id,
	CASE
		WHEN m.status = 'PUBLISHED'
			THEN COALESCE(m.he_validated_at, m.he_published_at, m.updated_at, m.created_at)
		WHEN m.status = 'APPROVED'
			AND m.validated_by_user_id IS NOT NULL
			AND m.he_validated_at IS NOT NULL
			THEN m.he_validated_at
		ELSE NULL
	END AS validated_at,
	CASE
		WHEN m.status IN ('APPROVED', 'PUBLISHED')
			AND m.validated_by_user_id IS NOT NULL
			AND COALESCE(m.he_validated_at, m.he_published_at) IS NOT NULL
			THEN m.validated_by_user_id
		ELSE NULL
	END AS approved_by_user_id,
	CASE
		WHEN m.status IN ('APPROVED', 'PUBLISHED')
			AND m.validated_by_user_id IS NOT NULL
			AND COALESCE(m.he_validated_at, m.he_published_at) IS NOT NULL
			THEN COALESCE(m.he_validated_at, m.he_published_at)
		ELSE NULL
	END AS approved_at,
	CASE
		WHEN m.status = 'PUBLISHED'
			THEN COALESCE(m.published_by_user_id, m.validated_by_user_id, m.updated_by_user_id, m.created_by_user_id, m.fallback_user_id)
		ELSE NULL
	END AS published_by_user_id,
	CASE
		WHEN m.status = 'PUBLISHED'
			THEN COALESCE(m.he_published_at, m.he_validated_at, m.updated_at, m.created_at)
		ELSE NULL
	END AS published_at,
	m.created_at,
	m.updated_at
FROM missing_he m
ON CONFLICT (entity_id, entity_type) DO NOTHING;
--> statement-breakpoint
-- 3) Repair existing HE workflow_instance attribution pairs while preserving wi.status (Decisions 3.1-3.3, 4.5).
WITH tenant_fallback AS (
	SELECT DISTINCT ON (uca.country_accounts_id)
		uca.country_accounts_id,
		uca.user_id
	FROM public.user_country_accounts uca
	ORDER BY
		uca.country_accounts_id,
		uca.is_primary_admin DESC,
		(uca.role = 'admin') DESC,
		uca.added_at ASC,
		uca.user_id ASC
),
cleaned AS (
	SELECT
		wi.id,
		wi.status,
		wi.submitted_by_user_id,
		wi.submitted_at,
		CASE
			WHEN wi.validated_by_user_id IS NOT NULL
				AND EXISTS (
					SELECT 1
					FROM public.entity_validation_rejection evr
					WHERE evr.entity_id = wi.entity_id
						AND evr.entity_type = 'hazardous_event'
						AND evr.rejected_by_user_id = wi.validated_by_user_id
						AND (
							evr.rejected_at::timestamptz = wi.validated_at
							OR (evr.rejected_at AT TIME ZONE 'UTC') = wi.validated_at
						)
				)
				AND (
					he.validated_by_user_id IS DISTINCT FROM wi.validated_by_user_id
					OR (he.validated_at AT TIME ZONE 'UTC') IS DISTINCT FROM wi.validated_at
				)
				THEN NULL
			ELSE wi.validated_by_user_id
		END AS base_val_user,
		CASE
			WHEN wi.validated_by_user_id IS NOT NULL
				AND EXISTS (
					SELECT 1
					FROM public.entity_validation_rejection evr
					WHERE evr.entity_id = wi.entity_id
						AND evr.entity_type = 'hazardous_event'
						AND evr.rejected_by_user_id = wi.validated_by_user_id
						AND (
							evr.rejected_at::timestamptz = wi.validated_at
							OR (evr.rejected_at AT TIME ZONE 'UTC') = wi.validated_at
						)
				)
				AND (
					he.validated_by_user_id IS DISTINCT FROM wi.validated_by_user_id
					OR (he.validated_at AT TIME ZONE 'UTC') IS DISTINCT FROM wi.validated_at
				)
				THEN NULL
			ELSE wi.validated_at
		END AS base_val_at,
		wi.approved_by_user_id,
		wi.approved_at,
		wi.published_by_user_id,
		wi.published_at,
		wi.created_at AS wi_created_at,
		wi.updated_at AS wi_updated_at,
		he.created_by_user_id AS he_created_by_user_id,
		he.updated_by_user_id AS he_updated_by_user_id,
		he.submitted_by_user_id AS he_submitted_by_user_id,
		(he.submitted_at AT TIME ZONE 'UTC') AS he_submitted_at,
		he.validated_by_user_id AS he_validated_by_user_id,
		(he.validated_at AT TIME ZONE 'UTC') AS he_validated_at,
		he.published_by_user_id AS he_published_by_user_id,
		(he.published_at AT TIME ZONE 'UTC') AS he_published_at,
		(he.created_at AT TIME ZONE 'UTC') AS he_created_at,
		(he.updated_at AT TIME ZONE 'UTC') AS he_updated_at,
		tf.user_id AS fallback_user_id
	FROM public.workflow_instance wi
	JOIN public.hazardous_event he
		ON he.id = wi.entity_id
	LEFT JOIN tenant_fallback tf
		ON tf.country_accounts_id = he.country_accounts_id
	WHERE wi.entity_type = 'HE'
		AND wi.status <> 'REJECTED'
		AND he.country_accounts_id IS NOT NULL
),
computed AS (
	SELECT
		c.id,
		CASE
			WHEN c.status = 'DRAFT' THEN NULL
			WHEN c.status IN ('SUBMITTED', 'REVISION_REQUESTED')
				THEN COALESCE(
					c.submitted_by_user_id,
					c.he_submitted_by_user_id,
					c.he_updated_by_user_id,
					c.he_created_by_user_id,
					c.fallback_user_id
				)
			WHEN (c.submitted_by_user_id IS NOT NULL OR c.submitted_at IS NOT NULL)
				AND COALESCE(c.submitted_by_user_id, c.he_submitted_by_user_id) IS NOT NULL
				AND COALESCE(c.submitted_at, c.he_submitted_at) IS NOT NULL
				THEN COALESCE(c.submitted_by_user_id, c.he_submitted_by_user_id)
			ELSE NULL
		END AS new_submitted_by_user_id,
		CASE
			WHEN c.status = 'DRAFT' THEN NULL
			WHEN c.status IN ('SUBMITTED', 'REVISION_REQUESTED')
				THEN COALESCE(
					c.submitted_at,
					c.he_submitted_at,
					c.he_updated_at,
					c.he_created_at,
					c.wi_updated_at,
					c.wi_created_at
				)
			WHEN (c.submitted_by_user_id IS NOT NULL OR c.submitted_at IS NOT NULL)
				AND COALESCE(c.submitted_by_user_id, c.he_submitted_by_user_id) IS NOT NULL
				AND COALESCE(c.submitted_at, c.he_submitted_at) IS NOT NULL
				THEN COALESCE(c.submitted_at, c.he_submitted_at)
			ELSE NULL
		END AS new_submitted_at,
		CASE
			WHEN c.status = 'DRAFT' THEN NULL
			WHEN c.status IN ('SUBMITTED', 'REVISION_REQUESTED')
				AND c.base_val_user IS NOT NULL
				AND c.base_val_at IS NOT NULL
				THEN c.base_val_user
			WHEN c.status = 'APPROVED'
				AND COALESCE(c.he_validated_by_user_id, c.base_val_user) IS NOT NULL
				AND COALESCE(c.he_validated_at, c.base_val_at) IS NOT NULL
				THEN COALESCE(c.he_validated_by_user_id, c.base_val_user)
			WHEN c.status = 'PUBLISHED'
				THEN COALESCE(
					c.he_validated_by_user_id,
					c.base_val_user,
					c.he_published_by_user_id,
					c.published_by_user_id,
					c.approved_by_user_id,
					c.he_updated_by_user_id,
					c.he_created_by_user_id,
					c.fallback_user_id
				)
			ELSE NULL
		END AS new_validated_by_user_id,
		CASE
			WHEN c.status = 'DRAFT' THEN NULL
			WHEN c.status IN ('SUBMITTED', 'REVISION_REQUESTED')
				AND c.base_val_user IS NOT NULL
				AND c.base_val_at IS NOT NULL
				THEN c.base_val_at
			WHEN c.status = 'APPROVED'
				AND COALESCE(c.he_validated_by_user_id, c.base_val_user) IS NOT NULL
				AND COALESCE(c.he_validated_at, c.base_val_at) IS NOT NULL
				THEN COALESCE(c.he_validated_at, c.base_val_at)
			WHEN c.status = 'PUBLISHED'
				THEN COALESCE(
					c.he_validated_at,
					c.base_val_at,
					c.he_published_at,
					c.published_at,
					c.approved_at,
					c.he_updated_at,
					c.he_created_at,
					c.wi_updated_at,
					c.wi_created_at
				)
			ELSE NULL
		END AS new_validated_at,
		CASE
			WHEN c.status IN ('APPROVED', 'PUBLISHED')
				AND (c.approved_by_user_id IS NOT NULL OR c.approved_at IS NOT NULL)
				AND COALESCE(c.approved_by_user_id, c.he_validated_by_user_id, c.he_published_by_user_id) IS NOT NULL
				AND COALESCE(c.approved_at, c.he_validated_at, c.he_published_at, c.published_at) IS NOT NULL
				THEN COALESCE(c.approved_by_user_id, c.he_validated_by_user_id, c.he_published_by_user_id)
			ELSE NULL
		END AS new_approved_by_user_id,
		CASE
			WHEN c.status IN ('APPROVED', 'PUBLISHED')
				AND (c.approved_by_user_id IS NOT NULL OR c.approved_at IS NOT NULL)
				AND COALESCE(c.approved_by_user_id, c.he_validated_by_user_id, c.he_published_by_user_id) IS NOT NULL
				AND COALESCE(c.approved_at, c.he_validated_at, c.he_published_at, c.published_at) IS NOT NULL
				THEN COALESCE(c.approved_at, c.he_validated_at, c.he_published_at, c.published_at)
			ELSE NULL
		END AS new_approved_at,
		CASE
			WHEN c.status = 'PUBLISHED'
				THEN COALESCE(
					c.published_by_user_id,
					c.he_published_by_user_id,
					c.he_validated_by_user_id,
					c.base_val_user,
					c.approved_by_user_id,
					c.he_updated_by_user_id,
					c.he_created_by_user_id,
					c.fallback_user_id
				)
			ELSE NULL
		END AS new_published_by_user_id,
		CASE
			WHEN c.status = 'PUBLISHED'
				THEN COALESCE(
					c.published_at,
					c.he_published_at,
					c.he_validated_at,
					c.base_val_at,
					c.approved_at,
					c.he_updated_at,
					c.he_created_at,
					c.wi_updated_at,
					c.wi_created_at
				)
			ELSE NULL
		END AS new_published_at
	FROM cleaned c
)
UPDATE public.workflow_instance wi
SET
	submitted_by_user_id = cp.new_submitted_by_user_id,
	submitted_at = cp.new_submitted_at,
	validated_by_user_id = cp.new_validated_by_user_id,
	validated_at = cp.new_validated_at,
	approved_by_user_id = cp.new_approved_by_user_id,
	approved_at = cp.new_approved_at,
	published_by_user_id = cp.new_published_by_user_id,
	published_at = cp.new_published_at
FROM computed cp
WHERE wi.id = cp.id
	AND (
		wi.submitted_by_user_id IS DISTINCT FROM cp.new_submitted_by_user_id
		OR wi.submitted_at IS DISTINCT FROM cp.new_submitted_at
		OR wi.validated_by_user_id IS DISTINCT FROM cp.new_validated_by_user_id
		OR wi.validated_at IS DISTINCT FROM cp.new_validated_at
		OR wi.approved_by_user_id IS DISTINCT FROM cp.new_approved_by_user_id
		OR wi.approved_at IS DISTINCT FROM cp.new_approved_at
		OR wi.published_by_user_id IS DISTINCT FROM cp.new_published_by_user_id
		OR wi.published_at IS DISTINCT FROM cp.new_published_at
	);
--> statement-breakpoint
-- 4) Repair cross-tenant workflow_history.acting_user_id values seeded by global fallback_user (Decision 3.4).
WITH tenant_fallback AS (
	SELECT DISTINCT ON (uca.country_accounts_id)
		uca.country_accounts_id,
		uca.user_id
	FROM public.user_country_accounts uca
	ORDER BY
		uca.country_accounts_id,
		uca.is_primary_admin DESC,
		(uca.role = 'admin') DESC,
		uca.added_at ASC,
		uca.user_id ASC
)
UPDATE public.workflow_history wh
SET acting_user_id = COALESCE(he.updated_by_user_id, he.created_by_user_id, tf.user_id)
FROM public.workflow_instance wi
JOIN public.hazardous_event he
	ON he.id = wi.entity_id
LEFT JOIN tenant_fallback tf
	ON tf.country_accounts_id = he.country_accounts_id
WHERE wh.instance_id = wi.id
	AND wi.entity_type = 'HE'
	AND he.country_accounts_id IS NOT NULL
	AND COALESCE(he.updated_by_user_id, he.created_by_user_id, tf.user_id) IS NOT NULL
	AND NOT EXISTS (
		SELECT 1
		FROM public.user_country_accounts uca
		WHERE uca.user_id = wh.acting_user_id
			AND uca.country_accounts_id = he.country_accounts_id
	)
	AND wh.acting_user_id IS DISTINCT FROM he.created_by_user_id
	AND wh.acting_user_id IS DISTINCT FROM he.updated_by_user_id
	AND wh.acting_user_id IS DISTINCT FROM he.submitted_by_user_id
	AND wh.acting_user_id IS DISTINCT FROM he.validated_by_user_id
	AND wh.acting_user_id IS DISTINCT FROM he.published_by_user_id
	AND wh.acting_user_id IS DISTINCT FROM COALESCE(he.updated_by_user_id, he.created_by_user_id, tf.user_id);
--> statement-breakpoint
-- 5) Seed initial workflow_history using tenant-scoped fallback for any HE workflow_instance without history.
WITH tenant_fallback AS (
	SELECT DISTINCT ON (uca.country_accounts_id)
		uca.country_accounts_id,
		uca.user_id
	FROM public.user_country_accounts uca
	ORDER BY
		uca.country_accounts_id,
		uca.is_primary_admin DESC,
		(uca.role = 'admin') DESC,
		uca.added_at ASC,
		uca.user_id ASC
),
latest_rejection AS (
	SELECT DISTINCT ON (evr.entity_id)
		evr.entity_id,
		evr.rejected_by_user_id,
		(evr.rejected_at AT TIME ZONE 'UTC') AS rejected_at
	FROM public.entity_validation_rejection evr
	WHERE evr.entity_type = 'hazardous_event'
	ORDER BY evr.entity_id, evr.rejected_at DESC, evr.id DESC
),
base AS (
	SELECT
		wi.id AS instance_id,
		wi.status,
		wi.created_at,
		wi.updated_at,
		he.created_by_user_id,
		he.updated_by_user_id,
		COALESCE(wi.submitted_by_user_id, he.submitted_by_user_id) AS submitted_by_user_id,
		COALESCE(wi.submitted_at, (he.submitted_at AT TIME ZONE 'UTC')) AS submitted_at,
		COALESCE(wi.validated_by_user_id, he.validated_by_user_id) AS validated_by_user_id,
		COALESCE(wi.validated_at, (he.validated_at AT TIME ZONE 'UTC')) AS validated_at,
		COALESCE(wi.published_by_user_id, he.published_by_user_id) AS published_by_user_id,
		COALESCE(wi.published_at, (he.published_at AT TIME ZONE 'UTC')) AS published_at,
		lr.rejected_by_user_id,
		lr.rejected_at,
		tf.user_id AS fallback_user_id
	FROM public.workflow_instance wi
	JOIN public.hazardous_event he
		ON he.id = wi.entity_id
	LEFT JOIN latest_rejection lr
		ON lr.entity_id = he.id
	LEFT JOIN tenant_fallback tf
		ON tf.country_accounts_id = he.country_accounts_id
	WHERE wi.entity_type = 'HE'
		AND wi.status <> 'REJECTED'
		AND he.country_accounts_id IS NOT NULL
		AND NOT EXISTS (
			SELECT 1
			FROM public.workflow_history wh
			WHERE wh.instance_id = wi.id
		)
),
events AS (
	SELECT
		b.instance_id,
		NULL::text AS from_status,
		'DRAFT'::text AS to_status,
		COALESCE(
			b.created_by_user_id,
			b.updated_by_user_id,
			b.submitted_by_user_id,
			b.validated_by_user_id,
			b.published_by_user_id,
			b.rejected_by_user_id,
			b.fallback_user_id
		) AS acting_user_id,
		b.created_at AS occurred_at
	FROM base b

	UNION ALL

	SELECT
		b.instance_id,
		'DRAFT'::text AS from_status,
		'SUBMITTED'::text AS to_status,
		COALESCE(
			b.submitted_by_user_id,
			b.updated_by_user_id,
			b.created_by_user_id,
			b.fallback_user_id
		) AS acting_user_id,
		COALESCE(b.submitted_at, b.created_at) AS occurred_at
	FROM base b
	WHERE b.status IN ('SUBMITTED', 'REVISION_REQUESTED', 'APPROVED', 'PUBLISHED')

	UNION ALL

	SELECT
		b.instance_id,
		'SUBMITTED'::text AS from_status,
		'REVISION_REQUESTED'::text AS to_status,
		COALESCE(
			b.rejected_by_user_id,
			b.updated_by_user_id,
			b.created_by_user_id,
			b.fallback_user_id
		) AS acting_user_id,
		COALESCE(b.rejected_at, b.updated_at, b.created_at) AS occurred_at
	FROM base b
	WHERE b.status = 'REVISION_REQUESTED'

	UNION ALL

	SELECT
		b.instance_id,
		'SUBMITTED'::text AS from_status,
		'APPROVED'::text AS to_status,
		COALESCE(
			b.validated_by_user_id,
			b.updated_by_user_id,
			b.created_by_user_id,
			b.fallback_user_id
		) AS acting_user_id,
		COALESCE(b.validated_at, b.updated_at, b.created_at) AS occurred_at
	FROM base b
	WHERE b.status IN ('APPROVED', 'PUBLISHED')

	UNION ALL

	SELECT
		b.instance_id,
		'APPROVED'::text AS from_status,
		'PUBLISHED'::text AS to_status,
		COALESCE(
			b.published_by_user_id,
			b.validated_by_user_id,
			b.updated_by_user_id,
			b.created_by_user_id,
			b.fallback_user_id
		) AS acting_user_id,
		COALESCE(b.published_at, b.updated_at, b.created_at) AS occurred_at
	FROM base b
	WHERE b.status = 'PUBLISHED'
)
INSERT INTO public.workflow_history (
	instance_id,
	from_status,
	to_status,
	acting_user_id,
	occurred_at,
	comment
)
SELECT
	e.instance_id,
	e.from_status,
	e.to_status,
	e.acting_user_id,
	e.occurred_at,
	NULL::text AS comment
FROM events e
WHERE e.acting_user_id IS NOT NULL;
