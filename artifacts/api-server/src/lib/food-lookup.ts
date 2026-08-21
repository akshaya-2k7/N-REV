import { db, foodsTable } from "@workspace/db";
import { eq, and, sql, asc } from "drizzle-orm";
import type { FoodRow } from "@workspace/db";

const FOOD_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes instead of 5
// Loading every primary record (currently about 40k rows) transfers far more
// data than the planner can use and made a cold request take 60-90 seconds.
// A stable, sizeable candidate set keeps plans varied while making startup
// bounded. Ordering is important so every process builds the same plan.
const RECOMMENDATION_FOOD_LIMIT = 5000;
let foodCache: { rows: FoodRow[]; expiresAt: number } | null = null;
let foodCacheLoad: Promise<FoodRow[]> | null = null;

// Cache for countries and regions to avoid repeated DB queries
let countriesCache: { data: string[]; expiresAt: number } | null = null;
let regionsCache: Map<string, { data: string[]; expiresAt: number }> = new Map();

/**
 * Normalize a food name for matching.
 * Mirrors the Python norm_name behavior used in the dataset pipeline.
 */
export function normalizeFoodName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export async function lookupFoodByName(name: string): Promise<FoodRow | null> {
  const normalized = normalizeFoodName(name);
  if (!normalized) return null;

  // Search PRIMARY first by normalized name
  const primaryCandidates = await db
    .select()
    .from(foodsTable)
    .where(eq(foodsTable.tier, "primary"));

  const primaryMatch = primaryCandidates.find(
    (f) => normalizeFoodName(f.name) === normalized
  );
  if (primaryMatch) return primaryMatch;

  // Fallback to EXTENDED by normalized name
  const extendedCandidates = await db
    .select()
    .from(foodsTable)
    .where(eq(foodsTable.tier, "extended"));

  const extendedMatch = extendedCandidates.find(
    (f) => normalizeFoodName(f.name) === normalized
  );
  if (extendedMatch) return extendedMatch;

  return null;
}

export async function getAllFoodsForRecommendations(): Promise<FoodRow[]> {
  if (foodCache && foodCache.expiresAt > Date.now()) {
    return foodCache.rows;
  }

  // Deduplicate concurrent cold-cache requests from the dashboard's parallel queries.
  if (!foodCacheLoad) {
    foodCacheLoad = db
      .select()
      .from(foodsTable)
      .where(eq(foodsTable.tier, "primary"))
      .orderBy(asc(foodsTable.id))
      .limit(RECOMMENDATION_FOOD_LIMIT)
      .then((all) => {
        foodCache = { rows: all, expiresAt: Date.now() + FOOD_CACHE_TTL_MS };
        return all;
      })
      .finally(() => {
        foodCacheLoad = null;
      });
  }

  return foodCacheLoad;
}

/**
 * Get all unique countries from the foods database (with caching)
 */
export async function getAllCountries(): Promise<string[]> {
  // Check cache first
  if (countriesCache && countriesCache.expiresAt > Date.now()) {
    return countriesCache.data;
  }

  try {
    // Fetch all foods (already cached) and extract unique countries
    const foods = await getAllFoodsForRecommendations();
    const countries = [...new Set(foods.map((f) => f.country).filter((c): c is string => c !== null))];
    const sorted = countries.sort();

    // Cache the result
    countriesCache = { data: sorted, expiresAt: Date.now() + FOOD_CACHE_TTL_MS };
    return sorted;
  } catch (error) {
    console.error("Failed to fetch countries:", error);
    return [];
  }
}

/**
 * Get all regions for a specific country (with caching)
 */
export async function getRegionsByCountry(country: string): Promise<string[]> {
  // Check cache first
  const cached = regionsCache.get(country);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  try {
    // Fetch all foods (already cached) and filter by country
    const foods = await getAllFoodsForRecommendations();
    const regions = [
      ...new Set(
        foods
          .filter((f) => f.country === country)
          .map((f) => f.region)
          .filter((r): r is string => r !== null)
      ),
    ];
    const sorted = regions.sort();

    // Cache the result
    regionsCache.set(country, { data: sorted, expiresAt: Date.now() + FOOD_CACHE_TTL_MS });
    return sorted;
  } catch (error) {
    console.error(`Failed to fetch regions for ${country}:`, error);
    return [];
  }
}

/**
 * Filter foods by country and optional region
 */
export async function getFoodsByCountry(
  country: string,
  region?: string
): Promise<FoodRow[]> {
  try {
    // Fetch all foods (already cached) and filter in memory
    const foods = await getAllFoodsForRecommendations();

    let filtered = foods.filter((f) => f.country === country);
    if (region) {
      filtered = filtered.filter((f) => f.region === region);
    }

    return filtered;
  } catch (error) {
    console.error(`Failed to fetch foods by country ${country}:`, error);
    return [];
  }
}
