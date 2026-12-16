// Example queries shown in the Examples panel. Every one is run by tests/test_examples.py.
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
    title: "Most eccentric moon orbits",
    description: "The moons with the least circular orbits.",
    sql: `SELECT satellite, planet, eccentricity, inclination_deg, period_days
FROM public.astronomy.moon_orbits
ORDER BY eccentricity DESC
LIMIT 10`,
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
