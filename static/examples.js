// Example queries shown in the Examples panel. Every one is run by tests/test_examples.py.
window.PLAYGROUND_EXAMPLES = [
  {
    title: "Planets by number of moons",
    sql: `SELECT name, number_of_moons, mean_temperature, gravity
FROM public.astronomy.planets
ORDER BY number_of_moons DESC`,
  },
  {
    title: "How many stars are in the catalogue?",
    sql: `SELECT COUNT(*) AS stars
FROM public.astronomy.stars`,
  },
  {
    title: "Nearest stars (by parallax)",
    sql: `-- Parallax is in milliarcseconds; 1000 / Plx is the distance in parsecs
SELECT HIP, Vmag, Plx, ROUND(1000 / Plx, 2) AS distance_pc
FROM public.astronomy.stars
WHERE Plx > 100
ORDER BY Plx DESC`,
  },
  {
    title: "Brightest stars in the sky",
    sql: `SELECT HIP, Vmag, B_V AS colour_index
FROM public.astronomy.stars
WHERE Vmag IS NOT NULL
ORDER BY Vmag
LIMIT 20`,
  },
  {
    title: "How exoplanets are found",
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
    sql: `SELECT disc_year, COUNT(*) AS discovered
FROM public.astronomy.exoplanets
WHERE default_flag = 1
GROUP BY disc_year
ORDER BY disc_year`,
  },
  {
    title: "Stars with the most known planets",
    sql: `SELECT hostname, COUNT(*) AS planets, MIN(sy_dist) AS distance_pc
FROM public.astronomy.exoplanets
WHERE default_flag = 1
GROUP BY hostname
ORDER BY planets DESC, hostname
LIMIT 10`,
  },
  {
    title: "Biggest moons, with their planet (join)",
    sql: `SELECT m.satellite, m.planet, m.mean_radius_km, o.period_days
FROM public.astronomy.moons AS m
LEFT JOIN public.astronomy.moon_orbits AS o
  ON o.satellite = m.satellite AND o.planet = m.planet
WHERE m.mean_radius_km IS NOT NULL
ORDER BY m.mean_radius_km DESC
LIMIT 15`,
  },
  {
    title: "Most eccentric moon orbits",
    sql: `SELECT satellite, planet, eccentricity, inclination_deg, period_days
FROM public.astronomy.moon_orbits
ORDER BY eccentricity DESC
LIMIT 10`,
  },
  {
    title: "Built-in sample data: $planets",
    sql: `-- $planets ships with the engine itself: no catalog involved
SELECT name, diameter, number_of_moons
FROM $planets
ORDER BY diameter DESC`,
  },
  {
    title: "Describe a table",
    sql: `SHOW COLUMNS FROM public.astronomy.planets`,
  },
];
