// Keys the app-facing function needs. They are Cloud Functions SECRETS: never in code, never on the
// phone. Set each once with, for example:  firebase functions:secrets:set ANTHROPIC_API_KEY

import { defineSecret } from "firebase-functions/params";

export const ANTHROPIC_API_KEY = defineSecret("ANTHROPIC_API_KEY"); // guides and the trip planner
export const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY");       // standard-tier narration only
export const ELEVENLABS_API_KEY = defineSecret("ELEVENLABS_API_KEY"); // premium-tier narration
export const GOOGLE_API_KEY = defineSecret("GOOGLE_API_KEY");       // Google Places, server side

/**
 * For marking iPhones that have had their free days (phoneMark.ts). We can do without it, but a deploy stops at a secret
 * that is named here and doesn't exist. So it's only named once functions/.env has the key's ID.
 */
export const DEVICECHECK_KEY = process.env.DEVICECHECK_KEY_ID ? defineSecret("DEVICECHECK_KEY") : null;

export const APP_SECRETS = [
  ANTHROPIC_API_KEY, OPENAI_API_KEY, ELEVENLABS_API_KEY, GOOGLE_API_KEY, ...(DEVICECHECK_KEY ? [DEVICECHECK_KEY] : []),
];
