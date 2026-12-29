-- Crossing x direction x lane x weekday or weekend x local hour, over ALL stored history: the wait that is
-- usual for a day like today at this hour. The page leads with it because it still holds when the newest
-- readings are hours old. Seven weekdays are too thin to split by (agg_wait_by_weekday_hour); two groups fill fast.
--   valid_days     local dates with at least one estimate in that hour
--   max_delay_min  the highest estimate stored, shown beside the median: most medians are 0
select
    crossing_id,
    direction,
    lane,
    if(isodow(timezone(iana_zone, reading_at)) >= 6, 'weekend', 'weekday') as day_type,
    hour(timezone(iana_zone, reading_at)) as local_hour,
    count(delay_min) as n,
    count(distinct cast(timezone(iana_zone, reading_at) as date)) filter (where delay_min is not null) as valid_days,
    median(delay_min) as median_delay_min,
    max(delay_min) as max_delay_min
from {{ ref('fct_wait_readings') }}
group by all
order by all
