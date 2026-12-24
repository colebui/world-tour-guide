// What someone is into, and what that means to Google. The app has the same nine (Interest.swift),
// but only knows their names: the place types live here, so a type Google renames can be fixed
// without an app update. All types: https://developers.google.com/maps/documentation/places/web-service/place-types

export const INTERESTS = [
  "sightseeing", "food", "drinks", "coffee", "outdoors", "museums", "activities", "nightlife", "shopping",
] as const;

export type Interest = (typeof INTERESTS)[number];

export function isInterest(value: unknown): value is Interest {
  return INTERESTS.includes(value as Interest);
}

/** `fallback` holds long-standing types, for when Google rejects one of the newer ones. */
export const PLACE_TYPES: Record<Interest, { types: string[]; fallback: string[] }> = {
  sightseeing: {
    types: ["tourist_attraction", "historical_landmark", "monument", "cultural_landmark", "historical_place", "observation_deck"],
    fallback: ["tourist_attraction", "historical_landmark", "monument"],
  },
  food: { types: ["restaurant"], fallback: ["restaurant"] },
  drinks: { types: ["bar", "pub", "wine_bar", "cocktail_bar"], fallback: ["bar"] },
  coffee: { types: ["cafe", "coffee_shop", "bakery", "dessert_shop"], fallback: ["cafe", "bakery"] },
  outdoors: {
    types: ["park", "national_park", "hiking_area", "garden", "botanical_garden", "beach"],
    fallback: ["park", "national_park"],
  },
  museums: { types: ["museum", "art_gallery"], fallback: ["museum", "art_gallery"] },
  activities: {
    types: ["amusement_park", "zoo", "aquarium", "bowling_alley", "water_park"],
    fallback: ["amusement_park", "zoo", "aquarium"],
  },
  nightlife: { types: ["night_club", "live_music_venue", "comedy_club"], fallback: ["night_club"] },
  shopping: { types: ["shopping_mall", "market", "book_store", "gift_shop"], fallback: ["shopping_mall"] },
};

/** What the map shows with no filter on: places worth a guide, rather than every shop. */
export const SIGHT_TYPES = [
  "tourist_attraction", "museum", "art_gallery", "historical_landmark", "monument", "cultural_landmark",
  "historical_place", "park", "national_park", "zoo", "aquarium", "amusement_park", "church", "mosque",
  "synagogue", "hindu_temple",
];
