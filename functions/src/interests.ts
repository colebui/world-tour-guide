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

/** The kinds that people write articles about. Bars, cafés and shops hardly ever have one. */
export const WELL_KNOWN_KINDS: readonly Interest[] = ["sightseeing", "museums", "outdoors", "activities"];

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

/** Google calls these attractions, and their good ratings put them first, but there's nothing to see. */
const TRAVEL_SERVICES = ["tour_agency", "travel_agency", "tourist_information_center", "visitor_center"];

const HOTELS = [
  "hotel", "resort_hotel", "extended_stay_hotel", "motel", "inn", "hostel", "guest_house", "bed_and_breakfast", "lodging",
];

/**
 * What a search for `types` leaves out, going by what a place mainly is. To Google a big hotel is also a
 * restaurant and a bar. Only the few that are an attraction too are worth seeing, so sights keep those.
 */
export function leftOut(types: string[]): string[] {
  return types.includes("tourist_attraction") ? TRAVEL_SERVICES : [...TRAVEL_SERVICES, ...HOTELS];
}

/** These say who runs a place, not what it is. A state's capitol, for example, is a local government office to Google. */
export const OFFICES = [
  "local_government_office", "government_office", "corporate_office", "association_or_organization",
  "non_profit_organization", "service",
];
