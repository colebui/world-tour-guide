# World Guide: running it yourself

The repository has the whole app: the iPhone app in `WorldGuide/` and the Firebase backend in
`functions/`. To run it for real you need your own Google Cloud and Firebase project, and your own keys
from Anthropic, OpenAI and ElevenLabs, because no keys are committed.

You'll need a Mac with Xcode 26.5 or newer, a simulator or an iPhone with iOS 26.5 or newer, Node.js 22,
and the Firebase CLI (`npm install -g firebase-tools`).

**Just want to look around?** Run `./scripts/setup-ios.sh`, open `WorldGuide/WorldGuide.xcodeproj`, add
the launch argument `-demo` (Product → Scheme → Edit Scheme → Run → Arguments) and press Run. The whole
app works on made-up guides, with no account and no keys. The steps below are for the real thing.

---

## 1. Google key
1. In the [Google Cloud console](https://console.cloud.google.com), create a project
   (for example "world-guide") and attach a billing account.
2. Enable **Places API (New)** and **Routes API** (APIs & Services → Library).
3. Create an API key (APIs & Services → Credentials → Create credentials → API key).
4. Restrict it: API restrictions → Places API (New) and Routes API. Leave its application restrictions on
   **None**, because a server isn't an iOS app.

Only the backend uses this key (step 2). The app has none: it asks the backend for places and transit.

The project ships with the bundle ID `com.cole.WorldGuide` and its owner's team. Change both to your own in
Xcode (target → Signing & Capabilities) and use that ID wherever this guide asks for your bundle ID. The backend
names them too: the bundle ID in `functions/src/appStore.ts`, the team in `functions/src/phoneMark.ts`. A real
iPhone needs a team in the paid Apple Developer Program, because the app uses Sign in with Apple.

## 2. Firebase project and backend
1. In the [Firebase console](https://console.firebase.google.com), add a project. Reusing the
   Google Cloud project from step 1 keeps billing in one place.
2. Switch it to the **Blaze** plan, which Cloud Functions require. Light development use stays
   within the free allowance.
3. Turn on the parts the app uses: create the **Firestore** database, press Get started in **Storage**,
   and under **Authentication → Sign-in method** switch on Anonymous, Apple and Email/Password.
4. Point the CLI at your project:
   ```sh
   cp .firebaserc.example .firebaserc   # then put your project ID in it (gitignored)
   firebase login
   ```
5. Set the backend secrets. Each command prompts for the value and stores it in Google Cloud
   Secret Manager, never in the repo:
   ```sh
   firebase functions:secrets:set ANTHROPIC_API_KEY         # writes guides and trip plans
   firebase functions:secrets:set OPENAI_API_KEY            # standard narration
   firebase functions:secrets:set ELEVENLABS_API_KEY        # premium narration
   firebase functions:secrets:set GOOGLE_API_KEY            # the key from step 1
   firebase functions:secrets:set ADMIN_API_KEY             # any long random value (openssl rand -base64 32)
   firebase functions:secrets:set REVENUECAT_WEBHOOK_SECRET # another long random value, also while RevenueCat is off
   ```
   Famous places are narrated with an ElevenLabs voice, and that voice has to be in your own account. Put
   the ID of one of yours in `functions/src/tts.ts`. Otherwise the phone reads those guides in its own voice.
6. Optional: the backend stops new paid work at $20 a day and $200 a month for AI, and the same for
   Google. To change that, copy `functions/.env.example` to `functions/.env` and edit it.
7. Deploy the functions, the database and storage rules, and the database's expiry settings:
   ```sh
   cd functions
   npm ci
   npm run deploy
   ```
   If the first deploy fails on `lookAround`, wait a few minutes and run it again. It is started by a
   database change, and Google has to switch on the service behind that (Eventarc). If it fails on
   `keepAwake`, run `firebase deploy --only functions:keepAwake` instead.
8. Note the URL Firebase prints for `streamPlaceContent`. It looks like
   `https://us-central1-<project>.cloudfunctions.net/streamPlaceContent` or
   `https://streamplacecontent-xxxxxxxx-uc.a.run.app`, and both kinds work. The app works out the rest from it.

## 3. Firebase config for the app
1. In the Firebase console, add an **iOS app** with your bundle ID.
2. Download its `GoogleService-Info.plist` and save it as `WorldGuide/GoogleService-Info.plist`
   (gitignored; `GoogleService-Info.example.plist` shows the expected shape).
3. The plist's `API_KEY` ships inside the app, so restrict it to your bundle ID in
   Google Cloud → Credentials.
4. Add your Apple **Team ID** to the iOS app in the project settings. Then register the app under **App
   Check**, with **App Attest** as the provider and 7 days as the tokens' time to live. Without that, an iPhone
   can't prove that a request comes from the real app, and all of them together get only half of each spending
   ceiling. With Firebase's usual hour, the app would often have to fetch a new token when it opens, and the
   sign-in waits for that. To see that it works, look at the trace of a request from an iPhone: its
   `auth.verify` step says `wg.app_check: valid`.

## 4. App secrets
In the repository's main folder, run:
```sh
./scripts/setup-ios.sh
```
This makes `WorldGuide/WorldGuide/Secrets.swift` from its template, and a placeholder
`GoogleService-Info.plist` if you skipped step 3. With the placeholder, the app only starts in demo mode.
Files you already have are left alone. Open `Secrets.swift` and fill in the function URL. Leave the
RevenueCat key as it is: in-app purchases stay off until it's set.

## 5. Run it
1. Open `WorldGuide/WorldGuide.xcodeproj`, pick an iPhone simulator and press **Run**.
2. In the simulator, choose **Features → Location → Custom Location…** and enter a landmark,
   such as the Eiffel Tower (`48.8584, 2.2945`).
3. Go through the short first-run setup and allow location. Pins appear; tap one, open its page, and the
   guide streams in. It is now saved under the `places` collection in the Firebase console, so the next
   person gets it right away. Opening it again on this phone shows the copy the phone already has.

On a real iPhone, run it once from Xcode before you build any other way. The app asks for Apple's App
Attest, so it needs a provisioning profile that includes it, and Xcode makes one. With `xcodebuild`, add
`-allowProvisioningUpdates`.

App Check can't verify a simulator. The backend lets such requests in, but only the first half of each
spending ceiling is for them, and with `APP_CHECK=enforce` in `functions/.env` it refuses them. To count
as the real app, add the debug token Xcode prints to App Check in the Firebase console.

## Tests
- **Backend:** `npm test` in `functions/`. `npm run test:emulator` runs the rest too: the database rules,
  account deletion, limits and spending ceilings, next to a local database and sign-in. That one needs
  Java, and it is what GitHub runs for every pull request that touches the backend.
- **App:** Product → Test in Xcode. `WorldGuideTests` checks the models with stand-ins for the network,
  and `WorldGuideUITests` walks through every screen in demo mode and keeps a picture of each. GitHub runs
  both for every pull request that touches the app, on simulated iPhones with iOS 26.5 and iOS 27, and keeps
  the pictures in the run's "screens" files.

## Before the App Store
- **Have a lawyer read the [privacy policy](WorldGuide/WorldGuide/Features/Settings/PRIVACY.md) and the
  [terms](WorldGuide/WorldGuide/Features/Settings/TERMS.md).** They were written to match what the code
  does, and are a starting point.
- **Set `APP_CHECK=enforce`** once every build people use sends the proof that it is the real app (step 3.4).
  Traces show it.
- **Make a key with DeviceCheck** at developer.apple.com, so that the free days don't start over when someone
  deletes their account. `functions/.env.example` says where it goes.
- **Subscriptions** need products in App Store Connect, and a RevenueCat account with an entitlement called
  `plus` and an offering. RevenueCat's public key goes into `Secrets.swift`, and its webhook has to call
  `revenuecatWebhook` with the secret from step 2. Before that, do the TO DO about restored purchases in
  `functions/src/revenuecat.ts`, and have deleting an account delete the person at RevenueCat too. Until the
  key is set, the app says that subscriptions aren't open yet.

---

## Where keys live
| Key | Where it's stored | In git? |
|---|---|---|
| Anthropic, OpenAI, ElevenLabs and Google keys, admin API key, RevenueCat webhook secret, DeviceCheck key | Firebase Functions secrets (Google Cloud Secret Manager) | No |
| RevenueCat public `appl_` key, function URL | `WorldGuide/WorldGuide/Secrets.swift` (gitignored) | No |
| Firebase iOS config and project ID | `WorldGuide/GoogleService-Info.plist` and `.firebaserc` (gitignored) | No, only the `.example` templates |

Never commit `Secrets.swift`, `functions/.secret.local`, `.env` files, `.p8`/`.p12` keys or service-account
JSON. `.gitignore` blocks them, but it only knows a service-account file when its name has `service-account`,
`serviceAccount` or `firebase-adminsdk` in it.

## Troubleshooting
- **"Couldn't load places here":** check the function URL in `Secrets.swift`, and that Places API (New) and
  billing are on. Xcode's console says after `pins:` when the connection failed, and `firebase functions:log`
  what Google answered.
- **"Couldn't load this guide":** check the function URL in `Secrets.swift`, then run
  `firebase functions:log` for backend errors (often an Anthropic key that is wrong or has no credit left).
- **Location never updates:** the simulator has no location until you set a custom one.
