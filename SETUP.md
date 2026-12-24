# World Guide: running it yourself

The repository has the whole app: the Xcode project in `WorldGuide/`, the Swift sources in
`ios-src/`, and the Firebase backend in `functions/`. To run it you need your own Google Cloud
and Firebase project, because no keys are committed.

You'll need a Mac with Xcode 16 or later, Node.js 22, and the Firebase CLI
(`npm install -g firebase-tools`).

When you're done, the simulator shows a map of nearby places, and tapping one opens an
AI-written guide (cached after the first view).

---

## 1. Google Places API key
1. In the [Google Cloud console](https://console.cloud.google.com), create a project
   (for example "world-guide") and attach a billing account.
2. Enable **Places API (New)** and **Routes API** (APIs & Services → Library).
3. Create an API key (APIs & Services → Credentials → Create credentials → API key).
4. Restrict it: Application restrictions → **iOS apps** → your bundle ID; API restrictions →
   Places API (New) and Routes API.

The project ships with the bundle ID `com.cole.WorldGuide`. Change it to your own in Xcode
(target → Signing & Capabilities) and use that ID for every restriction below.

## 2. Firebase project and backend
1. In the [Firebase console](https://console.firebase.google.com), add a project. Reusing the
   Google Cloud project from step 1 keeps billing in one place.
2. Switch it to the **Blaze** plan, which Cloud Functions require. Light development use stays
   within the free allowance.
3. Point the CLI at your project:
   ```sh
   cp .firebaserc.example .firebaserc   # then put your project ID in it (gitignored)
   firebase login
   ```
4. Set the backend secrets. Each command prompts for the value and stores it in Google Cloud
   Secret Manager, never in the repo:
   ```sh
   firebase functions:secrets:set ANTHROPIC_API_KEY         # writes guides and trip plans
   firebase functions:secrets:set OPENAI_API_KEY            # standard narration
   firebase functions:secrets:set ELEVENLABS_API_KEY        # premium narration
   firebase functions:secrets:set GOOGLE_API_KEY            # server-side Places key
   firebase functions:secrets:set ADMIN_API_KEY             # any long random value (openssl rand -base64 32)
   firebase functions:secrets:set REVENUECAT_WEBHOOK_SECRET # any value until RevenueCat is set up
   ```
5. Deploy:
   ```sh
   cd functions && npm ci && cd ..
   firebase deploy --only functions,firestore:rules
   ```
6. Note the URLs Firebase prints for `getPlaceContent` and `streamPlaceContent`
   (they look like `https://getplacecontent-xxxxxxxx-uc.a.run.app`).

## 3. Firebase config for the app
1. In the Firebase console, add an **iOS app** with your bundle ID.
2. Download its `GoogleService-Info.plist` and save it as `WorldGuide/GoogleService-Info.plist`
   (gitignored; `GoogleService-Info.example.plist` shows the expected shape).
3. The plist's `API_KEY` ships inside the app, so restrict it to your bundle ID in
   Google Cloud → Credentials.

## 4. App secrets
```sh
./scripts/install-ios-files.sh
```
This syncs `ios-src/` into the Xcode project and creates `WorldGuide/WorldGuide/Secrets.swift`
from the template. Open it and fill in the Places key and the two function URLs. Leave the
RevenueCat key as it is: in-app purchases stay off until it's set.

## 5. Run it
1. Open `WorldGuide/WorldGuide.xcodeproj`, pick an iPhone simulator and press **Run**.
2. In the simulator, choose **Features → Location → Custom Location…** and enter a landmark,
   such as the Eiffel Tower (`48.8584, 2.2945`).
3. Allow location access. Pins appear; tap one and the guide streams in. Open the same place
   again and it loads from the Firestore cache (you can see it under the `places` collection
   in the Firebase console).

---

## Where keys live
| Key | Where it's stored | In git? |
|---|---|---|
| Anthropic, OpenAI, ElevenLabs, server Google key, admin API key, RevenueCat webhook secret | Firebase Functions secrets (Google Cloud Secret Manager) | No |
| On-device Google key, RevenueCat public `appl_` key, function URLs | `WorldGuide/WorldGuide/Secrets.swift` (gitignored) | No |
| Firebase iOS config and project ID | `WorldGuide/GoogleService-Info.plist` and `.firebaserc` (gitignored) | No, only the `.example` templates |

Never commit `Secrets.swift`, `functions/.secret.local`, `.env*`, `.p8`/`.p12` keys or
service-account JSON; `.gitignore` blocks them.

## Troubleshooting
- **No pins:** check the Places key in `Secrets.swift`, and that Places API (New) and billing
  are on. Xcode's console logs `loadNearby error` when the request fails.
- **"Couldn't load guide":** check the function URLs in `Secrets.swift`, then run
  `firebase functions:log` for backend errors (often a missing Anthropic secret).
- **Location never updates:** the simulator has no location until you set a custom one.
