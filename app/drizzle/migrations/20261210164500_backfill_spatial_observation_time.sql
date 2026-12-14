WITH null_obs AS (
	SELECT
		obs.id,
		obs.hazardous_event_id,
		COALESCE((he.created_at AT TIME ZONE 'UTC'), obs.created_at) AS base_time,
		ROW_NUMBER() OVER (
			PARTITION BY obs.hazardous_event_id
			ORDER BY obs.created_at ASC, obs.id ASC
		) - 1 AS dup_offset
	FROM public.hazardous_event_spatial_observation obs
	LEFT JOIN public.hazardous_event he
		ON he.id = obs.hazardous_event_id
	WHERE obs.observation_time IS NULL
),
resolved AS (
	SELECT
		n.id,
		CASE
			WHEN NOT EXISTS (
				SELECT 1
				FROM public.hazardous_event_spatial_observation ex
				WHERE ex.hazardous_event_id = n.hazardous_event_id
					AND ex.observation_time IS NOT NULL
					AND ex.observation_time <= n.base_time
					AND ex.observation_time >= n.base_time - (n.dup_offset * INTERVAL '1 millisecond')
			)
				THEN n.base_time - (n.dup_offset * INTERVAL '1 millisecond')
			ELSE (
				SELECT LEAST(n.base_time, MIN(ex.observation_time))
					- ((n.dup_offset + 1) * INTERVAL '1 millisecond')
				FROM public.hazardous_event_spatial_observation ex
				WHERE ex.hazardous_event_id = n.hazardous_event_id
					AND ex.observation_time IS NOT NULL
			)
		END AS resolved_time
	FROM null_obs n
)
UPDATE public.hazardous_event_spatial_observation obs
SET
	observation_time = resolved.resolved_time
FROM resolved
WHERE obs.id = resolved.id;
--> statement-breakpoint
ALTER TABLE public.hazardous_event_spatial_observation
ALTER COLUMN observation_time SET NOT NULL;
