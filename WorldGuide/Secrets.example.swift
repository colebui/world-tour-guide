import Foundation

// Keys and addresses for your own copy of the app. Run `scripts/setup-ios.sh` from the repo root: it
// copies this file to WorldGuide/WorldGuide/Secrets.swift, which git ignores. Fill in the values there.
enum Secrets {
    // Google Cloud API key with the Places API and Routes API turned on.
    static let googlePlacesKey = "YOUR_GOOGLE_PLACES_API_KEY"

    // Printed by `firebase deploy --only functions`. Both address styles work:
    //   https://us-central1-<project>.cloudfunctions.net/getPlaceContent
    //   https://getplacecontent-<hash>-uc.a.run.app
    static let backendURL = "YOUR_GET_PLACE_CONTENT_FUNCTION_URL"
    static let backendStreamURL = "YOUR_STREAM_PLACE_CONTENT_FUNCTION_URL"

    // RevenueCat's PUBLIC Apple key (starts with "appl_"). Until it's set, purchases stay off.
    static let revenueCatAPIKey = "YOUR_REVENUECAT_PUBLIC_APPLE_KEY"
}
