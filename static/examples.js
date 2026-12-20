// Example queries shown in the Examples panel. Every one is run by tests/test_live.py.
window.PLAYGROUND_EXAMPLES = [
  {
    title: "Planets by number of moons",
    description: "Sort the solar system's planets by how many moons they have.",
    sql: `SELECT name, number_of_moons, mean_temperature, gravity
FROM public.astronomy.planets
ORDER BY number_of_moons DESC`,
  },
  {
    title: "How many stars are in the catalogue?",
    description: "Count every star in the Hipparcos catalogue.",
    sql: `SELECT COUNT(*) AS stars
FROM public.astronomy.stars`,
  },
  {
    title: "Nearest stars (by parallax)",
    description: "Turn parallax into distance and list the closest stars.",
    sql: `-- Parallax is in milliarcseconds; 1000 / Plx is the distance in parsecs
SELECT HIP, Vmag, Plx, ROUND(1000 / Plx, 2) AS distance_pc
FROM public.astronomy.stars
WHERE Plx > 100
ORDER BY Plx DESC`,
  },
  {
    title: "Brightest stars in the sky",
    description: "The twenty stars with the lowest visual magnitude.",
    sql: `SELECT HIP, Vmag, B_V AS colour_index
FROM public.astronomy.stars
WHERE Vmag IS NOT NULL
ORDER BY Vmag
LIMIT 20`,
  },
  {
    title: "How exoplanets are found",
    description: "Group exoplanets by discovery method.",
    sql: `SELECT discoverymethod,
       COUNT(*) AS planets,
       MIN(disc_year) AS first_found
FROM public.astronomy.exoplanets
WHERE default_flag = 1
GROUP BY discoverymethod
ORDER BY planets DESC`,
  },
  {
    title: "Exoplanet discoveries per year",
    description: "How many exoplanets were found each year.",
    sql: `SELECT disc_year, COUNT(*) AS discovered
FROM public.astronomy.exoplanets
WHERE default_flag = 1
GROUP BY disc_year
ORDER BY disc_year`,
  },
  {
    title: "Stars with the most known planets",
    description: "Host stars ranked by their number of planets.",
    sql: `SELECT hostname, COUNT(*) AS planets, MIN(sy_dist) AS distance_pc
FROM public.astronomy.exoplanets
WHERE default_flag = 1
GROUP BY hostname
ORDER BY planets DESC, hostname
LIMIT 10`,
  },
  {
    title: "Biggest moons, with their planet (join)",
    description: "Join moons to their orbits and rank them by size.",
    sql: `SELECT m.satellite, m.planet, m.mean_radius_km, o.period_days
FROM public.astronomy.moons AS m
LEFT JOIN public.astronomy.moon_orbits AS o
  ON o.satellite = m.satellite AND o.planet = m.planet
WHERE m.mean_radius_km IS NOT NULL
ORDER BY m.mean_radius_km DESC
LIMIT 15`,
  },
  {
    title: "Rank planets within each system (window function)",
    description: "RANK() OVER (PARTITION BY …) orders planets by mass inside each star system.",
    sql: `SELECT hostname, pl_name, pl_bmasse,
       RANK() OVER (PARTITION BY hostname ORDER BY pl_bmasse DESC) AS mass_rank
FROM public.astronomy.exoplanets
WHERE default_flag = 1 AND sy_pnum >= 5 AND pl_bmasse IS NOT NULL
ORDER BY hostname, mass_rank`,
  },
  {
    title: "Running total with a CTE and LAG",
    description: "A WITH clause, a cumulative SUM() OVER and year-on-year change with LAG().",
    sql: `WITH per_year AS (
  SELECT disc_year, COUNT(*) AS discovered
  FROM public.astronomy.exoplanets
  WHERE default_flag = 1
  GROUP BY disc_year
)
SELECT disc_year, discovered,
       SUM(discovered) OVER (ORDER BY disc_year) AS running_total,
       discovered - LAG(discovered) OVER (ORDER BY disc_year) AS change
FROM per_year
ORDER BY disc_year`,
  },
  {
    title: "Bucket rows with CASE",
    description: "Classify exoplanets by mass with CASE, then aggregate each class.",
    sql: `SELECT CASE
         WHEN pl_bmasse < 2 THEN 'Earth-like'
         WHEN pl_bmasse < 10 THEN 'Super-Earth'
         WHEN pl_bmasse < 50 THEN 'Neptune-like'
         ELSE 'Gas giant'
       END AS size_class,
       COUNT(*) AS planets,
       ROUND(MEDIAN(pl_orbper), 1) AS median_orbit_days
FROM public.astronomy.exoplanets
WHERE default_flag = 1 AND pl_bmasse IS NOT NULL
GROUP BY size_class
ORDER BY planets DESC`,
  },
  {
    title: "Median and HAVING",
    description: "MEDIAN() per group, keeping only groups with ten or more rows.",
    sql: `SELECT discoverymethod,
       COUNT(*) AS planets,
       ROUND(MEDIAN(sy_dist), 1) AS median_distance_pc,
       ROUND(MAX(sy_dist), 1) AS farthest_pc
FROM public.astronomy.exoplanets
WHERE default_flag = 1 AND sy_dist IS NOT NULL
GROUP BY discoverymethod
HAVING COUNT(*) >= 10
ORDER BY median_distance_pc DESC`,
  },
  {
    title: "See the query plan (EXPLAIN)",
    description: "How the engine will run an aggregation over Parquet, without running it.",
    sql: `EXPLAIN
SELECT discoverymethod, COUNT(*)
FROM public.astronomy.exoplanets
WHERE disc_year > 2015
GROUP BY discoverymethod`,
  },
  {
    title: "Most eccentric moon orbits",
    description: "The moons with the least circular orbits.",
    sql: `SELECT satellite, planet, eccentricity, inclination_deg, period_days
FROM public.astronomy.moon_orbits
ORDER BY eccentricity DESC
LIMIT 10`,
  },
  {
    title: "The next total solar eclipses",
    description: "Filter a timestamp against NOW() to find what's coming up.",
    sql: `SELECT greatest_eclipse_ut, latitude, longitude,
       central_duration_s, path_width_km
FROM public.astronomy.solar_eclipses
WHERE eclipse_kind = 'Total'
  AND greatest_eclipse_ut > NOW()
ORDER BY greatest_eclipse_ut
LIMIT 10`,
  },
  {
    title: "Longest total eclipses in five thousand years",
    description: "Rank totalities by how long the Sun stays covered.",
    sql: `SELECT calendar_date, saros, central_duration_s,
       ROUND(central_duration_s / 60.0, 1) AS minutes
FROM public.astronomy.solar_eclipses
WHERE eclipse_kind = 'Total'
ORDER BY central_duration_s DESC
LIMIT 10`,
  },
  {
    title: "Eclipse types by millennium",
    description: "Bucket years with integer arithmetic, then count each kind.",
    sql: `-- Years before 1 are astronomical: year 0 is 1 BCE
SELECT FLOOR(year / 1000.0) * 1000 AS millennium_start,
       eclipse_kind,
       COUNT(*) AS eclipses
FROM public.astronomy.solar_eclipses
GROUP BY FLOOR(year / 1000.0) * 1000, eclipse_kind
ORDER BY millennium_start, eclipse_kind`,
  },
  {
    title: "Built-in sample data: $planets",
    description: "Query the sample data that ships with the engine.",
    sql: `-- $planets ships with the engine itself: no catalog involved
SELECT name, diameter, number_of_moons
FROM $planets
ORDER BY diameter DESC`,
  },
  {
    title: "Describe a table",
    description: "List a table's columns and their types.",
    sql: `SHOW COLUMNS FROM public.astronomy.planets`,
  },
];
