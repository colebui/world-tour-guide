// Whose copy of the app is this? The App Store tells the app, and signs its answer.
//
// StoreKit gives every app from the App Store or TestFlight an "app transaction". In it is an ID that
// Apple makes for one Apple account and one app (appTransactionId). It stays the same when the app is
// deleted and downloaded again, on a second phone, and for guests. people.ts uses it to tell that
// several accounts are one person's.
//
// The app can't make one up, because Apple signs it. It's a JWS, "header.payload.signature". In the
// header are three certificates: the one it's signed with, the one that vouches for that, and Apple's
// root. This checks what Apple's own library checks without a connection (verifyAndDecodeAppTransaction
// in @apple/app-store-server-library). That library needs three more, for this one thing.

import { verify, X509Certificate } from "crypto";
import { HttpError } from "./auth";

const BUNDLE_ID = "com.cole.WorldGuide";

/** Apple Root CA - G3, by its SHA-256 fingerprint. From https://www.apple.com/certificateauthority/ */
const APPLE_ROOT =
  "63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79";

/** Marks that Apple leaves in a certificate to say what it's for, as they're written there. */
const SIGNS_FOR_APP_STORE = Buffer.from("2a864886f7636406" + "0b01", "hex"); // 1.2.840.113635.100.6.11.1
const VOUCHES_FOR_SIGNERS = Buffer.from("2a864886f7636406" + "0201", "hex"); // 1.2.840.113635.100.6.2.1

export interface AppStoreAccount {
  /** Apple's ID for this Apple account and this app. */
  id: string;
  /** "Sandbox" is Apple's test environment, and TestFlight. */
  environment: "Production" | "Sandbox";
  /** When this Apple account first got the app, in milliseconds. In the test environment it's the same day in 2013 for all. */
  firstDownload: number;
}

/** What a piece of a certificate (DER) is made of, one level down. */
function partsOf(der: Buffer): { tag: number; value: Buffer }[] {
  const parts = [];
  for (let at = 0; at < der.length; ) {
    const lengthBytes = der[at + 1] & 0x80 ? der[at + 1] & 0x7f : 0; // a long part says how many bytes its length takes
    const start = at + 2 + lengthBytes;
    const end = start + (lengthBytes ? der.readUIntBE(at + 2, lengthBytes) : der[at + 1]);
    parts.push({ tag: der[at], value: der.subarray(start, end) });
    at = end;
  }
  return parts;
}

function hasMark(certificate: X509Certificate, mark: Buffer): boolean {
  const [body] = partsOf(partsOf(certificate.raw)[0].value);
  const extensions = partsOf(body.value).find((part) => part.tag === 0xa3);
  if (!extensions) return false;
  return partsOf(partsOf(extensions.value)[0].value).some((extension) => partsOf(extension.value)[0].value.equals(mark));
}

const isFrom = (certificate: X509Certificate, issuer: X509Certificate) =>
  issuer.ca && certificate.issuer === issuer.subject && certificate.verify(issuer.publicKey);

const isValidAt = (certificate: X509Certificate, time: number) =>
  Date.parse(certificate.validFrom) <= time && time <= Date.parse(certificate.validTo);

const readJson = (base64url: string) => JSON.parse(Buffer.from(base64url, "base64url").toString("utf8")) ?? {};

function check(isFine: unknown, otherwise: string): asserts isFine {
  if (!isFine) throw new HttpError(400, "bad_app_transaction", otherwise);
}

/** What the App Store signed. Throws when something about the signature is wrong. */
function readSigned(jws: string, rootFingerprint: string): Record<string, unknown> {
  const [header, payload, signature, ...more] = jws.split(".");
  check(signature && !more.length, "It isn't a signed text");
  const { alg, x5c } = readJson(header);
  const content = readJson(payload);
  check(alg === "ES256" && Array.isArray(x5c) && x5c.length === 3, "It's signed in another way than Apple's");
  const chain = x5c.map((certificate) => new X509Certificate(Buffer.from(String(certificate), "base64")));
  const [signer, voucher, root] = chain;
  check(root.fingerprint256 === rootFingerprint, "Apple's root isn't behind it");
  check(isFrom(voucher, root) && hasMark(voucher, VOUCHES_FOR_SIGNERS), "Nobody at Apple vouches for it");
  check(isFrom(signer, voucher) && hasMark(signer, SIGNS_FOR_APP_STORE), "The App Store didn't sign it");
  check(chain.every((certificate) => isValidAt(certificate, content.receiptCreationDate)), "A certificate had run out when it was signed");
  const key = { key: signer.publicKey, dsaEncoding: "ieee-p1363" } as const;
  const isIntact = key.key.asymmetricKeyType === "ec" && verify("sha256", Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, "base64url"));
  check(isIntact, "It was changed after it was signed");
  return content;
}

/**
 * The App Store account that a signed app transaction belongs to. Throws 400, and says why, when it isn't one
 * that Apple signed for this app. Pure; the tests bring a root of their own.
 */
export function readAppTransaction(jws: unknown, rootFingerprint = APPLE_ROOT): AppStoreAccount {
  check(typeof jws === "string" && jws.length < 20_000, "app_transaction is required");
  let content: Record<string, unknown>;
  try {
    content = readSigned(jws, rootFingerprint);
  } catch (err) {
    throw err instanceof HttpError ? err : new HttpError(400, "bad_app_transaction", "It can't be read");
  }
  const { bundleId, receiptType: environment, appTransactionId: id, originalPurchaseDate } = content;
  check(bundleId === BUNDLE_ID, "It's for another app");
  check(environment === "Production" || environment === "Sandbox", "It isn't from the App Store"); // Xcode signs its own
  check(typeof id === "string" && /^\w{4,64}$/.test(id), "It has no Apple account"); // as in apps a company bought
  return { id, environment, firstDownload: Number(originalPurchaseDate) };
}
